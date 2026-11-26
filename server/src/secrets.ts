/**
 * Per-Bot secret store (API keys, tokens, passwords) filled through the secure `request_secret` card.
 *
 * Values are AES-256-GCM encrypted at rest (same server key as connector credentials) and never go into
 * chat rows, model history, logs or tool-call args. Tools reference them by name:
 *   - `{{secret:NAME}}` anywhere in a tool argument is substituted at execution time;
 *   - shell commands that mention `$NAME` / `${NAME}` get it exported as an env var.
 * Every tool result is scrubbed of stored values before it reaches the chat or the model.
 */
import { db, now } from './db.js';
import { decryptConnector, encryptConnector } from './connector-crypto.js';
import { redactText } from './redact.js';

db.exec(`
CREATE TABLE IF NOT EXISTS bot_secrets (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  label TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, name)
);
`);

export const REDACTED = '[REDACTED]';
export const MAX_SECRET_LENGTH = 8192;

/** "gemini api key" → "GEMINI_API_KEY". Returns '' when nothing usable is left. */
export function normalizeSecretName(raw: unknown): string {
  const name = String(raw ?? '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  if (!name) return '';
  return /^[A-Z]/.test(name) ? name : `S_${name}`.slice(0, 64);
}

export interface SecretInfo { name: string; label: string; createdAt: number; updatedAt: number }

export function setSecret(userId: string, botId: string, nameRaw: unknown, labelRaw: unknown, valueRaw: unknown): SecretInfo {
  const name = normalizeSecretName(nameRaw);
  if (!name) throw new Error('This secret needs a name.');
  const value = typeof valueRaw === 'string' ? valueRaw.trim() : '';
  if (!value) throw new Error('Enter a value.');
  if (value.length > MAX_SECRET_LENGTH) throw new Error('That value is too long.');
  const label = String(labelRaw ?? '').trim().slice(0, 120) || name;
  const t = now();
  db.prepare(`INSERT INTO bot_secrets(bot_id,user_id,name,label,value_enc,created_at,updated_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(bot_id,name) DO UPDATE SET label=excluded.label,value_enc=excluded.value_enc,updated_at=excluded.updated_at`)
    .run(botId, userId, name, label, encryptConnector({ v: value }), t, t);
  return listSecrets(userId, botId).find((s) => s.name === name)!;
}

export function listSecrets(userId: string, botId: string): SecretInfo[] {
  return (db.prepare('SELECT name,label,created_at,updated_at FROM bot_secrets WHERE user_id=? AND bot_id=? ORDER BY name').all(userId, botId) as any[])
    .map((r) => ({ name: r.name, label: r.label, createdAt: r.created_at, updatedAt: r.updated_at }));
}

export function deleteSecret(userId: string, botId: string, nameRaw: unknown): boolean {
  return db.prepare('DELETE FROM bot_secrets WHERE user_id=? AND bot_id=? AND name=?').run(userId, botId, normalizeSecretName(nameRaw)).changes > 0;
}

/** Server-side only. Never return this to the client, the model, or a log line. */
export function getSecretValue(userId: string, botId: string, nameRaw: unknown): string | null {
  const row = db.prepare('SELECT value_enc FROM bot_secrets WHERE user_id=? AND bot_id=? AND name=?').get(userId, botId, normalizeSecretName(nameRaw)) as any;
  if (!row) return null;
  try { return decryptConnector<{ v: string }>(row.value_enc).v; } catch { return null; }
}

function secretValues(userId: string, botId: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of db.prepare('SELECT name,value_enc FROM bot_secrets WHERE user_id=? AND bot_id=?').all(userId, botId) as any[]) {
    try { out.set(r.name, decryptConnector<{ v: string }>(r.value_enc).v); } catch { /* unreadable (rotated server key) */ }
  }
  return out;
}

const REF = /\{\{\s*secret:([A-Za-z0-9_]+)\s*\}\}/g;
const SHELL_TOOLS = new Set(['shell', 'mac_shell']);
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function substitute(value: any, values: Map<string, string>, missing: Set<string>): any {
  if (typeof value === 'string') return value.replace(REF, (m, n) => { const k = normalizeSecretName(n); const v = values.get(k); if (v === undefined) { missing.add(k); return m; } return v; });
  if (Array.isArray(value)) return value.map((v) => substitute(v, values, missing));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, values, missing)]));
  return value;
}

/** Resolve secret references in tool arguments right before execution. Throws on an unknown secret. */
export function resolveSecretRefs(userId: string, botId: string, toolName: string, args: any): any {
  const values = secretValues(userId, botId);
  const missing = new Set<string>();
  let out = substitute(args, values, missing);
  if (missing.size) throw new Error(`No saved secret named ${[...missing].join(', ')}. Use request_secret to ask the user for it.`);
  if (SHELL_TOOLS.has(toolName) && out && typeof out.command === 'string' && values.size) {
    const exports: string[] = [];
    for (const [name, v] of values) if (new RegExp(`\\$\\{?${name}\\b`).test(out.command)) exports.push(`export ${name}=${shellQuote(v)}`);
    if (exports.length) out = { ...out, command: `${exports.join('; ')}; ${out.command}` };
  }
  return out;
}

function scrub(text: string, values: string[]): string {
  let out = text;
  for (const v of values) if (v.length >= 4 && out.includes(v)) out = out.split(v).join(REDACTED);
  return out;
}

/** Deep-replace every stored secret value of this Bot with [REDACTED]. Inline images are left alone. */
export function redactSecretValues<T>(userId: string, botId: string, value: T): T {
  const values = [...secretValues(userId, botId).values()].sort((a, b) => b.length - a.length);
  if (!values.length) return value;
  const walk = (v: any): any => {
    if (typeof v === 'string') return scrub(v, values);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      if (v.type === 'input_image') return v;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return walk(value);
}

/** System-prompt section shared by every Bot. */
export function secretsPrompt(userId: string, botId: string): string {
  const saved = listSecrets(userId, botId);
  return `## Secrets (API keys, tokens, passwords)
- Whenever you need an API key, token, password, webhook secret or any other credential from the user (connecting a provider or AI account, a service login, a webhook), call request_secret with a clear label, an ENV-style name and a one-line description. It shows a secure masked card and ends your turn. NEVER ask the user to paste a secret in a chat message, and never write one in a reply, file, memory or task.
- Saved secrets are referenced by name only: {{secret:NAME}} inside any tool argument (e.g. an HTTP header), or $NAME in shell/mac_shell commands. To connect an AI provider with a saved key ("Use API key"), call connect_ai_account_with_secret. You never see the values; tool output that contains one shows [REDACTED].
- If the user's message contains something like [REDACTED API KEY] or a pasted key/password, tell them briefly that secrets shouldn't go in chat (it was hidden; they may want to rotate it) and point them to the secure card shown below their message, or call request_secret.
- Saved for you: ${saved.length ? saved.map((s) => `${s.name} (${s.label})`).join(', ') : 'none yet'}.`;
}

// ---------- pasted secrets in chat ----------

const GUESSES: [RegExp, string, string][] = [
  [/\bAIza[0-9A-Za-z_-]{30,}/, 'GEMINI_API_KEY', 'Gemini API key'],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}/, 'ANTHROPIC_API_KEY', 'Anthropic API key'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}/, 'OPENAI_API_KEY', 'OpenAI API key'],
  [/\bgsk_[A-Za-z0-9]{16,}/, 'GROQ_API_KEY', 'Groq API key'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/, 'GITHUB_TOKEN', 'GitHub token'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, 'SLACK_TOKEN', 'Slack token'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, 'AWS_ACCESS_KEY_ID', 'AWS access key'],
  [/\bGOCSPX-[A-Za-z0-9_-]{10,}/, 'GOOGLE_CLIENT_SECRET', 'Google client secret'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'PRIVATE_KEY', 'Private key'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, 'API_TOKEN', 'Access token'],
  [/\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|secret)\s*(?:is|est|:|=)/i, 'API_KEY', 'API key'],
  [/\b(?:password|passwd|passcode|mot de passe|mdp)\s*(?:is|est|:|=)/i, 'PASSWORD', 'Password'],
];

/**
 * Detect a key/token/password pasted into chat. Returns the scrubbed text plus a suggested name/label for
 * the secure card, or null when nothing secret-looking was found. Card numbers and IBANs are left to the
 * normal privacy redaction (they aren't credentials a Bot can use).
 */
export function detectPastedSecret(text: string): { redacted: string; name: string; label: string } | null {
  if (!text) return null;
  const guess = GUESSES.find(([re]) => re.test(text));
  if (!guess) return null;
  const redacted = redactText(text, { secrets: true, pii: false });
  if (redacted === text) return null;
  return { redacted, name: guess[1], label: guess[2] };
}
