import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { env } from './env.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { chunkTextForTts, resolveKokoroVoice, stripForSpeech, TTS_MAX_CHARS } from './tts-text.js';

export const ttsApi = new Hono<AuthVars>();
ttsApi.use('/tts/*', requireUser);
ttsApi.use('/tts', requireUser);

const hits = new Map<string, number[]>();
const availability = { checkedAt: 0, ok: false };

export function resetTtsLimitsForTests(): void {
  hits.clear();
  availability.checkedAt = 0;
  availability.ok = false;
}

export function kokoroBaseUrl(): string {
  return (process.env.KOKORO_URL ?? '').replace(/\/$/, '');
}

function rateLimit(): number {
  const n = Number(process.env.KOKORO_RATE_LIMIT ?? 40);
  return Number.isFinite(n) && n > 0 ? n : 40;
}

function timeoutMs(): number {
  const n = Number(process.env.KOKORO_TIMEOUT_MS ?? 60_000);
  return Number.isFinite(n) && n > 0 ? n : 20_000;
}

function cacheDir(): string {
  const dir = path.join(env.filesPath, 'tts-cache');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function cachePath(voice: string, text: string): string {
  const hash = createHash('sha256').update(`kokoro|mp3|${voice}|${text}`).digest('hex');
  return path.join(cacheDir(), `${hash}.mp3`);
}

function allowRequest(userId: string): boolean {
  const now = Date.now();
  const windowMs = 60_000;
  const recent = (hits.get(userId) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= rateLimit()) {
    hits.set(userId, recent);
    return false;
  }
  recent.push(now);
  hits.set(userId, recent);
  return true;
}

async function kokoroHealthy(ms = 2500): Promise<boolean> {
  const base = kokoroBaseUrl();
  if (!base) return false;
  if (Date.now() - availability.checkedAt < 10_000) return availability.ok;
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(ms) });
    availability.ok = res.ok;
  } catch {
    availability.ok = false;
  }
  availability.checkedAt = Date.now();
  return availability.ok;
}

async function synthesizeChunk(text: string, voice: string): Promise<Buffer> {
  const file = cachePath(voice, text);
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 0) return fs.readFileSync(file);
  } catch { /* rebuild */ }
  const base = kokoroBaseUrl();
  if (!base) throw Object.assign(new Error('Natural voice is temporarily unavailable.'), { status: 503 });
  let res: Response;
  try {
    res = await fetch(`${base}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'kokoro', input: text, voice, response_format: 'mp3', speed: 1 }),
      signal: AbortSignal.timeout(timeoutMs()),
    });
  } catch (error) {
    availability.ok = false;
    availability.checkedAt = Date.now();
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw Object.assign(new Error(timedOut ? 'Natural voice took too long to answer.' : 'Natural voice is temporarily unavailable.'), { status: 503 });
  }
  if (!res.ok) {
    availability.ok = false;
    availability.checkedAt = Date.now();
    throw Object.assign(new Error('Natural voice is temporarily unavailable.'), { status: 503 });
  }
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.byteLength < 16) throw Object.assign(new Error('Natural voice is temporarily unavailable.'), { status: 503 });
  try { fs.writeFileSync(file, audio, { mode: 0o600 }); } catch { /* cache is best-effort */ }
  return audio;
}

ttsApi.get('/tts/status', async (c) => {
  const available = await kokoroHealthy();
  // xai = the paid xAI TTS route (/api/voice/preview) is switched on and has a key on this server.
  const xai = env.voiceEnabled && env.paidEnabled && env.xaiKey !== 'disabled';
  return c.json({ available, voice: 'natural', xai });
});

ttsApi.post('/tts/client-error', async (c) => {
  const user = c.get('user');
  let body: { message?: unknown; status?: unknown; context?: unknown } = {};
  try { body = await c.req.json(); } catch { /* ignore */ }
  const message = String(body.message ?? '').slice(0, 400);
  const status = Number(body.status) || 0;
  const context = String(body.context ?? '').slice(0, 200);
  console.warn('[tts] client error', { user: user.id.slice(0, 8), status, message, context });
  return c.json({ ok: true });
});

ttsApi.post('/tts', async (c) => {
  const user = c.get('user');
  if (!allowRequest(user.id)) return c.json({ error: 'Too many spoken-voice requests. Please wait a moment.' }, 429);
  let body: { text?: unknown; lang?: unknown; voice?: unknown };
  try { body = await c.req.json(); }
  catch { return c.json({ error: 'Send JSON with the text to speak.' }, 400); }
  const spoken = stripForSpeech(String(body.text ?? '')).slice(0, TTS_MAX_CHARS);
  if (!spoken) return c.json({ error: 'There is nothing to read aloud.' }, 400);
  const lang = String(body.lang ?? 'en-US') || 'en-US';
  const voice = resolveKokoroVoice(lang, body.voice);
  if (!kokoroBaseUrl()) return c.json({ error: 'Natural voice is temporarily unavailable.' }, 503);
  console.log('[tts] speech', { user: user.id.slice(0, 8), voice, lang, chars: spoken.length });

  const chunks = chunkTextForTts(spoken);
  try {
    const parts = [];
    for (const chunk of chunks) parts.push(await synthesizeChunk(chunk, voice));
    const audio = Buffer.concat(parts);
    return c.body(audio, 200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': String(audio.byteLength),
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'X-TTS-Voice': voice,
      'X-TTS-Chunks': String(chunks.length),
    });
  } catch (error) {
    const status = typeof (error as { status?: number }).status === 'number' ? (error as { status: number }).status : 503;
    const message = error instanceof Error ? error.message : 'Natural voice is temporarily unavailable.';
    return c.json({ error: message }, status === 429 ? 429 : 503);
  }
});
