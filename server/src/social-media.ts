import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { groqKeyFor } from './stt-groq.js';

const execFileAsync = promisify(execFile);

export type SocialPlatform =
  | 'instagram'
  | 'tiktok'
  | 'youtube'
  | 'x'
  | 'reddit'
  | 'threads'
  | 'facebook'
  | 'linkedin'
  | 'web';

export interface SocialMediaResult {
  url: string;
  platform: SocialPlatform;
  title: string;
  author: string;
  caption: string;
  transcript: string;
  durationSeconds?: number;
  stats?: { views?: number; likes?: number; comments?: number };
  frames: string[]; // data:image/jpeg;base64,...
  notes: string[];
}

export function detectSocialPlatform(rawUrl: string): SocialPlatform {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'instagram.com' || host.endsWith('.instagram.com') || host === 'instagr.am') return 'instagram';
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok';
    if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'youtube';
    if (host === 'x.com' || host === 'twitter.com' || host.endsWith('.twitter.com') || host.endsWith('.x.com')) return 'x';
    if (host === 'reddit.com' || host.endsWith('.reddit.com') || host === 'redd.it') return 'reddit';
    if (host === 'threads.net' || host.endsWith('.threads.net') || host === 'threads.com') return 'threads';
    if (host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.watch') return 'facebook';
    if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin';
    return 'web';
  } catch {
    return 'web';
  }
}

export function validatePublicSocialUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Please provide a valid http:// or https:// URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol.toLowerCase())) {
    throw new Error('Only http: and https: URLs are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    throw new Error('Private or loopback network URLs are not allowed.');
  }
  return parsed;
}

async function hasBinary(name: string): Promise<boolean> {
  try {
    await execFileAsync('which', [name], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)));
}

function extractMetaTags(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  const metaRe = /<meta\s+[^>]*?(?:property|name)=["']([^"']+)["'][^>]*?content=["']([^"']*)["'][^>]*>/gi;
  const metaReRev = /<meta\s+[^>]*?content=["']([^"']*)["'][^>]*?(?:property|name)=["']([^"']+)["'][^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRe.exec(html)) !== null) out[m[1].toLowerCase()] = decodeHtmlEntities(m[2]);
  while ((m = metaReRev.exec(html)) !== null) if (!out[m[2].toLowerCase()]) out[m[2].toLowerCase()] = decodeHtmlEntities(m[1]);
  const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(html);
  if (titleMatch && !out.title) out.title = decodeHtmlEntities(titleMatch[1].trim());
  return out;
}

async function fetchImageAsDataUrl(imageUrl: string, signal?: AbortSignal): Promise<string | null> {
  try {
    validatePublicSocialUrl(imageUrl);
    const r = await fetch(imageUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MyAssistants/1.0)' },
      signal: signal ? AbortSignal.any([AbortSignal.timeout(10_000), signal]) : AbortSignal.timeout(10_000),
    });
    if (!r.ok) return null;
    const ct = (r.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!ct.startsWith('image/')) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 100 || buf.length > 1_500_000) return null;
    return `data:${ct};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

async function transcribeAudioFile(audioPath: string, userId: string, signal?: AbortSignal): Promise<string> {
  const key = groqKeyFor(userId);
  if (!key) return '';
  try {
    const stat = fs.statSync(audioPath);
    if (stat.size < 400 || stat.size > 20 * 1024 * 1024) return '';
    const buf = fs.readFileSync(audioPath);
    const form = new FormData();
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'verbose_json');
    form.append('file', new Blob([buf], { type: 'audio/mpeg' }), path.basename(audioPath));
    const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: signal ? AbortSignal.any([AbortSignal.timeout(45_000), signal]) : AbortSignal.timeout(45_000),
    });
    if (!r.ok) return '';
    const json = (await r.json()) as { text?: string };
    return (json.text ?? '').trim();
  } catch {
    return '';
  }
}

export async function extractVideoFramesAndTranscript(
  videoPath: string,
  userId: string,
  signal?: AbortSignal,
): Promise<{ frames: string[]; transcript: string; notes: string[] }> {
  const frames: string[] = [];
  let transcript = '';
  const notes: string[] = [];
  const ffmpegAvailable = await hasBinary('ffmpeg');
  if (!ffmpegAvailable) {
    notes.push('ffmpeg is not installed on this host; video frame extraction and audio transcription were skipped.');
    return { frames, transcript, notes };
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-frames-'));
  try {
    // 1. Probe duration if ffprobe is available
    let duration = 0;
    try {
      const { stdout } = await execFileAsync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', videoPath],
        { timeout: 8000 },
      );
      duration = Number(stdout.trim()) || 0;
    } catch {
      // Fallback to 1fps capped at 4 frames
    }

    // 2. Extract evenly-spaced JPEG keyframes (4 for short clips, up to 6 for tutorials > 45s)
    const timestamps =
      duration > 45
        ? [duration * 0.08, duration * 0.24, duration * 0.42, duration * 0.6, duration * 0.78, duration * 0.92]
        : duration > 4
          ? [duration * 0.1, duration * 0.35, duration * 0.65, duration * 0.88]
          : [0.2, 1.0, 2.0, 3.0];

    for (let i = 0; i < timestamps.length; i++) {
      if (signal?.aborted) break;
      const outPath = path.join(workDir, `frame-${i}.jpg`);
      try {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-ss',
            String(Math.max(0, Number(timestamps[i].toFixed(2)))),
            '-i',
            videoPath,
            '-frames:v',
            '1',
            '-vf',
            "scale='min(640,iw)':-2",
            '-q:v',
            '5',
            outPath,
          ],
          { timeout: 12_000 },
        );
        if (fs.existsSync(outPath)) {
          const buf = fs.readFileSync(outPath);
          if (buf.length > 200 && buf.length < 400_000) {
            frames.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
          }
        }
      } catch {
        // Ignore individual frame failure (e.g. shorter clip)
      }
    }

    // 3. Extract mono 16kHz MP3 audio and transcribe via Groq Whisper if connected
    const audioPath = path.join(workDir, 'audio.mp3');
    try {
      await execFileAsync(
        'ffmpeg',
        ['-y', '-i', videoPath, '-vn', '-t', '240', '-ac', '1', '-ar', '16000', '-b:a', '32k', audioPath],
        { timeout: 20_000 },
      );
      if (fs.existsSync(audioPath)) {
        transcript = await transcribeAudioFile(audioPath, userId, signal);
        if (!transcript && !groqKeyFor(userId)) {
          notes.push('Connect a free Groq account in Settings → AI models to automatically transcribe spoken audio in Reels and videos.');
        }
      }
    } catch {
      // Video might have no audio track
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  return { frames, transcript, notes };
}

export function parseSubtitleText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    try {
      const json = JSON.parse(trimmed) as { events?: Array<{ segs?: Array<{ utf8?: string }> }> };
      const joined = (json.events ?? [])
        .flatMap((e) => (e.segs ?? []).map((s) => s.utf8 ?? ''))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      if (joined) return joined.slice(0, 14_000);
    } catch { /* fall through to VTT/SRT */ }
  }
  const lines = trimmed
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/<[^>]+>/g, '').trim())
    .filter((line) =>
      line &&
      !/^WEBVTT/i.test(line) &&
      !/^(Kind|Language|Style|NOTE):/i.test(line) &&
      !/^\d+$/.test(line) &&
      !/^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->/.test(line),
    );
  const deduped: string[] = [];
  for (const line of lines) {
    const clean = decodeHtmlEntities(line).replace(/\s+/g, ' ').trim();
    if (clean && clean !== deduped[deduped.length - 1]) deduped.push(clean);
  }
  return deduped.join(' ').slice(0, 14_000);
}

async function fetchBestSubtitlesFromInfo(info: any, signal?: AbortSignal): Promise<string> {
  const buckets = [info?.subtitles, info?.automatic_captions].filter((b) => b && typeof b === 'object');
  const preferredLangs = ['fr', 'fr-FR', 'en', 'en-US', 'en-GB'];
  for (const bucket of buckets) {
    const keys = Object.keys(bucket);
    const ordered = [
      ...preferredLangs.filter((l) => keys.includes(l)),
      ...keys.filter((k) => /^(fr|en)[-_]/i.test(k) && !preferredLangs.includes(k)),
      ...keys.filter((k) => !preferredLangs.includes(k) && !/^(fr|en)[-_]/i.test(k)),
    ];
    for (const lang of ordered.slice(0, 4)) {
      const tracks = Array.isArray(bucket[lang]) ? bucket[lang] : [];
      const pick =
        tracks.find((t: any) => t?.ext === 'vtt' && typeof t?.url === 'string') ??
        tracks.find((t: any) => t?.ext === 'json3' && typeof t?.url === 'string') ??
        tracks.find((t: any) => t?.ext === 'srv3' && typeof t?.url === 'string') ??
        tracks.find((t: any) => typeof t?.url === 'string');
      if (!pick?.url) continue;
      try {
        validatePublicSocialUrl(pick.url);
        const r = await fetch(pick.url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MyAssistants/1.0)' },
          signal: signal ? AbortSignal.any([AbortSignal.timeout(10_000), signal]) : AbortSignal.timeout(10_000),
        });
        if (!r.ok) continue;
        const parsed = parseSubtitleText(await r.text());
        if (parsed.length >= 20) return parsed;
      } catch { /* try next track */ }
    }
  }
  return '';
}

export async function interpretUploadedVideo(
  buffer: Buffer,
  filename: string,
  userId: string,
  signal?: AbortSignal,
): Promise<{ frames: string[]; transcript: string; notes: string[] }> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-upload-'));
  const ext = path.extname(filename).toLowerCase() || '.mp4';
  const tempVideo = path.join(workDir, `upload${ext}`);
  try {
    fs.writeFileSync(tempVideo, buffer);
    return await extractVideoFramesAndTranscript(tempVideo, userId, signal);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export async function interpretSocialMediaUrl(
  rawUrl: string,
  userId: string,
  signal?: AbortSignal,
): Promise<SocialMediaResult> {
  const parsed = validatePublicSocialUrl(rawUrl);
  const url = parsed.toString();
  const platform = detectSocialPlatform(url);

  const result: SocialMediaResult = {
    url,
    platform,
    title: '',
    author: '',
    caption: '',
    transcript: '',
    frames: [],
    notes: [],
  };

  let thumbnailUrl = '';

  // 1. Platform-specific fast JSON endpoints (X/Twitter via fxtwitter, Reddit JSON)
  if (platform === 'x') {
    const match = /^\/([^/]+)\/status\/(\d+)/i.exec(parsed.pathname);
    if (match) {
      try {
        const fxRes = await fetch(`https://api.fxtwitter.com/${match[1]}/status/${match[2]}`, {
          headers: { 'User-Agent': 'MyAssistants/1.0' },
          signal: AbortSignal.timeout(10_000),
        });
        if (fxRes.ok) {
          const fx = (await fxRes.json()) as any;
          const tweet = fx?.tweet;
          if (tweet) {
            result.author = tweet.author?.name ? `${tweet.author.name} (@${tweet.author.screen_name})` : `@${match[1]}`;
            result.caption = String(tweet.text ?? '').trim();
            result.title = `Post by ${result.author}`;
            result.stats = {
              views: tweet.views,
              likes: tweet.likes,
              comments: tweet.replies,
            };
            const photos = (tweet.media?.photos ?? []) as { url?: string }[];
            for (const photo of photos.slice(0, 4)) {
              if (photo.url) {
                const img = await fetchImageAsDataUrl(photo.url, signal);
                if (img) result.frames.push(img);
              }
            }
          }
        }
      } catch {
        // Fall through to yt-dlp / OpenGraph
      }
    }
  } else if (platform === 'reddit') {
    try {
      const jsonUrl = url.replace(/\/?(\?.*)?$/, '.json');
      const rdRes = await fetch(jsonUrl, {
        headers: { 'User-Agent': 'MyAssistants/1.0 (personal assistant)' },
        signal: AbortSignal.timeout(10_000),
      });
      if (rdRes.ok) {
        const rd = (await rdRes.json()) as any;
        const post = rd?.[0]?.data?.children?.[0]?.data;
        if (post) {
          result.title = String(post.title ?? '').trim();
          result.author = post.author ? `u/${post.author} in r/${post.subreddit}` : '';
          result.caption = String(post.selftext ?? '').trim().slice(0, 6000);
          result.stats = { likes: post.ups, comments: post.num_comments };
          if (typeof post.url_overridden_by_dest === 'string' && /\.(jpg|jpeg|png|webp)(\?|$)/i.test(post.url_overridden_by_dest)) {
            thumbnailUrl = post.url_overridden_by_dest;
          }
        }
      }
    } catch {
      // Fall through
    }
  }

  // 2. yt-dlp metadata + bounded media download + keyframes + Groq Whisper transcription
  const ytDlpAvailable = await hasBinary('yt-dlp');
  if (ytDlpAvailable && !signal?.aborted) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-ytdlp-'));
    try {
      const { stdout } = await execFileAsync(
        'yt-dlp',
        ['--dump-single-json', '--no-playlist', '--no-warnings', '--socket-timeout', '15', '--', url],
        { timeout: 25_000, maxBuffer: 5 * 1024 * 1024 },
      );
      const info = JSON.parse(stdout) as any;
      if (info) {
        if (!result.title && info.title) result.title = String(info.title).trim();
        if (!result.author && (info.uploader || info.channel)) result.author = String(info.uploader || info.channel).trim();
        if (!result.caption && info.description) result.caption = String(info.description).trim().slice(0, 6000);
        if (typeof info.duration === 'number') result.durationSeconds = Math.round(info.duration);
        result.stats = {
          views: info.view_count ?? result.stats?.views,
          likes: info.like_count ?? result.stats?.likes,
          comments: info.comment_count ?? result.stats?.comments,
        };
        if (typeof info.thumbnail === 'string') thumbnailUrl = info.thumbnail;

        // Download bounded video (<= 22 MB, <= 5 min) for keyframes + audio transcription
        if (!info.duration || info.duration <= 300) {
          const outTemplate = path.join(workDir, 'media.%(ext)s');
          try {
            await execFileAsync(
              'yt-dlp',
              [
                '-f',
                'best[filesize<22M][ext=mp4]/best[filesize<22M]/worst[ext=mp4]/best',
                '--max-filesize',
                '22M',
                '--no-playlist',
                '--no-warnings',
                '--socket-timeout',
                '15',
                '-o',
                outTemplate,
                '--',
                url,
              ],
              { timeout: 45_000, maxBuffer: 2 * 1024 * 1024 },
            );
            const downloaded = fs.readdirSync(workDir).find((f) => f.startsWith('media.'));
            if (downloaded) {
              const extracted = await extractVideoFramesAndTranscript(path.join(workDir, downloaded), userId, signal);
              if (extracted.frames.length) result.frames.push(...extracted.frames);
              if (extracted.transcript) result.transcript = extracted.transcript;
              result.notes.push(...extracted.notes);
            }
          } catch {
            result.notes.push('Metadata extracted, but direct video download was restricted by the platform.');
          }
        } else {
          result.notes.push(`Video is ${Math.round(info.duration)}s long (>5 min cap); extracting subtitles/captions and thumbnail.`);
        }

        // Subtitle/caption fallback (also gives full transcripts for long >5-minute YouTube tutorials!)
        if (!result.transcript) {
          const subTranscript = await fetchBestSubtitlesFromInfo(info, signal);
          if (subTranscript) {
            result.transcript = subTranscript;
            result.notes.push('Transcript extracted from platform subtitles/captions.');
          }
        }
      }
    } catch {
      // yt-dlp failed (e.g. login wall on private Instagram Reel) — fall back to oEmbed / OpenGraph
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  // 3. oEmbed + OpenGraph fallback (always available even without yt-dlp)
  if (!result.title || !result.caption || !thumbnailUrl) {
    try {
      const oembedRes = await fetch(`https://noembed.com/embed?url=${encodeURIComponent(url)}`, {
        signal: AbortSignal.timeout(8000),
      });
      if (oembedRes.ok) {
        const oe = (await oembedRes.json()) as any;
        if (!oe.error) {
          if (!result.title && oe.title) result.title = String(oe.title).trim();
          if (!result.author && oe.author_name) result.author = String(oe.author_name).trim();
          if (!thumbnailUrl && oe.thumbnail_url) thumbnailUrl = String(oe.thumbnail_url);
        }
      }
    } catch {
      // Ignore oEmbed failure
    }

    try {
      const pageRes = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (pageRes.ok) {
        const html = (await pageRes.text()).slice(0, 250_000);
        const meta = extractMetaTags(html);
        if (!result.title && (meta['og:title'] || meta['twitter:title'] || meta.title)) {
          result.title = (meta['og:title'] || meta['twitter:title'] || meta.title).trim();
        }
        if (!result.caption && (meta['og:description'] || meta['twitter:description'] || meta.description)) {
          result.caption = (meta['og:description'] || meta['twitter:description'] || meta.description).trim();
        }
        if (!thumbnailUrl && (meta['og:image'] || meta['twitter:image'])) {
          thumbnailUrl = meta['og:image'] || meta['twitter:image'];
        }
      }
    } catch {
      // Ignore direct HTML fetch failure
    }
  }

  // 4. If we still have no video frames, fetch the post/Reel thumbnail so the LLM can still see it
  if (!result.frames.length && thumbnailUrl) {
    const thumbData = await fetchImageAsDataUrl(thumbnailUrl, signal);
    if (thumbData) result.frames.push(thumbData);
  }

  if (!result.title && !result.caption && !result.transcript && !result.frames.length) {
    result.notes.push(
      'This post appears to require a login or blocked automated fetching. Tip: screen-record or save the Reel on your iPhone and attach the video file directly in chat so I can transcribe its audio and inspect its frames.',
    );
  }

  return result;
}
