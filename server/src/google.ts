/**
 * Direct Google OAuth (authorization code + PKCE) for Gmail and Google Calendar.
 * Supports multiple Gmail & Google Calendar accounts per user using a single
 * Google Cloud OAuth client (pasted, uploaded via client_secret_*.json, or set via
 * GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).
 * Tokens are encrypted with AES-256-GCM and never logged.
 */
import { Hono } from 'hono';
import { createHash, randomBytes } from 'node:crypto';
import { db, now } from './db.js';
import { env } from './env.js';
import { decryptConnector, encryptConnector } from './connector-crypto.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import type { CalendarEvent } from './calendar.js';
import { googleRefreshTokenExpiry } from './google-token-expiry.js';
import { newId } from './lib/ids.js';

export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/calendar.events',
];
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CALENDAR = 'https://www.googleapis.com/calendar/v3/calendars/primary';
const STATE_TTL_MS = 10 * 60_000;
export const TESTING_MODE_NOTE = 'While your OAuth consent screen is in “Testing” mode, Google expires the refresh token after 7 days. When that happens, click “Reconnect” (or publish the app to “In production” in Google Cloud to stop the weekly expiry).';

db.exec(`
CREATE TABLE IF NOT EXISTS google_oauth (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  encrypted_client TEXT,
  encrypted_tokens TEXT,
  email TEXT,
  scopes TEXT NOT NULL DEFAULT '',
  connected_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS google_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  encrypted_tokens TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '',
  is_primary INTEGER NOT NULL DEFAULT 0,
  connected_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, email)
);
CREATE TABLE IF NOT EXISTS google_oauth_states (
  state TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verifier TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`);

interface ClientConfig { clientId: string; clientSecret: string }
interface TokenSet { refreshToken: string; accessToken?: string; expiresAt?: number }
interface GoogleAccountRow {
  id: string;
  user_id: string;
  email: string;
  encrypted_tokens: string;
  scopes: string;
  is_primary: number;
  connected_at: number;
  updated_at: number;
}

export interface GoogleAccountSummary {
  id: string;
  email: string;
  isPrimary: boolean;
  connectedAt: number | null;
  tokenIssuedAt: number | null;
  expiresAt: number | null;
  daysRemaining: number | null;
  needsReconnect: boolean;
  reconnectReason: 'expired' | 'expiring_soon' | null;
  gmail: boolean;
  calendar: boolean;
}

export function googleRedirectUri(): string {
  return process.env.GOOGLE_REDIRECT_URI || new URL('/api/google/oauth/callback', env.appUrl).toString();
}

function row(userId: string) {
  return db.prepare('SELECT * FROM google_oauth WHERE user_id=?').get(userId) as any;
}

function ensureRow(userId: string) {
  db.prepare('INSERT OR IGNORE INTO google_oauth(user_id, updated_at) VALUES (?, ?)').run(userId, now());
}

function migrateLegacyAccountIfNeeded(userId: string) {
  const existingCount = (db.prepare('SELECT COUNT(*) as n FROM google_accounts WHERE user_id=?').get(userId) as { n: number } | undefined)?.n ?? 0;
  if (existingCount > 0) return;
  const legacy = row(userId);
  if (!legacy?.encrypted_tokens) return;
  const ts = Number(legacy.connected_at || legacy.updated_at || now());
  const email = String(legacy.email || 'primary@google').toLowerCase();
  db.prepare(
    'INSERT OR IGNORE INTO google_accounts(id, user_id, email, encrypted_tokens, scopes, is_primary, connected_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
  ).run(newId('gacct'), userId, email, legacy.encrypted_tokens, String(legacy.scopes ?? ''), ts, Number(legacy.updated_at || ts));
}

function accountRows(userId: string): GoogleAccountRow[] {
  migrateLegacyAccountIfNeeded(userId);
  return db.prepare('SELECT * FROM google_accounts WHERE user_id=? ORDER BY is_primary DESC, connected_at ASC').all(userId) as GoogleAccountRow[];
}

function syncLegacySummaryRow(userId: string) {
  ensureRow(userId);
  const accounts = db.prepare('SELECT * FROM google_accounts WHERE user_id=? ORDER BY is_primary DESC, connected_at ASC').all(userId) as GoogleAccountRow[];
  const primary = accounts[0];
  if (!primary) {
    db.prepare("UPDATE google_oauth SET encrypted_tokens=NULL, email=NULL, scopes='', connected_at=NULL, updated_at=? WHERE user_id=?").run(now(), userId);
    return;
  }
  if (!primary.is_primary) {
    db.prepare('UPDATE google_accounts SET is_primary=1 WHERE id=?').run(primary.id);
  }
  db.prepare('UPDATE google_oauth SET encrypted_tokens=?, email=?, scopes=?, connected_at=?, updated_at=? WHERE user_id=?')
    .run(primary.encrypted_tokens, primary.email, primary.scopes, primary.connected_at, now(), userId);
}

function clientFor(userId: string): { config: ClientConfig; source: 'ui' | 'env' } | null {
  const r = row(userId);
  if (r?.encrypted_client) {
    const config = decryptConnector<ClientConfig>(r.encrypted_client);
    if (config.clientId && config.clientSecret) return { config, source: 'ui' };
  }
  const id = process.env.GOOGLE_CLIENT_ID?.trim();
  const secret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (id && secret) return { config: { clientId: id, clientSecret: secret }, source: 'env' };
  return null;
}

function maskClientId(id: string): string {
  const head = id.split('.')[0] ?? id;
  return `${head.slice(0, 6)}…${head.slice(-4)}.apps.googleusercontent.com`;
}

function summarizeAccount(a: GoogleAccountRow): GoogleAccountSummary {
  const scopes = String(a.scopes ?? '').split(/\s+/).filter(Boolean);
  const connectedAt = a.connected_at ?? null;
  const expiry = googleRefreshTokenExpiry(connectedAt);
  return {
    id: a.id,
    email: a.email,
    isPrimary: !!a.is_primary,
    connectedAt,
    tokenIssuedAt: expiry.tokenIssuedAt,
    expiresAt: expiry.expiresAt,
    daysRemaining: expiry.daysRemaining,
    needsReconnect: expiry.needsReconnect,
    reconnectReason: expiry.reconnectReason,
    gmail: scopes.some((s) => s.includes('gmail')),
    calendar: scopes.some((s) => s.includes('calendar')),
  };
}

export function googleStatus(userId: string) {
  const client = clientFor(userId);
  const accounts = accountRows(userId).map(summarizeAccount);
  const primary = accounts[0] ?? null;
  const connected = accounts.length > 0;
  const anyExpired = accounts.find((a) => a.reconnectReason === 'expired');
  const anySoon = accounts.find((a) => a.needsReconnect);
  const worst = anyExpired ?? anySoon ?? primary;
  return {
    clientConfigured: !!client,
    clientSource: client?.source ?? null,
    clientIdHint: client ? maskClientId(client.config.clientId) : null,
    connected,
    email: primary?.email ?? null,
    connectedAt: primary?.connectedAt ?? null,
    tokenIssuedAt: primary?.tokenIssuedAt ?? null,
    expiresAt: primary?.expiresAt ?? null,
    daysRemaining: worst?.daysRemaining ?? null,
    needsReconnect: accounts.some((a) => a.needsReconnect),
    reconnectReason: anyExpired ? 'expired' : anySoon ? 'expiring_soon' : null,
    gmail: accounts.some((a) => a.gmail),
    calendar: accounts.some((a) => a.calendar),
    accounts,
    redirectUri: googleRedirectUri(),
    testingModeNote: TESTING_MODE_NOTE,
  };
}

export function isGoogleConnected(userId: string, what: 'gmail' | 'calendar'): boolean {
  const s = googleStatus(userId);
  return s.connected && s.clientConfigured && s[what];
}

/** Extract client_id and client_secret from a Google Cloud Console downloaded client_secret_*.json file. */
export function extractGoogleClientJson(raw: unknown): ClientConfig {
  let parsed: any = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); }
    catch { throw new Error('Invalid JSON file. Download the OAuth client JSON from Google Cloud Console.'); }
  }
  const container = parsed?.web ?? parsed?.installed ?? parsed;
  const clientId = String(container?.client_id ?? container?.clientId ?? '').trim();
  const clientSecret = String(container?.client_secret ?? container?.clientSecret ?? '').trim();
  if (!clientId || !clientSecret) {
    throw new Error('Could not find client_id and client_secret in that JSON file.');
  }
  return { clientId, clientSecret };
}

export function saveGoogleClient(userId: string, clientIdRaw: unknown, clientSecretRaw: unknown) {
  const clientId = String(clientIdRaw ?? '').trim();
  const clientSecret = String(clientSecretRaw ?? '').trim();
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('Paste the OAuth client ID ending in .apps.googleusercontent.com.');
  if (clientSecret.length < 10 || clientSecret.length > 200 || /\s/.test(clientSecret)) throw new Error('Paste the complete OAuth client secret.');
  ensureRow(userId);
  const r = row(userId);
  const previous = r?.encrypted_client ? decryptConnector<ClientConfig>(r.encrypted_client) : null;
  // Tokens belong to the client that issued them; a different client means signing in again.
  const clientChanged = previous && previous.clientId !== clientId;
  if (clientChanged) {
    db.prepare('DELETE FROM google_accounts WHERE user_id=?').run(userId);
  }
  db.prepare(`UPDATE google_oauth SET encrypted_client=?, updated_at=?${clientChanged ? ", encrypted_tokens=NULL, email=NULL, scopes='', connected_at=NULL" : ''} WHERE user_id=?`)
    .run(encryptConnector({ clientId, clientSecret } satisfies ClientConfig), now(), userId);
  return googleStatus(userId);
}

export function removeGoogleClient(userId: string) {
  db.prepare('DELETE FROM google_accounts WHERE user_id=?').run(userId);
  db.prepare("UPDATE google_oauth SET encrypted_client=NULL, encrypted_tokens=NULL, email=NULL, scopes='', connected_at=NULL, updated_at=? WHERE user_id=?").run(now(), userId);
  return googleStatus(userId);
}

const b64url = (buf: Buffer) => buf.toString('base64url');

export function startGoogleOAuth(userId: string, opts?: { loginHint?: string }): { url: string; state: string } {
  const client = clientFor(userId);
  if (!client) throw new Error('Save your Google OAuth client ID and secret first.');
  db.prepare('DELETE FROM google_oauth_states WHERE created_at < ?').run(now() - STATE_TTL_MS);
  const state = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  db.prepare('INSERT INTO google_oauth_states(state,user_id,verifier,created_at) VALUES (?,?,?,?)').run(state, userId, verifier, now());
  const params = new URLSearchParams({
    client_id: client.config.clientId,
    redirect_uri: googleRedirectUri(),
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'select_account consent',
    include_granted_scopes: 'true',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  const loginHint = opts?.loginHint?.trim();
  if (loginHint && loginHint.includes('@')) params.set('login_hint', loginHint);
  return { url: `${AUTH_URL}?${params}`, state };
}

async function tokenRequest(body: Record<string, string>): Promise<any> {
  const res = await fetch(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  const data = await res.json().catch(() => ({})) as any;
  if (!res.ok) {
    const code = String(data?.error ?? res.status);
    const err = new Error(code === 'invalid_grant'
      ? `Google sign-in has expired or was revoked. Click “Reconnect” to sign in again. ${TESTING_MODE_NOTE}`
      : `Google refused the request (${code}${data?.error_description ? `: ${String(data.error_description).slice(0, 160)}` : ''}).`);
    (err as any).code = code;
    throw err;
  }
  return data;
}

export async function completeGoogleOAuth(stateRaw: unknown, codeRaw: unknown): Promise<{ userId: string; email: string | null }> {
  const state = String(stateRaw ?? '');
  const code = String(codeRaw ?? '');
  const pending = state ? db.prepare('SELECT * FROM google_oauth_states WHERE state=?').get(state) as any : null;
  if (pending) db.prepare('DELETE FROM google_oauth_states WHERE state=?').run(state); // single use
  if (!pending || now() - pending.created_at > STATE_TTL_MS) throw new Error('This sign-in link expired or was already used. Start again from Settings → Connections.');
  if (!code) throw new Error('Google did not return an authorization code.');
  const client = clientFor(pending.user_id);
  if (!client) throw new Error('The Google OAuth client is no longer configured.');
  const tokens = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    code_verifier: pending.verifier,
    client_id: client.config.clientId,
    client_secret: client.config.clientSecret,
    redirect_uri: googleRedirectUri(),
  });
  const accessToken = String(tokens.access_token ?? '');
  let email: string | null = null;
  try {
    const info = await fetch(USERINFO_URL, { headers: { authorization: `Bearer ${accessToken}` } });
    if (info.ok) email = String(((await info.json()) as any).email ?? '').trim().toLowerCase() || null;
  } catch { /* email is cosmetic */ }

  migrateLegacyAccountIfNeeded(pending.user_id);
  const normalizedEmail = email || `google-${newId('acct')}@account`;
  const existingAccount = db.prepare('SELECT * FROM google_accounts WHERE user_id=? AND lower(email)=lower(?)').get(pending.user_id, normalizedEmail) as GoogleAccountRow | undefined;
  const existingTokens = existingAccount ? decryptConnector<TokenSet>(existingAccount.encrypted_tokens) : null;
  const refreshToken = String(tokens.refresh_token ?? existingTokens?.refreshToken ?? '');
  if (!refreshToken) throw new Error('Google did not return a refresh token. Remove the app at myaccount.google.com/permissions, then sign in again.');

  const encryptedTokens = encryptConnector({ refreshToken, accessToken, expiresAt: now() + Number(tokens.expires_in ?? 3600) * 1000 } satisfies TokenSet);
  const scopes = String(tokens.scope ?? GOOGLE_SCOPES.join(' '));
  const ts = now();

  if (existingAccount) {
    db.prepare('UPDATE google_accounts SET encrypted_tokens=?, scopes=?, connected_at=?, updated_at=? WHERE id=?')
      .run(encryptedTokens, scopes, ts, ts, existingAccount.id);
  } else {
    const hasAny = accountRows(pending.user_id).length > 0;
    db.prepare('INSERT INTO google_accounts(id, user_id, email, encrypted_tokens, scopes, is_primary, connected_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(newId('gacct'), pending.user_id, normalizedEmail, encryptedTokens, scopes, hasAny ? 0 : 1, ts, ts);
  }
  syncLegacySummaryRow(pending.user_id);
  return { userId: pending.user_id, email: email ?? normalizedEmail };
}

function resolveAccount(userId: string, accountSelector?: string): GoogleAccountRow | null {
  const accounts = accountRows(userId);
  if (!accounts.length) return null;
  if (accountSelector) {
    const target = accountSelector.trim().toLowerCase();
    const match = accounts.find((a) => a.id === accountSelector || a.email.toLowerCase() === target);
    if (match) return match;
  }
  return accounts[0];
}

async function accessTokenForAccount(userId: string, account: GoogleAccountRow): Promise<string> {
  const client = clientFor(userId);
  if (!client) throw new Error('Google is not connected. Use “Sign in with Google” in Settings → Connections.');
  const tokens = decryptConnector<TokenSet>(account.encrypted_tokens);
  if (tokens.accessToken && (tokens.expiresAt ?? 0) > now() + 60_000) return tokens.accessToken;
  const fresh = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: client.config.clientId, client_secret: client.config.clientSecret });
  const next: TokenSet = { refreshToken: String(fresh.refresh_token ?? tokens.refreshToken), accessToken: String(fresh.access_token), expiresAt: now() + Number(fresh.expires_in ?? 3600) * 1000 };
  const encrypted = encryptConnector(next);
  db.prepare('UPDATE google_accounts SET encrypted_tokens=?, updated_at=? WHERE id=?').run(encrypted, now(), account.id);
  if (account.is_primary) {
    db.prepare('UPDATE google_oauth SET encrypted_tokens=?, updated_at=? WHERE user_id=?').run(encrypted, now(), userId);
  }
  return next.accessToken!;
}

async function googleForAccount(userId: string, account: GoogleAccountRow, url: string, init: RequestInit = {}): Promise<any> {
  const token = await accessTokenForAccount(userId, account);
  const res = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> ?? {}), authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) } });
  const data = await res.json().catch(() => ({})) as any;
  if (!res.ok) {
    const message = String(data?.error?.message ?? data?.error ?? `HTTP ${res.status}`).slice(0, 200);
    if (res.status === 401) throw new Error(`Google rejected the sign-in for ${account.email}. Click “Reconnect” in Settings → Connections. ${TESTING_MODE_NOTE}`);
    if (res.status === 403 && /has not been used|disabled/i.test(message)) throw new Error(`Enable this API in your Google Cloud project: ${message}`);
    throw new Error(`Google API error (${account.email}): ${message}`);
  }
  return data;
}

export function setPrimaryGoogleAccount(userId: string, accountId: string) {
  const accounts = accountRows(userId);
  const target = accounts.find((a) => a.id === accountId);
  if (!target) throw new Error('Google account not found.');
  db.prepare('UPDATE google_accounts SET is_primary=0 WHERE user_id=?').run(userId);
  db.prepare('UPDATE google_accounts SET is_primary=1, updated_at=? WHERE id=?').run(now(), target.id);
  syncLegacySummaryRow(userId);
  return googleStatus(userId);
}

export async function disconnectGoogleAccount(userId: string, accountId: string) {
  const accounts = accountRows(userId);
  const target = accounts.find((a) => a.id === accountId);
  if (!target) throw new Error('Google account not found.');
  const tokens = decryptConnector<TokenSet>(target.encrypted_tokens);
  if (tokens?.refreshToken) {
    await fetch(REVOKE_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: tokens.refreshToken }) }).catch(() => undefined);
  }
  db.prepare('DELETE FROM google_accounts WHERE id=? AND user_id=?').run(target.id, userId);
  syncLegacySummaryRow(userId);
  return googleStatus(userId);
}

export async function disconnectGoogle(userId: string) {
  const accounts = accountRows(userId);
  for (const a of accounts) {
    const tokens = decryptConnector<TokenSet>(a.encrypted_tokens);
    if (tokens?.refreshToken) {
      await fetch(REVOKE_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: tokens.refreshToken }) }).catch(() => undefined);
    }
  }
  db.prepare('DELETE FROM google_accounts WHERE user_id=?').run(userId);
  syncLegacySummaryRow(userId);
  return googleStatus(userId);
}

// --- Gmail -----------------------------------------------------------------

const header = (msg: any, name: string) => String((msg.payload?.headers ?? []).find((h: any) => String(h.name).toLowerCase() === name.toLowerCase())?.value ?? '');

async function gmailListForAccount(userId: string, account: GoogleAccountRow, query: string, limit: number) {
  const params = new URLSearchParams({ maxResults: String(Math.min(Math.max(limit, 1), 30)) });
  if (query) params.set('q', query); else params.set('labelIds', 'INBOX');
  const list = await googleForAccount(userId, account, `${GMAIL}/messages?${params}`);
  const ids: string[] = (list.messages ?? []).map((m: any) => String(m.id));
  const out = [];
  for (const id of ids) {
    const msg = await googleForAccount(userId, account, `${GMAIL}/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`);
    const date = Number(msg.internalDate) || Date.parse(header(msg, 'Date')) || null;
    out.push({ id, subject: header(msg, 'Subject') || '(no subject)', from: header(msg, 'From'), date, unread: (msg.labelIds ?? []).includes('UNREAD'), snippet: String(msg.snippet ?? '').slice(0, 300), source: 'gmail', account: account.email });
  }
  return out;
}

async function gmailList(userId: string, query: string, limit: number, accountSelector?: string) {
  const accounts = accountSelector
    ? [resolveAccount(userId, accountSelector)].filter((a): a is GoogleAccountRow => !!a)
    : accountRows(userId).filter((a) => String(a.scopes).includes('gmail'));
  if (!accounts.length) throw new Error('Google is not connected. Use “Sign in with Google” in Settings → Connections.');
  if (accounts.length === 1) {
    return (await gmailListForAccount(userId, accounts[0], query, limit)).sort((a, b) => (b.date ?? 0) - (a.date ?? 0));
  }
  const settled = await Promise.allSettled(accounts.map((a) => gmailListForAccount(userId, a, query, limit)));
  const merged = settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  if (!merged.length) {
    const firstErr = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (firstErr) throw firstErr.reason;
  }
  return merged.sort((a, b) => (b.date ?? 0) - (a.date ?? 0)).slice(0, Math.min(Math.max(limit, 1), 30));
}

export const gmailRecent = (userId: string, limit = 10, account?: string) => gmailList(userId, '', limit, account);
export const gmailSearch = (userId: string, query: string, limit = 15, account?: string) => gmailList(userId, query, limit, account);

const clean = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
function encodeHeader(value: string): string {
  const v = clean(value);
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`;
}

export interface EmailAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
}

/** Build a minimal RFC 2822 message (plain or multipart/mixed when attachments are present). CR/LF are stripped from headers. */
export function buildRawEmail(opts: { from?: string | null; to: string; subject: string; body: string; attachments?: EmailAttachment[] }): string {
  const headers = [
    ...(opts.from ? [`From: ${clean(opts.from)}`] : []),
    `To: ${clean(opts.to)}`,
    `Subject: ${encodeHeader(opts.subject)}`,
    'MIME-Version: 1.0',
  ];
  const bodyB64 = Buffer.from(opts.body, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  const attachments = opts.attachments?.filter((a) => a.content.length > 0) ?? [];
  if (!attachments.length) {
    const lines = [
      ...headers,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      bodyB64,
    ];
    return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
  }
  const boundary = `myassistant_${randomBytes(12).toString('hex')}`;
  const parts: string[] = [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    bodyB64,
  ];
  for (const att of attachments) {
    const safeName = clean(att.filename).replace(/["\\]/g, '_') || 'attachment';
    const mime = clean(att.contentType) || 'application/octet-stream';
    parts.push(
      `--${boundary}`,
      `Content-Type: ${mime}; name="${safeName}"`,
      `Content-Disposition: attachment; filename="${safeName}"`,
      'Content-Transfer-Encoding: base64',
      '',
      att.content.toString('base64').replace(/.{76}/g, '$&\r\n'),
    );
  }
  parts.push(`--${boundary}--`, '');
  return Buffer.from(parts.join('\r\n'), 'utf8').toString('base64url');
}

export async function gmailCreateDraft(userId: string, to: string, subject: string, body: string, accountSelector?: string, attachments?: EmailAttachment[]): Promise<string> {
  const account = resolveAccount(userId, accountSelector);
  if (!account) throw new Error('Google is not connected. Use “Sign in with Google” in Settings → Connections.');
  const raw = buildRawEmail({ from: account.email, to, subject, body, attachments });
  const draft = await googleForAccount(userId, account, `${GMAIL}/drafts`, { method: 'POST', body: JSON.stringify({ message: { raw } }) });
  return String(draft.id);
}

export async function gmailSendDraft(userId: string, gmailDraftId: string, accountSelector?: string): Promise<string> {
  const account = resolveAccount(userId, accountSelector);
  if (!account) throw new Error('Google is not connected. Use “Sign in with Google” in Settings → Connections.');
  const sent = await googleForAccount(userId, account, `${GMAIL}/drafts/send`, { method: 'POST', body: JSON.stringify({ id: gmailDraftId }) });
  return String(sent.id ?? '');
}

export async function gmailSend(userId: string, to: string, subject: string, body: string, accountSelector?: string, attachments?: EmailAttachment[]): Promise<string> {
  const account = resolveAccount(userId, accountSelector);
  if (!account) throw new Error('Google is not connected. Use “Sign in with Google” in Settings → Connections.');
  const raw = buildRawEmail({ from: account.email, to, subject, body, attachments });
  const sent = await googleForAccount(userId, account, `${GMAIL}/messages/send`, { method: 'POST', body: JSON.stringify({ raw }) });
  return String(sent.id ?? '');
}

// --- Calendar --------------------------------------------------------------

async function googleAgendaForAccount(userId: string, account: GoogleAccountRow, from: number, to: number): Promise<CalendarEvent[]> {
  const params = new URLSearchParams({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '100' });
  const data = await googleForAccount(userId, account, `${CALENDAR}/events?${params}`);
  return (data.items ?? []).filter((e: any) => e.status !== 'cancelled').map((e: any) => {
    const allDay = !!e.start?.date;
    const start = allDay ? Date.parse(`${e.start.date}T00:00:00Z`) : Date.parse(e.start?.dateTime);
    const end = allDay ? Date.parse(`${e.end?.date ?? e.start.date}T00:00:00Z`) : Date.parse(e.end?.dateTime ?? e.start?.dateTime);
    return { id: `google:${e.id}`, title: String(e.summary ?? '(no title)'), start, end, location: e.location ? String(e.location) : undefined, allDay };
  }).filter((e: CalendarEvent) => Number.isFinite(e.start));
}

export async function googleAgenda(userId: string, from: number, to: number, accountSelector?: string): Promise<CalendarEvent[]> {
  const accounts = accountSelector
    ? [resolveAccount(userId, accountSelector)].filter((a): a is GoogleAccountRow => !!a)
    : accountRows(userId).filter((a) => String(a.scopes).includes('calendar'));
  if (!accounts.length) throw new Error('Google is not connected. Use “Sign in with Google” in Settings → Connections.');
  if (accounts.length === 1) return googleAgendaForAccount(userId, accounts[0], from, to);
  const settled = await Promise.allSettled(accounts.map((a) => googleAgendaForAccount(userId, a, from, to)));
  const merged = settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  if (!merged.length) {
    const firstErr = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (firstErr) throw firstErr.reason;
  }
  return merged.sort((a, b) => a.start - b.start).slice(0, 100);
}

export async function googleCreateEvent(userId: string, input: { title: string; start: number; end: number; location?: string; notes?: string; allDay?: boolean; account?: string }) {
  const account = resolveAccount(userId, input.account);
  if (!account) throw new Error('Google is not connected. Use “Sign in with Google” in Settings → Connections.');
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const body = {
    summary: input.title,
    location: input.location || undefined,
    description: input.notes || undefined,
    start: input.allDay ? { date: day(input.start) } : { dateTime: new Date(input.start).toISOString() },
    end: input.allDay ? { date: day(Math.max(input.end, input.start + 86_400_000)) } : { dateTime: new Date(input.end).toISOString() },
  };
  const created = await googleForAccount(userId, account, `${CALENDAR}/events`, { method: 'POST', body: JSON.stringify(body) });
  return { id: `google:${created.id}`, title: input.title, start: input.start, end: input.end, location: input.location ?? '', link: created.htmlLink ?? null, account: account.email, note: `Added to your Google Calendar (${account.email}).` };
}

export async function testGoogle(userId: string, accountId?: string) {
  const account = resolveAccount(userId, accountId);
  if (!account) throw new Error('Google is not connected yet.');
  const summary = summarizeAccount(account);
  const result: { ok: true; email: string | null; gmail?: number; calendar?: number } = { ok: true, email: account.email };
  if (summary.gmail) result.gmail = Number((await googleForAccount(userId, account, `${GMAIL}/profile`)).messagesTotal ?? 0);
  if (summary.calendar) result.calendar = (await googleAgendaForAccount(userId, account, Date.now(), Date.now() + 7 * 86_400_000)).length;
  return result;
}

// --- Routes ----------------------------------------------------------------

function page(title: string, message: string, ok: boolean, email?: string | null) {
  const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
  const origin = new URL('/', env.appUrl).origin;
  const payload = JSON.stringify({ type: 'myassistant:google-oauth', ok, email: email ?? null });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="font-family:-apple-system,system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px;color:#111;line-height:1.5">
<h1 style="font-size:22px">${ok ? '✅' : '⚠️'} ${esc(title)}</h1><p>${esc(message)}</p>
<p><a href="${esc(new URL('/', env.appUrl).toString())}">Back to My Assistants</a></p>
<script>try{if(window.opener&&!window.opener.closed){window.opener.postMessage(${payload},${JSON.stringify(origin)});${ok ? 'setTimeout(function(){window.close();},600);' : ''}}}catch(e){}</script>
</body></html>`;
}

export const googleApi = new Hono<AuthVars>();

// Top-level redirect from Google: authenticated by the single-use, user-bound state (+ PKCE), not by the session cookie.
googleApi.get('/oauth/callback', async (c) => {
  c.header('Cache-Control', 'no-store');
  const error = c.req.query('error');
  if (error) {
    const state = c.req.query('state');
    if (state) db.prepare('DELETE FROM google_oauth_states WHERE state=?').run(state);
    return c.html(page('Google sign-in cancelled', error === 'access_denied' ? 'You declined access. Nothing was connected. If you saw “access blocked”, add your Gmail as a test user on the OAuth consent screen.' : `Google returned: ${error}.`, false), 400);
  }
  try {
    const { email } = await completeGoogleOAuth(c.req.query('state'), c.req.query('code'));
    return c.html(page('Google connected', `${email ?? 'Your Google account'} is connected for Gmail and Google Calendar. This window will close automatically.`, true, email));
  } catch (e) {
    return c.html(page('Google sign-in failed', (e as Error).message, false), 400);
  }
});

googleApi.use('/*', requireUser);
googleApi.get('/status', (c) => c.json(googleStatus(c.get('user').id)));
googleApi.put('/client', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { clientId?: unknown; clientSecret?: unknown; clientJson?: unknown };
  try {
    if (body.clientJson !== undefined) {
      const { clientId, clientSecret } = extractGoogleClientJson(body.clientJson);
      return c.json(saveGoogleClient(c.get('user').id, clientId, clientSecret));
    }
    return c.json(saveGoogleClient(c.get('user').id, body.clientId, body.clientSecret));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});
googleApi.delete('/client', async (c) => { await disconnectGoogle(c.get('user').id); return c.json(removeGoogleClient(c.get('user').id)); });
googleApi.post('/oauth/start', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { loginHint?: unknown };
  const loginHint = typeof body.loginHint === 'string' ? body.loginHint : undefined;
  try { return c.json({ url: startGoogleOAuth(c.get('user').id, { loginHint }).url }); }
  catch (e) { return c.json({ error: (e as Error).message }, 400); }
});
googleApi.post('/test', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { accountId?: unknown };
  const accountId = typeof body.accountId === 'string' ? body.accountId : undefined;
  try { return c.json(await testGoogle(c.get('user').id, accountId)); }
  catch (e) { return c.json({ error: (e as Error).message }, 502); }
});
googleApi.put('/accounts/:id/primary', (c) => {
  try { return c.json(setPrimaryGoogleAccount(c.get('user').id, c.req.param('id'))); }
  catch (e) { return c.json({ error: (e as Error).message }, 404); }
});
googleApi.delete('/accounts/:id', async (c) => {
  try { return c.json(await disconnectGoogleAccount(c.get('user').id, c.req.param('id'))); }
  catch (e) { return c.json({ error: (e as Error).message }, 404); }
});
googleApi.delete('/', async (c) => c.json(await disconnectGoogle(c.get('user').id)));
