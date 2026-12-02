import path from 'node:path';
import fs from 'node:fs';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { newId } from '../lib/ids.js';
import { encryptConnector, decryptConnector } from '../connector-crypto.js';
import { CodexClient, codex } from './codex.js';
import { AntigravityProvider, agyAccountHome, cancelAgyOAuthLogin, completeAgyOAuthLogin, listAgyModels, startAgyOAuthLogin } from './antigravity.js';
import { accountDefaultChatgptModel, chatgptModelOptions, setChatgptModelCache } from './codex-models.js';
import { noteModelRequest, noteRequest, recordUsageLimit, watchCodexRateLimits } from './usage.js';
import { testAnthropicKey, listAnthropicModels, AnthropicProvider } from './anthropic.js';
import {
  testGeminiKey,
  listGeminiModels,
  GEMINI_OAUTH_MODELS,
  startGeminiOAuthLogin,
  completeGeminiOAuthLogin,
  refreshGeminiOAuthCredentials,
  GeminiRoutingProvider,
  geminiEntitlement,
  hasGeminiApiKey,
  hasGeminiOAuth,
  mergeGeminiCredentials,
  type GeminiOAuthCredentials,
  type GeminiStoredCredentials,
} from './gemini.js';
import { testCustomKey, validateCustomBaseUrl, listCustomModels, CustomOpenAIProvider, isOpenRouterBaseUrl, fetchOpenRouterHasPaidCredits, preferredOpenRouterFreeModel } from './custom-openai.js';
import { applyModelEntitlements, entitlementDenialHint, fetchPaidAccess, isEntitlementDenial, parseLearnedDenials, preferredAvailableModel, providerFamily, HINT_NOT_ON_PLAN, type LearnedDenial } from './entitlements.js';
import type { LlmProviderId } from './llm-connect.js';
import { ProviderError, type ModelProvider } from './types.js';

export const ACCOUNT_PROVIDERS = [
  { id: 'chatgpt', name: 'ChatGPT', kind: 'chatgpt' },
  { id: 'antigravity', name: 'Antigravity', kind: 'antigravity', hint: 'Uses the official Antigravity CLI (agy) signed in with your Google AI Pro/Ultra subscription. No API key needed.' },
  { id: 'gemini', name: 'Gemini', kind: 'gemini' },
  { id: 'claude', name: 'Claude', kind: 'claude' },
  { id: 'mistral', name: 'Mistral', kind: 'custom', baseUrl: 'https://api.mistral.ai/v1' },
  { id: 'kimi', name: 'Kimi', kind: 'custom', baseUrl: 'https://api.moonshot.ai/v1' },
  { id: 'deepseek', name: 'DeepSeek', kind: 'custom', baseUrl: 'https://api.deepseek.com' },
  { id: 'groq', name: 'Groq', kind: 'custom', baseUrl: 'https://api.groq.com/openai/v1' },
  { id: 'openrouter', name: 'OpenRouter', kind: 'custom', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemma-4-31b-it:free', hint: 'Paste an OpenRouter key. Leave the model blank to use a current :free chat model. Paid models stay listed but are unselectable if this key has no credits.' },
  { id: 'nvidia', name: 'NVIDIA', kind: 'custom', baseUrl: 'https://integrate.api.nvidia.com/v1', docsUrl: 'https://build.nvidia.com/settings/api-keys', hint: 'Paste a key from build.nvidia.com (it starts with nvapi-). The NVIDIA API URL is filled in for you. Leave the model blank to use a current chat model such as openai/gpt-oss-20b.' },
  { id: 'zai', name: 'Z.ai', kind: 'custom', baseUrl: 'https://api.z.ai/api/paas/v4', docsUrl: 'https://z.ai/manage-apikey/apikey-list', model: 'glm-4.7-flash', hint: 'Paste a Standard API key from z.ai. The general API URL is filled in for you. Leave the model blank to use GLM-4.7-Flash, which is free. Use the Coding Plan URL (https://api.z.ai/api/coding/paas/v4) only if you have that paid subscription.' },
  { id: 'cohere', name: 'Cohere', kind: 'custom', baseUrl: 'https://api.cohere.ai/compatibility/v1', docsUrl: 'https://dashboard.cohere.com/api-keys', model: 'command-a-plus-05-2026', hint: 'Paste a trial API key from dashboard.cohere.com. The Cohere OpenAI-compatible URL is filled in for you. Leave the model blank to use Command A+ (command-a-plus-05-2026), which supports tools. Trial keys allow 1,000 calls a month and 20 chat requests per minute, and are for evaluation only, not commercial use.' },
  { id: 'custom', name: 'Custom API', kind: 'custom', hint: 'Any OpenAI-compatible endpoint. For NVIDIA, Z.ai or Cohere, use those presets instead, or enter the provider’s https base URL here.' },
] as const;

db.exec(`CREATE TABLE IF NOT EXISTS ai_accounts (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 provider TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, encrypted_config TEXT,
 model TEXT NOT NULL DEFAULT '', models_json TEXT NOT NULL DEFAULT '[]',
 state TEXT NOT NULL DEFAULT 'disconnected', last_tested_at INTEGER, last_error TEXT,
 legacy INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_accounts_owner ON ai_accounts(user_id);
CREATE TABLE IF NOT EXISTS ai_account_defaults (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, account_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ai_account_migrations (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE);
`);
if (!(db.prepare('PRAGMA table_info(ai_accounts)').all() as {name:string}[]).some(c=>c.name==='identity')) db.exec('ALTER TABLE ai_accounts ADD COLUMN identity TEXT');
const columns = db.prepare('PRAGMA table_info(bots)').all() as {name:string}[];
if (!(db.prepare('PRAGMA table_info(ai_accounts)').all() as {name:string}[]).some(c=>c.name==='unavailable_models')) db.exec("ALTER TABLE ai_accounts ADD COLUMN unavailable_models TEXT NOT NULL DEFAULT '[]'");
if (!columns.some(c => c.name === 'llm_account_id')) db.exec("ALTER TABLE bots ADD COLUMN llm_account_id TEXT NOT NULL DEFAULT ''");

export interface AccountRow { unavailable_models?: string; id: string; user_id: string; provider: string; kind: LlmProviderId; label: string; encrypted_config: string | null; model: string; models_json: string; state: string; last_tested_at: number | null; last_error: string | null; identity?:string|null; legacy: number }
type Credentials = GeminiStoredCredentials & { baseUrl?: string };
function isGeminiOAuth(c: unknown): c is GeminiOAuthCredentials {
  return hasGeminiOAuth(c);
}
function readGeminiSecret(row: AccountRow): GeminiStoredCredentials | null {
  if (!row.encrypted_config) return null;
  try { return decryptConnector<GeminiStoredCredentials>(row.encrypted_config); } catch { return null; }
}
function accountAuthMode(row: AccountRow): 'oauth' | 'api_key' | 'both' {
  if (row.kind === 'chatgpt' || row.kind === 'antigravity') return 'oauth';
  if (row.kind === 'gemini') {
    if (!row.encrypted_config) return 'oauth';
    const info = geminiEntitlement(readGeminiSecret(row));
    return info.authMode === 'none' ? 'api_key' : info.authMode;
  }
  return 'api_key';
}
function accountGeminiInfo(row: AccountRow) {
  return row.kind === 'gemini' ? geminiEntitlement(readGeminiSecret(row)) : null;
}
export function accountRow(userId: string, id: string): AccountRow {
  const row = db.prepare('SELECT * FROM ai_accounts WHERE user_id=? AND id=?').get(userId, id) as AccountRow | undefined;
  if (!row) throw new Error('Account not found. Select an available account in Settings → AI models.');
  return row;
}
const unavailableModels = (row: Pick<AccountRow,'unavailable_models'>): LearnedDenial[] => parseLearnedDenials(row.unavailable_models);
/** Models this connection lists, minus ones the provider refused for this account (e.g. retired for new users). */
export type AccountModelOption = { id: string; displayName: string; isDefault?: boolean; available?: boolean; hint?: string; active?: boolean; pricing?: { prompt?: number; completion?: number } };
export const accountModels = (row: AccountRow): AccountModelOption[] => {
  const denied = unavailableModels(row);
  let listed: AccountModelOption[] = [];
  try { listed = JSON.parse(row.models_json || '[]'); } catch { listed = []; }
  if (!Array.isArray(listed)) listed = [];
  const out: AccountModelOption[] = [];
  const seen = new Set<string>();
  for (const m of listed) {
    const id = String((m as AccountModelOption)?.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, displayName: String((m as AccountModelOption).displayName || id), isDefault: (m as AccountModelOption).isDefault, available: (m as AccountModelOption).available, hint: (m as AccountModelOption).hint });
  }
  for (const denial of denied) {
    if (seen.has(denial.id)) continue;
    out.push({ id: denial.id, displayName: denial.id, available: false, hint: denial.hint || HINT_NOT_ON_PLAN });
  }
  const connected = row.state !== 'disconnected' && row.state !== 'saved';
  return applyModelEntitlements(out, {
    family: providerFamily({ provider: row.provider, kind: row.kind }),
    connected,
    learnedDenied: denied,
  });
};
/** Hide a model from this connection's picker after the provider says it isn't available to the account. */
export function markModelUnavailable(accountId: string, model: string, hint?: string) {
  if (!model) return;
  const row = db.prepare('SELECT unavailable_models FROM ai_accounts WHERE id=?').get(accountId) as Pick<AccountRow,'unavailable_models'> | undefined;
  if (!row) return;
  const list = unavailableModels(row);
  const existing = list.find((item) => item.id === model);
  if (existing) {
    if (hint && existing.hint !== hint) {
      existing.hint = hint;
      db.prepare('UPDATE ai_accounts SET unavailable_models=? WHERE id=?').run(JSON.stringify(list.slice(-50)), accountId);
    }
    return;
  }
  list.push(hint ? { id: model, hint } : { id: model });
  db.prepare('UPDATE ai_accounts SET unavailable_models=? WHERE id=?').run(JSON.stringify(list.slice(-50)), accountId);
}
export function canRefreshAccount(row: AccountRow): boolean {
  if (row.kind === 'chatgpt' || row.kind === 'antigravity') return true;
  if (!row.encrypted_config) return false;
  try {
    const secret = decryptConnector<Credentials>(row.encrypted_config);
    if (row.kind === 'gemini') return isGeminiOAuth(secret) || hasGeminiApiKey(secret);
    if (row.kind === 'claude') return typeof secret.apiKey === 'string' && !!secret.apiKey;
    return typeof secret.apiKey === 'string' && !!secret.apiKey && typeof secret.baseUrl === 'string' && !!secret.baseUrl;
  } catch {
    return false;
  }
}

export const publicAccount = (row: AccountRow) => {
  const gemini = accountGeminiInfo(row);
  const connected = row.state === 'connected' || row.state === 'verified';
  const canRefresh = canRefreshAccount(row);
  const entitlement = gemini?.entitlement
    ?? (row.kind === 'antigravity' ? (connected ? 'Antigravity CLI (agy) · Google AI subscription' : 'Not connected') : null);
  return {
    id:row.id, provider:row.provider, kind:row.kind, authMode:accountAuthMode(row),
    activeAuth: gemini?.activeAuth ?? (row.kind === 'antigravity' && connected ? 'oauth' : null),
    hasApiKey: gemini ? gemini.hasApiKey : (row.kind !== 'chatgpt' && row.kind !== 'antigravity' && !!row.encrypted_config),
    hasGoogleSignIn: gemini ? gemini.hasGoogleSignIn : (row.kind === 'chatgpt' || row.kind === 'antigravity'),
    canRefresh,
    entitlement,
    label:row.label, identity:row.identity || null, model:row.model, models:accountModels(row),
    state:row.state, lastTestedAt:row.last_tested_at, error:row.last_error,
    connected,
  };
};

const MODELS_SYNC_MS = 3 * 60 * 60 * 1000;
const lastModelSync = new Map<string, number>();
const accountRefreshes = new Map<string, Promise<ReturnType<typeof publicAccount>>>();

/** Refresh the model list from the provider’s /models (or equivalent) without sending a test chat. Failures never disconnect the account. */
export async function syncAccountModelLists(userId: string) {
  const rows = db.prepare('SELECT * FROM ai_accounts WHERE user_id=?').all(userId) as AccountRow[];
  await Promise.all(rows.map((row) => syncAccountModelList(row).catch(() => undefined)));
}

async function syncAccountModelList(row: AccountRow, opts?: { force?: boolean }) {
  const prev = lastModelSync.get(row.id) || 0;
  if (!opts?.force && (accountRefreshes.has(row.id) || Date.now() - prev < MODELS_SYNC_MS)) return;
  lastModelSync.set(row.id, Date.now());
  if (row.kind === 'chatgpt') return; // Codex already supplies the plan list on refresh
  const family = providerFamily({ provider: row.provider, kind: row.kind });
  const connected = row.state === 'connected' || row.state === 'verified';
  if (row.kind === 'antigravity') {
    if (!connected) return;
    try {
      const agyListed = await listAgyModels(AbortSignal.timeout(15_000), undefined, row.id);
      if (!agyListed.length) return;
      const next = applyModelEntitlements(
        agyListed.map((m, i) => ({ id: m.id, displayName: m.displayName, isDefault: i === 0 })),
        { family: 'antigravity', connected: true, hasPaidAccess: true, learnedDenied: unavailableModels(row), refreshAvailability: true },
      );
      persistEntitledModels(row, next);
    } catch { /* keep cached list */ }
    return;
  }
  if (!row.encrypted_config || !connected) {
    if (opts?.force) throw new Error('Connect this account before refreshing models.');
    return;
  }
  let baseUrl: string | undefined;
  let listed: AccountModelOption[] = [];
  let hasPaidAccess: boolean | null = null;
  try {
    const secret = decryptConnector<Credentials>(row.encrypted_config);
    if (row.kind === 'gemini') {
      if (secret.apiKey) {
        listed = await listGeminiModels(secret.apiKey, AbortSignal.timeout(8_000));
        hasPaidAccess = false;
      } else if (isGeminiOAuth(secret)) {
        listed = GEMINI_OAUTH_MODELS.map((m) => ({ id: m.id, displayName: m.displayName }));
        hasPaidAccess = false;
      }
    } else if (row.kind === 'claude') {
      if (!('apiKey' in secret) || !secret.apiKey) return;
      listed = await listAnthropicModels(secret.apiKey, AbortSignal.timeout(8_000));
    } else {
      if (!('apiKey' in secret) || !secret.apiKey || !secret.baseUrl) return;
      baseUrl = secret.baseUrl;
      listed = await listCustomModels(secret.baseUrl, secret.apiKey, AbortSignal.timeout(8_000));
      if (isOpenRouterBaseUrl(secret.baseUrl)) hasPaidAccess = await fetchOpenRouterHasPaidCredits(secret.apiKey, AbortSignal.timeout(8_000));
      else hasPaidAccess = await fetchPaidAccess(providerFamily({ provider: row.provider, kind: row.kind, baseUrl: secret.baseUrl }), secret.apiKey, secret.baseUrl, AbortSignal.timeout(8_000));
    }
  } catch {
    if (opts?.force) throw new Error('Could not refresh the provider’s model list. Check the connection and try again.');
    return;
  }
  if (!listed.length) {
    if (opts?.force) throw new Error('The provider did not return a model list. Try refreshing again.');
    // Still apply local rules (non-chat, learned, known free/paid) to whatever is already stored.
    persistEntitledModels(row, applyModelEntitlements(accountModels(row), { family, connected: true, hasPaidAccess, learnedDenied: unavailableModels(row), refreshAvailability: true }));
    return;
  }
  const previous = accountModels(row);
  const byId = new Map(previous.map((m) => [m.id, m]));
  const listedIds = new Set(listed.map((m) => m.id));
  for (const m of listed) {
    const prior = byId.get(m.id);
    byId.set(m.id, { id: m.id, displayName: m.displayName || prior?.displayName || m.id, isDefault: prior?.isDefault, available: m.available, hint: m.hint, active: (m as AccountModelOption & { active?: boolean }).active, pricing: (m as AccountModelOption & { pricing?: { prompt?: number; completion?: number } }).pricing });
  }
  for (const prior of previous) {
    if (listedIds.has(prior.id)) continue;
    byId.set(prior.id, { ...prior, available: false, hint: prior.hint || HINT_NOT_ON_PLAN });
  }
  const accessibleIds = family === 'groq' ? new Set([...listedIds].filter((id) => {
    const m = byId.get(id) as (AccountModelOption & { active?: boolean }) | undefined;
    return m?.active !== false;
  })) : (family === 'custom' ? null : listedIds);
  // OpenRouter/DeepSeek/Kimi/Z.ai/Gemini lists include models the key can see but not necessarily use; don't treat the catalog as the accessible set.
  const next = applyModelEntitlements([...byId.values()], {
    family: providerFamily({ provider: row.provider, kind: row.kind, baseUrl }),
    connected: true,
    hasPaidAccess,
    accessibleIds: family === 'groq' ? accessibleIds : listedIds,
    learnedDenied: unavailableModels(row),
    refreshAvailability: true,
  });
  const current = accountRow(row.user_id, row.id);
  if (current.encrypted_config !== row.encrypted_config || current.state !== row.state) {
    if (opts?.force) throw new Error('The account changed during refresh. Try again.');
    return;
  }
  persistEntitledModels(current, next);
}

function persistEntitledModels(row: AccountRow, next: AccountModelOption[]) {
  const family = providerFamily({ provider: row.provider, kind: row.kind });
  const preferred = next.find((m) => m.id === row.model && m.available !== false)?.id
    || (family === 'openrouter' ? preferredOpenRouterFreeModel(next) : undefined)
    || preferredAvailableModel(next, family)
    || next.find((m) => m.available !== false)?.id
    || row.model;
  db.prepare('UPDATE ai_accounts SET models_json=?,model=?,updated_at=? WHERE id=?').run(JSON.stringify(next.map(({ id, displayName, isDefault, available, hint }) => ({ id, displayName, isDefault, available, hint }))), preferred, now(), row.id);
  if (preferred && preferred !== row.model) {
    const blocked = new Set(next.filter((m) => m.available === false).map((m) => m.id));
    for (const bot of db.prepare('SELECT id, llm_model FROM bots WHERE llm_account_id=?').all(row.id) as { id: string; llm_model: string }[]) {
      if (!bot.llm_model || blocked.has(bot.llm_model)) {
        db.prepare('UPDATE bots SET llm_model=?,updated_at=? WHERE id=?').run(preferred, now(), bot.id);
      }
    }
  }
}


/** One-time transactional migration. Existing ciphertext moves to independent account records. */
export function migrateAccounts(userId: string) {
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM ai_account_migrations WHERE user_id=?').get(userId)) return;
    let chosen = '';
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId) as any;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_connectors'").get()) {
      for (const old of db.prepare('SELECT * FROM llm_connectors WHERE user_id=?').all(userId) as any[]) {
        const id = newId('acct');
        db.prepare("INSERT INTO ai_accounts(id,user_id,provider,kind,label,encrypted_config,model,models_json,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
          .run(id,userId,old.provider,old.provider,`${old.provider} · original`,old.encrypted_config,old.model,old.models_json,'saved',now(),now());
        if (user?.default_llm_provider === old.provider) chosen = id;
        db.prepare("UPDATE bots SET llm_account_id=? WHERE user_id=? AND llm_provider=? AND llm_account_id='' ").run(id,userId,old.provider);
      }
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='llm_connectors'").get()) db.prepare('DELETE FROM llm_connectors WHERE user_id=?').run(userId);
    // The pre-existing app had one owner and one Codex session. Never give it to a second user.
    const owner = db.prepare('SELECT id FROM users ORDER BY rowid LIMIT 1').get() as any;
    if (owner?.id === userId) {
      const id = newId('acct');
      db.prepare("INSERT INTO ai_accounts(id,user_id,provider,kind,label,legacy,state,created_at,updated_at) VALUES (?,?, 'chatgpt','chatgpt','ChatGPT · original',1,'saved',?,?)").run(id,userId,now(),now());
      db.prepare("UPDATE bots SET llm_account_id=? WHERE user_id=? AND llm_provider='chatgpt' AND llm_account_id='' ").run(id,userId);
      db.prepare('UPDATE ai_accounts SET model=? WHERE id=?').run(env.codexModel || '',id);
      if (!chosen) chosen = id;
    }
    if (chosen) db.prepare('INSERT OR IGNORE INTO ai_account_defaults VALUES (?,?)').run(userId,chosen);
    db.prepare('INSERT INTO ai_account_migrations VALUES (?)').run(userId);
  })();
}
export function listAccounts(userId: string, opts?: { migrate?: boolean }) {
  if (opts?.migrate !== false) migrateAccounts(userId);
  return (db.prepare('SELECT * FROM ai_accounts WHERE user_id=? ORDER BY created_at,id').all(userId) as AccountRow[]).map(publicAccount);
}
export function defaultAccountId(userId:string): string {
  return (db.prepare('SELECT account_id FROM ai_account_defaults WHERE user_id=?').get(userId) as any)?.account_id || '';
}
export function selectDefaultAccount(userId:string,id:string) {
  accountRow(userId,id);
  db.prepare('INSERT OR REPLACE INTO ai_account_defaults VALUES (?,?)').run(userId,id);
}
const clients = new Map<string,CodexClient>();
interface PendingLogin {
  loginId: string;
  provider?: 'chatgpt' | 'gemini' | 'antigravity';
  authMode?: 'device_code' | 'google_code';
  verificationUrl: string;
  userCode: string;
  codeVerifier?: string;
  startedAt: number;
  state: string;
  error?: string;
}
const pending = new Map<string,PendingLogin>();
function publicPendingLogin(login: PendingLogin | undefined | null) {
  if (!login) return null;
  const { codeVerifier: _omit, ...rest } = login;
  return rest;
}
export const codexUsageKey = (row: Pick<AccountRow,'id'|'legacy'>) => row.legacy ? 'codex:legacy' : `codex:${row.id}`;
/** Count requests per account so free tiers without a usage API can show an estimate. */
/** Remember auth failures on the account so the picker can show "Reconnect" instead of a usage ring. */
export function markAccountAuthError(accountId: string, message: string) {
  db.prepare("UPDATE ai_accounts SET state='error', last_error=?, updated_at=? WHERE id=? AND state<>'disconnected'").run(message.slice(0, 800), now(), accountId);
}
function markAccountOk(accountId: string) {
  db.prepare("UPDATE ai_accounts SET state='connected', last_error=NULL, updated_at=? WHERE id=? AND state='error'").run(now(), accountId);
}
function counted(provider: ModelProvider, accountId: string, model = ''): ModelProvider {
  const stream = provider.stream.bind(provider);
  (provider as { stream: ModelProvider['stream'] }).stream = async function* (req) {
    noteRequest(accountId);
    noteModelRequest(accountId, model);
    try {
      for await (const event of stream(req)) yield event;
      markAccountOk(accountId);
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'login_required') markAccountAuthError(accountId, error.message);
      if (error instanceof ProviderError && error.code === 'usage_limit') {
        recordUsageLimit(accountId, { note: error.message, resetsAt: error.resetsAt });
      }
      if (isEntitlementDenial(error)) {
        markModelUnavailable(accountId, model, entitlementDenialHint(error));
        const latest = db.prepare('SELECT * FROM ai_accounts WHERE id=?').get(accountId) as AccountRow | undefined;
        if (latest) void syncAccountModelList(latest, { force: true }).catch(() => undefined);
      }
      throw error;
    }
  };
  return provider;
}
export function accountClient(row:AccountRow) {
  if (row.kind !== 'chatgpt') throw new Error('This account uses an API key or Google sign-in.');
  if (row.legacy) { watchCodexRateLimits(codexUsageKey(row), codex); return codex; }
  let client = clients.get(row.id);
  if (!client) { client = new CodexClient(path.join(env.codexHome,'accounts',row.id)); clients.set(row.id,client); }
  watchCodexRateLimits(codexUsageKey(row), client);
  return client;
}
function keyProvider(row:AccountRow): ModelProvider {
  if (row.kind === 'antigravity') {
    if (row.state === 'disconnected') throw new ProviderError('login_required', `Reconnect ${row.label} in Settings → AI models.`);
    return counted(new AntigravityProvider(row.model || null, undefined, row.id), row.id, row.model || '');
  }
  if (!row.encrypted_config) throw new Error('Connect this account first.');
  const secret = decryptConnector<Credentials>(row.encrypted_config);
  if (!row.model) throw new Error('Choose a model for this account first.');
  if (row.kind === 'gemini') {
    return counted(new GeminiRoutingProvider(secret, row.model, (nextCreds, email) => {
      db.prepare('UPDATE ai_accounts SET encrypted_config=?, identity=COALESCE(?, identity), updated_at=? WHERE id=?')
        .run(encryptConnector(mergeGeminiCredentials(secret, nextCreds)), email, now(), row.id);
    }), row.id, row.model);
  }
  if (!secret.apiKey) throw new Error('Connect this account first.');
  if (row.kind === 'claude') return counted(new AnthropicProvider(secret.apiKey, row.model), row.id, row.model);
  if (!secret.baseUrl) throw new Error('Connect this account first.');
  const custom = new CustomOpenAIProvider(secret.baseUrl, secret.apiKey, row.model, row.label);
  custom.accountId = row.id;
  return counted(custom, row.id, row.model);
}
export function accountKeyProvider(row:AccountRow,model?:string) { return keyProvider({...row,model:model || row.model}); }
export async function createAccount(userId:string, body:any) {
  const provider = ACCOUNT_PROVIDERS.find(p=>p.id === body.provider);
  if (!provider) throw new Error('Unknown provider.');
  const id = newId('acct');
  const label = String(body.label || provider.name).trim().slice(0,80);
  if (!label) throw new Error('Give this account a name.');
  let encrypted: string | null = null, model = '', models:any[] = [], identity: string | null = null, warning: string | undefined;
  const key = String(body.apiKey || '').trim();
  const useGoogleSignIn = provider.kind === 'gemini' && (!key || body.authMode === 'oauth');
  if (provider.kind === 'antigravity') {
    model = String(body.model || '');
  } else if (provider.kind !== 'chatgpt' && !useGoogleSignIn) {
    if (key.length < 8 || key.length > 4096 || /\s/.test(key)) throw new Error('Paste a complete API key without spaces.');
    const signal = AbortSignal.timeout(25_000);
    const presetUrl = 'baseUrl' in provider ? provider.baseUrl : undefined;
    const baseUrl = provider.kind === 'custom' ? await validateCustomBaseUrl(presetUrl || body.baseUrl) : undefined;
    const tested = provider.kind === 'claude' ? await testAnthropicKey(key,signal) : provider.kind === 'gemini' ? await testGeminiKey(key,signal) : await testCustomKey(baseUrl!,key,body.model || undefined,signal);
    models = tested.models;
    const requested = String(body.model || '').trim();
    if (requested && models.some((m: any) => m.id === requested && m.available !== false)) model = requested;
    else if (requested && models.some((m: any) => m.id === requested && m.available === false)) {
      throw new Error("This model isn't available for this account — pick a free model (names ending in :free).");
    } else {
      const preset = 'model' in provider && provider.model ? String(provider.model) : '';
      model = (preset && models.some((m: any) => m.id === preset && m.available !== false))
        ? preset
        : String(tested.model || '');
    }
    if (!models.some((m: any) => m.id === model && m.available !== false)) throw new Error('Choose a model available to this account.');
    encrypted = encryptConnector({apiKey:key,baseUrl});
    if (body.identity) identity = String(body.identity).trim().slice(0, 120) || null;
    const testedWarning = (tested as { warning?: unknown }).warning;
    if (typeof testedWarning === 'string' && testedWarning) warning = testedWarning;
  } else if (useGoogleSignIn) {
    models = applyModelEntitlements(GEMINI_OAUTH_MODELS.map((m) => ({ id: m.id, displayName: m.displayName })), { family: 'gemini', hasPaidAccess: false, connected: true, refreshAvailability: true });
    model = String(body.model || 'gemini-2.5-flash');
  }
  db.prepare('INSERT INTO ai_accounts(id,user_id,provider,kind,label,identity,encrypted_config,model,models_json,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id,userId,provider.id,provider.kind,label,identity,encrypted,model,JSON.stringify(models),encrypted?'connected':'disconnected',now(),now());
  if (warning) db.prepare('UPDATE ai_accounts SET last_error=? WHERE id=?').run(warning, id);
  const account = publicAccount(accountRow(userId,id));
  return warning ? { ...account, warning } : account;
}
export async function refreshAccount(userId: string, id: string) {
  const row = accountRow(userId, id);
  const active = accountRefreshes.get(id);
  if (active) return active;
  const refresh = refreshAccountStatus(row).finally(() => accountRefreshes.delete(id));
  accountRefreshes.set(id, refresh);
  return refresh;
}

export async function refreshAccounts(userId: string, accountId?: string) {
  migrateAccounts(userId);
  const rows = accountId ? [accountRow(userId, accountId)] : (db.prepare(
    "SELECT * FROM ai_accounts WHERE user_id=? AND state IN ('connected', 'verified') ORDER BY created_at,id",
  ).all(userId) as AccountRow[]);
  const failed = await Promise.all(rows.map(async (row) => {
    try {
      const account = await refreshAccount(userId, row.id);
      return account.connected && !account.error ? null : row.label;
    } catch {
      return row.label;
    }
  }));
  return failed.filter((label): label is string => label !== null);
}

async function refreshAccountStatus(row: AccountRow) {
  const { user_id: userId, id } = row;
  lastModelSync.set(id, Date.now());
  if (row.kind === 'antigravity') {
    try {
      const agyListed = await listAgyModels(AbortSignal.timeout(20_000), undefined, id);
      const current = accountRow(userId, id);
      if (current.state === 'disconnected' && row.state !== 'disconnected') return publicAccount(current);
      const models = applyModelEntitlements(
        agyListed.map((m, i) => ({ id: m.id, displayName: m.displayName, isDefault: i === 0 })),
        { family: 'antigravity', connected: true, hasPaidAccess: true, learnedDenied: unavailableModels(current), refreshAvailability: true },
      );
      const chosenModel = models.some((m) => m.id === current.model && m.available !== false)
        ? current.model
        : (models.find((m) => m.available !== false)?.id || current.model || '');
      db.prepare("UPDATE ai_accounts SET models_json=?,model=?,state='connected',last_error=NULL,updated_at=? WHERE id=?")
        .run(JSON.stringify(models), chosenModel, now(), id);
      pending.delete(id);
    } catch (error) {
      const message = (error as Error)?.message || 'Antigravity CLI (`agy`) could not be reached. Sign in with Google and try Refresh status.';
      const authFail = error instanceof ProviderError && error.code === 'login_required';
      if (authFail) db.prepare("UPDATE ai_accounts SET state='error',last_error=?,updated_at=? WHERE id=?").run(message.slice(0, 800), now(), id);
      else db.prepare('UPDATE ai_accounts SET last_error=?,updated_at=? WHERE id=?').run(message.slice(0, 800), now(), id);
    }
    return publicAccount(accountRow(userId, id));
  }
  if (row.kind === 'gemini' && accountGeminiInfo(row)?.activeAuth !== 'api_key') {
    if (!row.encrypted_config) return publicAccount(row);
    try {
      const secret = decryptConnector<Credentials>(row.encrypted_config);
      if (!isGeminiOAuth(secret)) return publicAccount(row);
      const refreshed = await refreshGeminiOAuthCredentials(secret, AbortSignal.timeout(15_000));
      const merged = mergeGeminiCredentials(secret, refreshed.credentials);
      let modelsList = GEMINI_OAUTH_MODELS.map((m) => ({ id: m.id, displayName: m.displayName }));
      if (merged.apiKey) {
        modelsList = await listGeminiModels(merged.apiKey, AbortSignal.timeout(8_000));
        if (!modelsList.length) throw new Error('Gemini did not return a model list. Try refreshing again.');
      }
      const models = applyModelEntitlements(modelsList, { family: 'gemini', hasPaidAccess: false, connected: true, learnedDenied: unavailableModels(row), refreshAvailability: true });
      const chosenModel = models.some(m => m.id === row.model && m.available !== false) ? row.model : (preferredAvailableModel(models, 'gemini') || row.model || 'gemini-2.5-flash');
      db.prepare('UPDATE ai_accounts SET encrypted_config=?,models_json=?,model=?,state=?,identity=COALESCE(?,identity),last_error=NULL,updated_at=? WHERE id=?')
        .run(encryptConnector(merged), JSON.stringify(models), chosenModel, 'connected', refreshed.email, now(), id);
      pending.delete(id);
    } catch (error) {
      const message = (error as Error)?.message || 'Gemini Google sign-in could not be refreshed. Reconnect your Google account.';
      const authFail = /invalid_grant|expired|revoked|reconnect|sign-in/i.test(message);
      if (authFail) db.prepare("UPDATE ai_accounts SET state='error',last_error=?,updated_at=? WHERE id=?").run(message.slice(0,400), now(), id);
      else db.prepare('UPDATE ai_accounts SET last_error=?,updated_at=? WHERE id=?').run(message.slice(0,400), now(), id);
    }
    return publicAccount(accountRow(userId,id));
  }
  if (row.kind !== 'chatgpt') {
    await syncAccountModelList(row, { force: true });
    db.prepare('UPDATE ai_accounts SET last_error=NULL WHERE id=? AND last_error IS ?').run(id, row.last_error);
    return publicAccount(accountRow(userId, id));
  }
  try {
    const status = await accountClient(row).status();
    const models = chatgptModelOptions(status.models);
    const connected = status.account?.type === 'chatgpt';
    const current = accountRow(userId, id);
    if (current.state === 'disconnected' && row.state !== 'disconnected') return publicAccount(current);
    const state = connected ? 'connected' : 'disconnected';
    if (connected && !models.length) {
      db.prepare('UPDATE ai_accounts SET state=?,identity=?,last_error=?,updated_at=? WHERE id=?')
        .run(state, status.account.email ?? null, 'Codex did not return a model list. Try refreshing again.', now(), id);
    } else {
      const model = models.some((m) => m.id === current.model && m.available !== false)
        ? current.model : accountDefaultChatgptModel(models) ?? '';
      db.prepare('UPDATE ai_accounts SET models_json=?,model=?,state=?,identity=?,last_error=NULL,updated_at=? WHERE id=?')
        .run(JSON.stringify(models), model, state, status.account?.email ?? null, now(), id);
      if (row.legacy) setChatgptModelCache({ connected, models: status.models });
    }
    if (connected) pending.delete(id);
  } catch {
    db.prepare('UPDATE ai_accounts SET last_error=?,updated_at=? WHERE id=? AND state<>?').run('Codex could not be reached just now. The account is still connected — try Refresh status in a moment.', now(), id, 'disconnected');
  }
  return publicAccount(accountRow(userId,id));
}
export async function startAccountLogin(userId:string,id:string) {
  const row = accountRow(userId,id);
  const previous = pending.get(id);
  if (previous?.state === 'waiting') return publicPendingLogin(previous)!;
  if (row.kind === 'antigravity') {
    const oauth = await startAgyOAuthLogin(id);
    const login: PendingLogin = {
      loginId: oauth.loginId,
      provider: 'antigravity',
      authMode: 'google_code',
      verificationUrl: oauth.verificationUrl,
      userCode: '',
      startedAt: now(),
      state: 'waiting',
    };
    pending.set(id, login);
    const timer = setTimeout(() => {
      const current = pending.get(id);
      if (current && current.loginId === login.loginId && current.state === 'waiting') {
        current.state = 'expired';
        current.error = 'Sign-in expired. Start again to get a fresh Google sign-in link.';
        cancelAgyOAuthLogin(id);
      }
    }, 15 * 60_000);
    timer.unref();
    return publicPendingLogin(login)!;
  }
  if (row.kind === 'gemini') {
    const oauth = startGeminiOAuthLogin();
    const login: PendingLogin = {
      loginId: oauth.loginId,
      provider: 'gemini',
      authMode: 'google_code',
      verificationUrl: oauth.verificationUrl,
      userCode: '',
      codeVerifier: oauth.codeVerifier,
      startedAt: now(),
      state: 'waiting',
    };
    pending.set(id, login);
    const timer = setTimeout(() => {
      const current = pending.get(id);
      if (current && current.loginId === login.loginId && current.state === 'waiting') {
        current.state = 'expired';
        current.error = 'Sign-in expired. Start again to get a fresh Google sign-in link.';
      }
    }, 15 * 60_000);
    timer.unref();
    return publicPendingLogin(login)!;
  }
  const client = accountClient(row);
  const off = client.on((method,p)=>{
    if (method !== 'account/login/completed') return;
    const login = pending.get(id);
    if (login && login.loginId === p?.loginId) { login.state = p.success ? 'completed':'failed'; login.error = p.success ? undefined : 'Sign-in failed or expired. Please retry.'; }
  });
  try {
    const result = await client.login();
    if (!result.loginId || !result.verificationUrl || !result.userCode) throw new Error('The installed Codex version does not support device sign-in. Update Codex and retry.');
    const login: PendingLogin = {...result, provider: 'chatgpt', authMode: 'device_code', startedAt:now(), state:'waiting'};
    pending.set(id,login);
    const timer = setTimeout(()=>{off(); const current=pending.get(id); if(current && current.loginId===login.loginId && current.state==='waiting') {current.state='expired';current.error='Sign-in expired. Please retry.';void client.cancelLogin(login.loginId).catch(()=>{});}},15*60_000); timer.unref();
    return publicPendingLogin(login)!;
  } catch(error) { off(); throw error; }
}
export async function completeAccountLogin(userId: string, id: string, codeInput: string) {
  const row = accountRow(userId, id);
  if (row.kind === 'antigravity') {
    const login = pending.get(id);
    if (!login || login.state === 'expired') {
      throw new Error('Sign-in link expired or not started. Click “Sign in with Google” to start a fresh sign-in.');
    }
    const completed = await completeAgyOAuthLogin(id, codeInput);
    const models = applyModelEntitlements(
      completed.models.map((m, i) => ({ id: m.id, displayName: m.displayName, isDefault: i === 0 })),
      { family: 'antigravity', connected: true, hasPaidAccess: true, learnedDenied: unavailableModels(row), refreshAvailability: true },
    );
    const chosenModel = models.some((m) => m.id === row.model && m.available !== false)
      ? row.model
      : (models.find((m) => m.available !== false)?.id || completed.defaultModel || row.model);
    db.prepare("UPDATE ai_accounts SET models_json=?,model=?,state='connected',last_error=NULL,updated_at=? WHERE id=? AND user_id=?")
      .run(JSON.stringify(models), chosenModel, now(), id, userId);
    pending.delete(id);
    return publicAccount(accountRow(userId, id));
  }
  if (row.kind !== 'gemini') throw new Error('Code completion is only used for Google sign-in.');
  const login = pending.get(id);
  if (!login || login.state === 'expired' || !login.codeVerifier) {
    throw new Error('Sign-in link expired or not started. Click “Sign in with Google” to start a fresh sign-in.');
  }
  const existing = readGeminiSecret(row);
  const completed = await completeGeminiOAuthLogin(codeInput, login.codeVerifier, AbortSignal.timeout(25_000));
  if (completed.warning && !hasGeminiApiKey(existing)) throw new Error(completed.warning);
  const merged = mergeGeminiCredentials(existing, {
    ...completed.credentials,
    preferredAuth: completed.warning || hasGeminiApiKey(existing) ? 'api_key' : 'oauth',
  });
  let modelsList = (completed.models || GEMINI_OAUTH_MODELS).map((m) => ({ id: m.id, displayName: m.displayName }));
  if (merged.apiKey) {
    try { modelsList = await listGeminiModels(merged.apiKey, AbortSignal.timeout(8_000)); } catch { /* keep Code Assist list */ }
  }
  const models = applyModelEntitlements(modelsList, { family: 'gemini', hasPaidAccess: false, connected: true, learnedDenied: unavailableModels(row), refreshAvailability: true });
  const chosenModel = models.some(m => m.id === row.model && m.available !== false) ? row.model : (preferredAvailableModel(models, 'gemini') || completed.defaultModel || row.model);
  const warning = completed.warning ? completed.warning.slice(0, 400) : null;
  db.prepare('UPDATE ai_accounts SET encrypted_config=?,models_json=?,model=?,state=?,identity=?,last_error=?,updated_at=? WHERE id=? AND user_id=?')
    .run(encryptConnector(merged), JSON.stringify(models), chosenModel, 'connected', completed.email, warning, now(), id, userId);
  pending.delete(id);
  return publicAccount(accountRow(userId, id));
}
export function accountLoginState(userId:string,id:string) { accountRow(userId,id); return publicPendingLogin(pending.get(id)); }
export async function cancelAccountLogin(userId:string,id:string) {
  const row = accountRow(userId,id), login = pending.get(id);
  if (login && row.kind === 'chatgpt') await accountClient(row).cancelLogin(login.loginId);
  if (row.kind === 'antigravity') cancelAgyOAuthLogin(id);
  pending.delete(id);
}
export function updateAccount(userId:string,id:string,body:any) {
  const row = accountRow(userId,id);
  const label = body.label === undefined ? row.label : String(body.label).trim().slice(0,80);
  const model = body.model === undefined ? row.model : String(body.model);
  if (!label) throw new Error('Give this account a name.');
  if (model && !accountModels(row).some(m=>m.id === model && m.available !== false)) throw new Error('Choose a model available on this account.');
  db.prepare('UPDATE ai_accounts SET label=?,model=?,updated_at=? WHERE id=? AND user_id=?').run(label,model,now(),id,userId);
  return publicAccount(accountRow(userId,id));
}
export async function testAccount(userId:string,id:string) {
  let row = accountRow(userId,id);
  try {
    let provider:ModelProvider;
    if (row.kind === 'chatgpt') {
      await refreshAccount(userId,id); row=accountRow(userId,id);
      const {CodexProvider}=await import('./model.js');
      provider = new CodexProvider(row.model,accountClient(row));
    } else provider=keyProvider(row);
    let answered=false;
    for await (const event of provider.stream({input:[{role:'user',content:'Reply with OK.'}],tools:[],effort:'low',signal:AbortSignal.timeout(30_000)})) {
      if (event.type === 'response.completed') answered=(event.response?.output || []).some((m:any)=>m.type==='message' && m.content?.some((c:any)=>String(c.text || '').trim()));
    }
    if (!answered) throw new Error('The provider returned no response. Check the selected model and retry.');
    db.prepare("UPDATE ai_accounts SET state='verified',last_tested_at=?,last_error=NULL WHERE id=?").run(now(),id);
  } catch(error) {
    // Do not persist upstream bodies; they can echo credentials.
    // Only sign-in failures mean "Reconnect"; a timeout, retired model or quota hit leaves the connection usable.
    const authFail = error instanceof ProviderError && error.code === 'login_required';
    const message = error instanceof ProviderError ? error.message : 'Response test timed out or failed. The account is still connected — try again, or pick another model.';
    if (authFail) db.prepare("UPDATE ai_accounts SET state='error',last_error=?,updated_at=? WHERE id=?").run(message.slice(0,800),now(),id);
    else db.prepare('UPDATE ai_accounts SET last_error=?,updated_at=? WHERE id=?').run(message.slice(0,800),now(),id);
    throw error;
  }
  return publicAccount(accountRow(userId,id));
}
export async function disconnectAccount(userId:string,id:string) {
  const row = accountRow(userId,id);
  await cancelAccountLogin(userId,id);
  if (row.kind === 'chatgpt') { await accountClient(row).start(); await accountClient(row).request('account/logout'); accountClient(row).close(); clients.delete(id); }
  if (row.kind === 'antigravity') { fs.rmSync(agyAccountHome(id), { recursive: true, force: true }); }
  db.prepare("UPDATE ai_accounts SET encrypted_config=NULL,identity=NULL,state='disconnected',last_tested_at=NULL,last_error=NULL WHERE id=?").run(id);
  // Keep references so a pinned bot stops with an explicit error instead of silently changing accounts.
}
export async function reconnectKeyAccount(userId:string,id:string,body:any) {
  const row=accountRow(userId,id);
  if(row.kind==='chatgpt') throw new Error('Use ChatGPT sign-in.');
  if(row.kind==='antigravity') return refreshAccount(userId, id);
  const existing = row.kind === 'gemini' ? readGeminiSecret(row) : null;
  const replacement=await createAccount(userId,{...body,provider:row.provider,label:row.label});
  db.transaction(()=>{
    const next=accountRow(userId,replacement.id);
    let encrypted = next.encrypted_config;
    if (row.kind === 'gemini' && existing && hasGeminiOAuth(existing) && next.encrypted_config) {
      try {
        const incoming = decryptConnector<GeminiStoredCredentials>(next.encrypted_config);
        encrypted = encryptConnector(mergeGeminiCredentials(existing, { apiKey: incoming.apiKey, preferredAuth: 'api_key' }));
      } catch { /* keep the new key alone */ }
    }
    db.prepare('UPDATE ai_accounts SET encrypted_config=?,identity=?,model=?,models_json=?,state=?,last_error=NULL,last_tested_at=NULL WHERE id=?').run(encrypted,next.identity ?? row.identity,next.model,next.models_json,next.state,id);
    db.prepare('DELETE FROM ai_accounts WHERE id=?').run(next.id);
  })();
  return publicAccount(accountRow(userId,id));
}

export function closeAccountClients() { for(const client of clients.values())client.close();clients.clear(); }
/** Clear local credentials without relying on a reachable provider during a data wipe. */
export function clearAccountCredentials(userId:string) {
  const rows=db.prepare('SELECT * FROM ai_accounts WHERE user_id=?').all(userId) as AccountRow[];
  for(const row of rows){
    pending.delete(row.id);
    if(row.kind === 'antigravity'){cancelAgyOAuthLogin(row.id);fs.rmSync(agyAccountHome(row.id),{recursive:true,force:true});continue;}
    if(row.kind !== 'chatgpt')continue;
    const client=accountClient(row);client.close();clients.delete(row.id);
    if(row.legacy)fs.rmSync(path.join(client.home,'auth.json'),{force:true});
    else fs.rmSync(client.home,{recursive:true,force:true});
  }
}
