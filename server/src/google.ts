/**
 * Direct Google OAuth (authorization code + PKCE) for Gmail and Google Calendar.
 * Supports multiple Gmail & Google Calendar accounts per user using their choice of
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
CREATE TABLE IF NOT EXISTS google_oauth_profiles (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  label TEXT NOT NULL,
  encrypted_client TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, id)
);
`);

db.transaction(() => {
  for (const [table, column] of [
    ['google_oauth', 'default_client_id'],
    ['google_accounts', 'client_id'],
    ['google_oauth_states', 'client_id'],
    ['google_oauth_states', 'account_id'],
  ]) {
    const columns = db.pragma(`table_info(${table})`) as { name: string }[];
    if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
  }
})();

interface ClientConfig { clientId: string; clientSecret: string }
interface ClientProfile { id: string; label: string; config: ClientConfig; source: 'ui' | 'env' }
interface TokenSet { refreshToken: string; accessToken?: string; expiresAt?: number }
interface GoogleAccountRow {
  id: string;
  user_id: string;
  email: string;
  client_id: string | null;
  encrypted_tokens: string;
  scopes: string;
  is_primary: number;
  connected_at: number;
  updated_at: number;
}

export interface GoogleAccountSummary {
  id: string;
  clientId: string | null;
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
    'INSERT OR IGNORE INTO google_accounts(id, user_id, email, encrypted_tokens, scopes, is_primary, connected_at, updated_at, client_id) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)',
  ).run(newId('gacct'), userId, email, legacy.encrypted_tokens, String(legacy.scopes ?? ''), ts, Number(legacy.updated_at || ts), legacy.default_client_id);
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

const profileId = (clientId: string) => 'gclient_' + createHash('sha256').update(clientId).digest('base64url');

function clientsFor(userId: string): ClientProfile[] {
  const envId = process.env.GOOGLE_CLIENT_ID?.trim();
  const envSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const envProfile: ClientProfile | null = envId && envSecret
    ? { id: profileId(envId), label: 'Server OAuth client', config: { clientId: envId, clientSecret: envSecret }, source: 'env' }
    : null;
  const legacy = row(userId);
  let defaultId = legacy?.default_client_id;
  // Existing accounts and pending sign-ins were issued under the original client.
  if (legacy?.encrypted_client || (legacy && defaultId === null && envProfile)) {
    db.transaction(() => {
      const blob = legacy.encrypted_client;
      if (blob) {
        const config = decryptConnector<ClientConfig>(blob);
        defaultId = profileId(config.clientId);
        db.prepare('INSERT OR IGNORE INTO google_oauth_profiles(user_id,id,label,encrypted_client,created_at) VALUES (?,?,?,?,?)')
          .run(userId, defaultId, maskClientId(config.clientId), blob, legacy.updated_at);
      } else {
        defaultId = envProfile!.id;
      }
      db.prepare('UPDATE google_oauth SET encrypted_client=NULL, default_client_id=? WHERE user_id=?').run(defaultId, userId);
      db.prepare('UPDATE google_accounts SET client_id=? WHERE user_id=? AND client_id IS NULL').run(defaultId, userId);
      db.prepare('UPDATE google_oauth_states SET client_id=? WHERE user_id=? AND client_id IS NULL').run(defaultId, userId);
    })();
  }
  const rows = db.prepare('SELECT id, label, encrypted_client FROM google_oauth_profiles WHERE user_id=? ORDER BY created_at, rowid').all(userId) as { id: string; label: string; encrypted_client: string }[];
  const profiles: ClientProfile[] = rows.map((r) => ({ id: r.id, label: r.label, source: 'ui', config: decryptConnector<ClientConfig>(r.encrypted_client) }));
  if (envProfile && !profiles.some((p) => p.id === envProfile.id)) profiles.push(envProfile);
  return profiles.sort((a, b) => Number(b.id === defaultId) - Number(a.id === defaultId));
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
    clientId: a.client_id,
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
  const profiles = clientsFor(userId);
  const client = profiles[0];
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
    clients: profiles.map((p) => ({ id: p.id, label: p.label, source: p.source, clientIdHint: maskClientId(p.config.clientId), isDefault: p === client })),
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
  return !!resolveAccount(userId, undefined, what);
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

export function saveGoogleClient(userId: string, clientIdRaw: unknown, clientSecretRaw: unknown, labelRaw?: unknown) {
  const clientId = String(clientIdRaw ?? '').trim();
  const clientSecret = String(clientSecretRaw ?? '').trim();
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('Paste the OAuth client ID ending in .apps.googleusercontent.com.');
  if (clientSecret.length < 10 || clientSecret.length > 200 || /\s/.test(clientSecret)) throw new Error('Paste the complete OAuth client secret.');
  const profiles = clientsFor(userId);
  const id = profileId(clientId);
  const label = String(labelRaw ?? '').trim().slice(0, 100) || profiles.find((p) => p.id === id)?.label || maskClientId(clientId);
  const encryptedClient = encryptConnector({ clientId, clientSecret } satisfies ClientConfig);
  db.transaction(() => {
    ensureRow(userId);
    db.prepare(`INSERT INTO google_oauth_profiles(user_id,id,label,encrypted_client,created_at) VALUES (?,?,?,?,?)
      ON CONFLICT(user_id,id) DO UPDATE SET label=excluded.label, encrypted_client=excluded.encrypted_client`)
      .run(userId, id, label, encryptedClient, now());
    db.prepare('UPDATE google_oauth SET default_client_id=coalesce(default_client_id, ?) WHERE user_id=?').run(profiles[0]?.id ?? id, userId);
  })();
  return googleStatus(userId);
}

export function setDefaultGoogleClient(userId: string, id: string) {
  if (!clientsFor(userId).some((p) => p.id === id)) throw new Error('Google OAuth client not found.');
  ensureRow(userId);
  db.prepare('UPDATE google_oauth SET default_client_id=? WHERE user_id=?').run(id, userId);
  return googleStatus(userId);
}

export async function removeGoogleClient(userId: string, id?: string) {
  const profiles = clientsFor(userId);
  const target = id === undefined ? profiles[0] : profiles.find((p) => p.id === id);
  if (!target) throw new Error('Google OAuth client not found.');
  if (target.source === 'env') throw new Error('This OAuth client is managed in the server settings.');
  const accounts = accountRows(userId).filter((a) => a.client_id === target.id);
  db.transaction(() => {
    db.prepare('DELETE FROM google_oauth_states WHERE user_id=? AND client_id=?').run(userId, target.id);
    db.prepare('DELETE FROM google_accounts WHERE user_id=? AND client_id=?').run(userId, target.id);
    db.prepare('DELETE FROM google_oauth_profiles WHERE user_id=? AND id=?').run(userId, target.id);
    db.prepare('UPDATE google_oauth SET default_client_id=? WHERE user_id=? AND default_client_id=?')
      .run(profiles.find((p) => p.id !== target.id)?.id ?? null, userId, target.id);
    syncLegacySummaryRow(userId);
  })();
  await Promise.all(accounts.map(revokeGoogleAccount));
  return googleStatus(userId);
}

const b64url = (buf: Buffer) => buf.toString('base64url');

export function startGoogleOAuth(userId: string, opts?: { loginHint?: string; accountId?: string; clientId?: string }): { url: string; state: string } {
  const profiles = clientsFor(userId);
  const account = opts?.accountId ? accountRows(userId).find((a) => a.id === opts.accountId) : undefined;
  if (opts?.accountId && !account) throw new Error('Google account not found.');
  const client = opts?.clientId !== undefined
    ? profiles.find((p) => p.id === opts.clientId)
    : profiles.find((p) => p.id === account?.client_id) ?? profiles[0];
  if (!client) throw new Error('Save your Google OAuth client ID and secret first.');
  db.prepare('DELETE FROM google_oauth_states WHERE created_at < ?').run(now() - STATE_TTL_MS);
  const state = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  db.prepare('INSERT INTO google_oauth_states(state,user_id,verifier,created_at,client_id,account_id) VALUES (?,?,?,?,?,?)')
    .run(state, userId, verifier, now(), client.id, account?.id ?? null);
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
  const loginHint = account?.email ?? opts?.loginHint?.trim();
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

interface PendingGoogleSignIn {
  state: string;
  user_id: string;
  client_id: string | null;
  account_id: string | null;
  verifier: string;
  created_at: number;
}

export async function completeGoogleOAuth(stateRaw: unknown, codeRaw: unknown): Promise<{ userId: string; email: string }> {
  const state = String(stateRaw ?? '');
  const code = String(codeRaw ?? '');
  const pending = db.transaction(() => {
    const pending = db.prepare("SELECT * FROM google_oauth_states WHERE state=? AND verifier<>''").get(state) as PendingGoogleSignIn | undefined;
    if (pending) db.prepare("UPDATE google_oauth_states SET verifier='' WHERE state=?").run(state);
    return pending;
  })();
  if (!pending) throw new Error('This sign-in link expired or was already used. Start again from Settings → Connections.');
  try {
    if (now() - pending.created_at > STATE_TTL_MS) throw new Error('This sign-in link expired. Start again from Settings → Connections.');
    if (!code) throw new Error('Google did not return an authorization code.');
    return await finishGoogleSignIn(pending, code);
  } finally {
    db.prepare('DELETE FROM google_oauth_states WHERE state=?').run(state);
  }
}

async function finishGoogleSignIn(pending: PendingGoogleSignIn, code: string) {
  const profiles = clientsFor(pending.user_id);
  const client = profiles.find((p) => p.id === pending.client_id);
  if (!client) throw new Error('The OAuth client for this sign-in has changed. Start again from Settings → Connections.');
  const tokens = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    code_verifier: pending.verifier,
    client_id: client.config.clientId,
    client_secret: client.config.clientSecret,
    redirect_uri: googleRedirectUri(),
  });
  const accessToken = String(tokens.access_token ?? '');
  const info = await fetch(USERINFO_URL, { headers: { authorization: `Bearer ${accessToken}` } });
  const email = info.ok ? String(((await info.json()) as {email?: unknown}).email ?? '').trim().toLowerCase() : '';
  if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error('Google did not confirm the email address. Sign in again to connect this account.');

  db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM google_oauth_states WHERE state=? AND client_id=?').get(pending.state, client.id)) {
      throw new Error('This connection was removed during sign-in. Start again from Settings → Connections.');
    }
    const accounts = accountRows(pending.user_id);
    const target = pending.account_id ? accounts.find((a) => a.id === pending.account_id) : undefined;
    if (pending.account_id && (!target || target.email.toLowerCase() !== email)) throw new Error('Sign in with the email address of the Google account you are reconnecting.');
    const existing = accounts.find((a) => a.email.toLowerCase() === email);
    const previous = existing?.client_id === client.id ? decryptConnector<TokenSet>(existing.encrypted_tokens) : null;
    const refreshToken = String(tokens.refresh_token ?? previous?.refreshToken ?? '');
    if (!refreshToken) throw new Error('Google did not return a refresh token. Remove the app at myaccount.google.com/permissions, then sign in again.');
    const ts = now();
    const encrypted = encryptConnector({ refreshToken, accessToken, expiresAt: ts + Number(tokens.expires_in ?? 3600) * 1000 } satisfies TokenSet);
    const scopes = String(tokens.scope ?? GOOGLE_SCOPES.join(' '));
    if (existing) {
      db.prepare('UPDATE google_accounts SET client_id=?, encrypted_tokens=?, scopes=?, connected_at=?, updated_at=? WHERE id=?')
        .run(client.id, encrypted, scopes, ts, ts, existing.id);
    } else {
      db.prepare('INSERT INTO google_accounts(id,user_id,client_id,email,encrypted_tokens,scopes,is_primary,connected_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(newId('gacct'), pending.user_id, client.id, email, encrypted, scopes, accounts.length ? 0 : 1, ts, ts);
    }
    syncLegacySummaryRow(pending.user_id);
  })();
  return { userId: pending.user_id, email };
}

type GoogleCapability = 'gmail' | 'calendar';

function availableAccounts(userId: string, capability?: GoogleCapability) {
  const profiles = clientsFor(userId);
  const accounts = accountRows(userId);
  return capability
    ? accounts.filter((a) => a.scopes.includes(capability) && profiles.some((p) => p.id === a.client_id))
    : accounts;
}

function resolveAccount(userId: string, accountSelector?: string, capability?: GoogleCapability): GoogleAccountRow | null {
  const accounts = availableAccounts(userId, capability);
  if (accountSelector !== undefined) {
    const key = accountSelector.trim().toLowerCase();
    return accounts.find((a) => a.id === accountSelector || a.email.toLowerCase() === key) ?? null;
  }
  return accounts[0] ?? null;
}

export function googleAccountFor(userId: string, capability: GoogleCapability, selector?: string): GoogleAccountSummary | null {
  const account = resolveAccount(userId, selector, capability);
  return account ? summarizeAccount(account) : null;
}

async function accessTokenForAccount(userId: string, account: GoogleAccountRow): Promise<string> {
  const client = clientsFor(userId).find((p) => p.id === account.client_id);
  if (!client) throw new Error('The OAuth client for this Google account is unavailable. Reconnect it in Settings → Connections.');
  const tokens = decryptConnector<TokenSet>(account.encrypted_tokens);
  if (tokens.accessToken && (tokens.expiresAt ?? 0) > now() + 60_000) return tokens.accessToken;
  const fresh = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: client.config.clientId, client_secret: client.config.clientSecret });
  const next: TokenSet = { refreshToken: String(fresh.refresh_token ?? tokens.refreshToken), accessToken: String(fresh.access_token), expiresAt: now() + Number(fresh.expires_in ?? 3600) * 1000 };
  const encrypted = encryptConnector(next);
  const changed = db.transaction(() => {
    const { changes } = db.prepare('UPDATE google_accounts SET encrypted_tokens=?, updated_at=? WHERE id=? AND encrypted_tokens=?').run(encrypted, now(), account.id, account.encrypted_tokens);
    if (changes) syncLegacySummaryRow(userId);
    return changes;
  })();
  if (!changed) {
    const current = resolveAccount(userId, account.id);
    if (!current) throw new Error('This Google account was disconnected during the request.');
    return accessTokenForAccount(userId, current);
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
    throw Object.assign(new Error(`Google API error (${account.email}): ${message}`), { status: res.status });
  }
  return data;
}

export function setPrimaryGoogleAccount(userId: string, accountId: string) {
  const accounts = accountRows(userId);
  const target = accounts.find((a) => a.id === accountId);
  if (!target) throw new Error('Google account not found.');
  db.transaction(() => {
    db.prepare('UPDATE google_accounts SET is_primary=(id=?) WHERE user_id=?').run(target.id, userId);
    syncLegacySummaryRow(userId);
  })();
  return googleStatus(userId);
}

async function revokeGoogleAccount(account: GoogleAccountRow) {
  const tokens = decryptConnector<TokenSet>(account.encrypted_tokens);
  if (tokens.refreshToken) {
    await fetch(REVOKE_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: tokens.refreshToken }), signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  }
}

export async function disconnectGoogleAccount(userId: string, accountId: string) {
  const target = accountRows(userId).find((a) => a.id === accountId);
  if (!target) throw new Error('Google account not found.');
  db.transaction(() => {
    db.prepare('DELETE FROM google_oauth_states WHERE user_id=? AND account_id=?').run(userId, accountId);
    db.prepare('DELETE FROM google_accounts WHERE id=? AND user_id=?').run(target.id, userId);
    syncLegacySummaryRow(userId);
  })();
  await revokeGoogleAccount(target);
  return googleStatus(userId);
}

export async function disconnectGoogle(userId: string) {
  const accounts = accountRows(userId);
  db.transaction(() => {
    db.prepare('DELETE FROM google_oauth_states WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM google_accounts WHERE user_id=?').run(userId);
    syncLegacySummaryRow(userId);
  })();
  await Promise.all(accounts.map(revokeGoogleAccount));
  return googleStatus(userId);
}

// --- Gmail -----------------------------------------------------------------

const header = (msg: any, name: string) => String((msg.payload?.headers ?? []).find((h: any) => String(h.name).toLowerCase() === name.toLowerCase())?.value ?? '');

function stripHtmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractGmailPayload(part: any): { plain: string[]; html: string[]; attachments: string[] } {
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: string[] = [];
  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return;
    const filename = typeof node.filename === 'string' ? node.filename.trim() : '';
    const mime = String(node.mimeType ?? '').toLowerCase();
    if (filename) attachments.push(filename);
    const data = node.body?.data;
    if (typeof data === 'string' && data && !filename) {
      const text = Buffer.from(data, 'base64url').toString('utf8');
      if (mime === 'text/plain') plain.push(text);
      else if (mime === 'text/html') html.push(text);
    }
    if (Array.isArray(node.parts)) {
      for (const child of node.parts) visit(child);
    }
  };
  visit(part);
  return { plain, html, attachments };
}

async function gmailListForAccount(userId: string, account: GoogleAccountRow, query: string, limit: number) {
  const params = new URLSearchParams({ maxResults: String(Math.min(Math.max(limit, 1), 30)) });
  if (query) params.set('q', query); else params.set('labelIds', 'INBOX');
  const list = await googleForAccount(userId, account, `${GMAIL}/messages?${params}`);
  const ids: string[] = (list.messages ?? []).map((m: any) => String(m.id));
  const out = [];
  for (const id of ids) {
    const msg = await googleForAccount(userId, account, `${GMAIL}/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Reply-To&metadataHeaders=Message-ID&metadataHeaders=Date`);
    const date = Number(msg.internalDate) || Date.parse(header(msg, 'Date')) || null;
    const to = header(msg, 'To');
    const cc = header(msg, 'Cc');
    const replyTo = header(msg, 'Reply-To');
    const messageId = header(msg, 'Message-ID');
    out.push({
      id,
      accountId: account.id,
      subject: header(msg, 'Subject') || '(no subject)',
      from: header(msg, 'From'),
      ...(to ? { to } : {}),
      ...(cc ? { cc } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(messageId ? { messageId } : {}),
      date,
      unread: (msg.labelIds ?? []).includes('UNREAD'),
      snippet: String(msg.snippet ?? '').slice(0, 300),
      source: 'gmail',
      account: account.email,
    });
  }
  return out;
}

export async function gmailGetMessage(userId: string, id: string, accountSelector?: string) {
  const accounts = accountSelector === undefined
    ? availableAccounts(userId, 'gmail')
    : [resolveAccount(userId, accountSelector, 'gmail')].filter((a): a is GoogleAccountRow => !!a);
  if (!accounts.length) throw new Error('Google is not connected. Use “Sign in with Google” in Settings → Connections.');
  let lastErr: unknown;
  for (const account of accounts) {
    try {
      const msg = await googleForAccount(userId, account, `${GMAIL}/messages/${encodeURIComponent(id)}?format=full`);
      const date = Number(msg.internalDate) || Date.parse(header(msg, 'Date')) || null;
      const to = header(msg, 'To');
      const cc = header(msg, 'Cc');
      const replyTo = header(msg, 'Reply-To');
      const messageId = header(msg, 'Message-ID');
      const extracted = extractGmailPayload(msg.payload);
      const bodyText = (extracted.plain.join('\n\n').trim() || stripHtmlToText(extracted.html.join('\n\n')) || String(msg.snippet ?? '')).slice(0, 20_000);
      return {
        id: String(msg.id ?? id),
        threadId: msg.threadId ? String(msg.threadId) : undefined,
        accountId: account.id,
        account: account.email,
        source: 'gmail' as const,
        subject: header(msg, 'Subject') || '(no subject)',
        from: header(msg, 'From'),
        ...(to ? { to } : {}),
        ...(cc ? { cc } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(messageId ? { messageId } : {}),
        date,
        unread: (msg.labelIds ?? []).includes('UNREAD'),
        snippet: String(msg.snippet ?? '').slice(0, 300),
        body: bodyText,
        ...(extracted.attachments.length ? { attachments: extracted.attachments } : {}),
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Email message not found.');
}

async function gmailList(userId: string, query: string, limit: number, accountSelector?: string) {
  const accounts = accountSelector === undefined
    ? availableAccounts(userId, 'gmail')
    : [resolveAccount(userId, accountSelector, 'gmail')].filter((a): a is GoogleAccountRow => !!a);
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
  const account = resolveAccount(userId, accountSelector, 'gmail');
  if (!account) throw new Error('Google is not connected. Use “Sign in with Google” in Settings → Connections.');
  const raw = buildRawEmail({ from: account.email, to, subject, body, attachments });
  const draft = await googleForAccount(userId, account, `${GMAIL}/drafts`, { method: 'POST', body: JSON.stringify({ message: { raw } }) });
  return String(draft.id);
}

export async function gmailSendDraft(userId: string, gmailDraftId: string, accountSelector?: string): Promise<string> {
  const account = resolveAccount(userId, accountSelector, 'gmail');
  if (!account) throw new Error('Google is not connected. Use “Sign in with Google” in Settings → Connections.');
  const sent = await googleForAccount(userId, account, `${GMAIL}/drafts/send`, { method: 'POST', body: JSON.stringify({ id: gmailDraftId }) });
  return String(sent.id ?? '');
}

export async function gmailSend(userId: string, to: string, subject: string, body: string, accountSelector?: string, attachments?: EmailAttachment[]): Promise<string> {
  const account = resolveAccount(userId, accountSelector, 'gmail');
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
    return { id: `google:${account.id}:${e.id}`, account: account.email, title: String(e.summary ?? '(no title)'), start, end, location: e.location ? String(e.location) : undefined, allDay };
  }).filter((e: CalendarEvent) => Number.isFinite(e.start));
}

export async function googleAgenda(userId: string, from: number, to: number, accountSelector?: string): Promise<CalendarEvent[]> {
  const accounts = accountSelector === undefined
    ? availableAccounts(userId, 'calendar')
    : [resolveAccount(userId, accountSelector, 'calendar')].filter((a): a is GoogleAccountRow => !!a);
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
  const account = resolveAccount(userId, input.account, 'calendar');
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
  return { id: `google:${account.id}:${created.id}`, title: input.title, start: input.start, end: input.end, location: input.location ?? '', link: created.htmlLink ?? null, account: account.email, note: `Added to your Google Calendar (${account.email}).` };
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
  const payload = JSON.stringify({ type: 'myassistant:google-oauth', ok, email: email ?? null }).replace(/</g, '\\u003c');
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
  const body = await c.req.json().catch(() => ({})) as { clientId?: unknown; clientSecret?: unknown; clientJson?: unknown; label?: unknown };
  try {
    if (body.clientJson !== undefined) {
      const { clientId, clientSecret } = extractGoogleClientJson(body.clientJson);
      return c.json(saveGoogleClient(c.get('user').id, clientId, clientSecret, body.label));
    }
    return c.json(saveGoogleClient(c.get('user').id, body.clientId, body.clientSecret, body.label));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});
googleApi.put('/clients/:id/default', (c) => {
  try { return c.json(setDefaultGoogleClient(c.get('user').id, c.req.param('id'))); }
  catch (e) { return c.json({ error: (e as Error).message }, 404); }
});
googleApi.delete('/clients/:id', async (c) => {
  try { return c.json(await removeGoogleClient(c.get('user').id, c.req.param('id'))); }
  catch (e) { return c.json({ error: (e as Error).message }, 400); }
});
googleApi.delete('/client', async (c) => {
  try { return c.json(await removeGoogleClient(c.get('user').id)); }
  catch (e) { return c.json({ error: (e as Error).message }, 400); }
});
googleApi.post('/oauth/start', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { loginHint?: unknown; accountId?: unknown; clientId?: unknown };
  const loginHint = typeof body.loginHint === 'string' ? body.loginHint : undefined;
  const accountId = typeof body.accountId === 'string' ? body.accountId : undefined;
  const clientId = typeof body.clientId === 'string' ? body.clientId : undefined;
  try { return c.json({ url: startGoogleOAuth(c.get('user').id, { loginHint, accountId, clientId }).url }); }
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
