import { setTimeout as sleep } from 'node:timers/promises';
import { db } from '../db.js';
import { getSecretValue } from '../secrets.js';
import { detectUpload } from '../uploads.js';
import { MAX_IMAGE_BYTES, saveMediaAttachment } from '../media-artifacts.js';

const API = 'https://api.heygen.com/v3';
const MAX_VIDEO_BYTES = 25_000_000;

interface RenderContext { userId: string; botId: string; signal?: AbortSignal }
interface VideoStatus { status?: string; captioned_video_url?: string; failure_code?: string }

db.exec(`CREATE TABLE IF NOT EXISTS avatar_video_renders (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  video_id TEXT NOT NULL,
  locale TEXT NOT NULL,
  PRIMARY KEY (bot_id, video_id)
)`);

export function avatarRendererConfigured(ctx: RenderContext) {
  return !!getSecretValue(ctx.userId, ctx.botId, 'HEYGEN_API_KEY');
}

async function request<T>(ctx: RenderContext, endpoint: string, init?: RequestInit): Promise<T> {
  const key = getSecretValue(ctx.userId, ctx.botId, 'HEYGEN_API_KEY');
  if (!key) throw new Error('Connect HeyGen with a secure HEYGEN_API_KEY input card');
  const response = await fetch(`${API}${endpoint}`, {
    ...init, headers: { ...init?.headers, 'x-api-key': key }, redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(25_000), ...(ctx.signal ? [ctx.signal] : [])]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HeyGen API returned HTTP ${response.status}`);
  }
  return ((await response.json()) as { data: T }).data;
}

export async function listAvatarVoices(ctx: RenderContext, language: string, query?: string) {
  if (!/^[a-z]{2}$/.test(language)) throw new Error('Use a two-letter language such as en or fr');
  const params = new URLSearchParams({ type: 'public', limit: '12', language });
  if (query) params.set('query', query.slice(0, 256));
  const voices = await request<{ voice_id: string; name: string; locale?: string; gender?: string }[]>(ctx, `/models/audio/voices?${params}`);
  return voices.map(({ voice_id, name, locale, gender }) => ({ voice_id, name, locale, gender }));
}

export async function startAvatarVideo(ctx: RenderContext, portrait: Buffer, filename: string, script: string, voiceId: string, locale: string) {
  const mime = detectUpload(filename, '', portrait).mime;
  if (!['image/png', 'image/jpeg'].includes(mime) || portrait.length > MAX_IMAGE_BYTES) throw new Error('Use an approved PNG or JPEG portrait of at most 5 MB');
  if (!script.trim() || script.length > 2000 || !/^[\w-]{1,120}$/.test(voiceId) || !/^[a-z]{2}-[A-Z]{2}$/.test(locale)) throw new Error('Provide a short script, a HeyGen voice ID, and a locale such as en-US or fr-FR');
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(portrait)], { type: mime }), filename);
  const asset = await request<{ asset_id?: string }>(ctx, '/assets', { method: 'POST', body: form });
  if (!asset?.asset_id) throw new Error('HeyGen did not return an image asset ID');
  const video = await request<{ video_id?: string; id?: string }>(ctx, '/videos', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'image', image: { type: 'asset_id', asset_id: asset.asset_id }, script, voice_id: voiceId,
      voice_settings: { locale }, resolution: '720p', aspect_ratio: '9:16', caption: { file_format: 'srt', style: 'default' },
    }),
  });
  const videoId = video?.video_id ?? video?.id;
  if (!videoId || !/^[\w-]{1,120}$/.test(videoId)) throw new Error('HeyGen did not return a usable render ID. Check its dashboard before retrying');
  db.prepare('INSERT OR IGNORE INTO avatar_video_renders(bot_id,video_id,locale) VALUES (?,?,?)').run(ctx.botId, videoId, locale);
  return { videoId, locale, status: 'submitted' };
}

async function downloadVideo(rawUrl: string, signal?: AbortSignal) {
  const url = new URL(rawUrl);
  // Only retrieve a provider-issued CDN result. Never forward the API key to the CDN.
  if (url.protocol !== 'https:' || url.host !== 'files.heygen.ai' || url.username || url.password) throw new Error('Unexpected HeyGen download host');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(45_000), ...(signal ? [signal] : [])]) });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_VIDEO_BYTES) {
    await response.body?.cancel();
    throw new Error('Could not download the preview within the 25 MB file limit');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_VIDEO_BYTES) throw new Error('Preview exceeds the 25 MB file limit');
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  return Buffer.concat(chunks, length);
}

export async function collectAvatarVideo(ctx: RenderContext, videoId: string, wait: boolean) {
  const row = db.prepare('SELECT locale FROM avatar_video_renders WHERE bot_id=? AND video_id=?').get(ctx.botId, videoId) as { locale: string } | undefined;
  if (!row) throw new Error('This render ID does not belong to this agent');
  const endpoint = `/videos/${encodeURIComponent(videoId)}`;
  let video = await request<VideoStatus>(ctx, endpoint);
  if (wait && (video.status === 'pending' || video.status === 'processing')) {
    await sleep(20_000, undefined, { signal: ctx.signal });
    video = await request<VideoStatus>(ctx, endpoint);
  }
  if (video.status !== 'completed') return { status: video.status ?? 'unknown', failureCode: video.failure_code };
  if (!video.captioned_video_url) throw new Error('Render completed without the captioned preview');
  const bytes = await downloadVideo(video.captioned_video_url, ctx.signal);
  const attachment = saveMediaAttachment(ctx.botId, `avatar-${row.locale}-${videoId}.mp4`, bytes);
  return { status: 'completed', attachment };
}
