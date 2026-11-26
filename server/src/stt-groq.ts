import { Hono } from 'hono';
import { db } from './db.js';
import { decryptConnector } from './connector-crypto.js';
import { requireUser, type AuthVars } from './lib/auth.js';

/**
 * Free speech-to-text fallback for browsers and wrappers without Web Speech: Groq Whisper on the user's
 * own already-connected free Groq account (free tier, no billing). Never logs or returns the key.
 */
export const sttApi = new Hono<AuthVars>();
sttApi.use('/stt/*', requireUser);

const GROQ = 'https://api.groq.com/openai/v1';
const MODEL = 'whisper-large-v3-turbo';

type Row = { encrypted_config: string | null; provider: string };

export function groqKeyFor(userId: string): string | null {
  let rows: Row[] = [];
  try { rows = db.prepare("SELECT encrypted_config, provider FROM ai_accounts WHERE user_id=? AND encrypted_config IS NOT NULL ORDER BY created_at").all(userId) as Row[]; } catch { return null; }
  for (const row of rows) {
    try {
      const secret = decryptConnector<{ apiKey?: string; baseUrl?: string }>(row.encrypted_config!);
      if (secret.apiKey && (row.provider === 'groq' || /api\.groq\.com/i.test(secret.baseUrl ?? ''))) return secret.apiKey;
    } catch { /* skip unreadable rows */ }
  }
  return null;
}

sttApi.get('/stt/status', (c) => c.json({ groq: !!groqKeyFor(c.get('user').id) }));

sttApi.post('/stt/groq', async (c) => {
  const key = groqKeyFor(c.get('user').id);
  if (!key) return c.json({ error: 'Connect a free Groq account in Settings → AI models to use voice here.' }, 409);
  const form = await c.req.formData().catch(() => null);
  const file = form?.get('file');
  if (!file || typeof file === 'string') return c.json({ error: 'file required' }, 400);
  if (file.size > 20 * 1024 * 1024) return c.json({ error: 'Recording too long' }, 413);
  if (file.size < 400) return c.json({ text: '', language: null });
  const out = new FormData();
  out.append('model', MODEL);
  out.append('response_format', 'verbose_json');
  const lang = String(form?.get('language') ?? '').toLowerCase();
  if (/^[a-z]{2}$/.test(lang)) out.append('language', lang);
  out.append('file', file, file.name || 'speech.webm');
  const r = await fetch(`${GROQ}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: out, signal: AbortSignal.timeout(45_000) }).catch(() => null);
  if (!r?.ok) {
    const status = r?.status ?? 502;
    console.warn('[stt] groq failed', status);
    return c.json({ error: status === 429 ? 'Groq’s free voice limit is reached for now. Try again in a bit.' : 'Transcription failed' }, status === 429 ? 429 : 502);
  }
  const j = (await r.json()) as { text?: string; language?: string };
  return c.json({ text: (j.text ?? '').trim(), language: j.language ?? null });
});
