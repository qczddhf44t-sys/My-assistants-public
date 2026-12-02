// GET /api/llm/usage: usage remaining per connected AI account, cached ~60s per user.
import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import { codex } from './providers/codex.js';
import { accountClient, codexUsageKey, markAccountAuthError, migrateAccounts, type AccountRow } from './providers/accounts.js';
import { ProviderError } from './providers/types.js';
import {
  COHERE_TRIAL_MONTHLY, COHERE_TRIAL_MONTH_MINS, GEMINI_OAUTH_FREE_DAILY, clearUsageOverride, codexUsage, estimatedPeriodUsage,
  estimatedUsage, geminiQuotaUsage, headerUsageFor, nextPacificMidnight, nextPacificMonthStart,
  noCreditsUsage, onUsageChanged, pushedCodexUsage, reconnectUsage, requestsThisMonth, requestsToday,
  requestsTodayForModel, setPushedCodexUsage, unknownUsage, usageOverride, watchCodexRateLimits, type AccountUsage,
} from './providers/usage.js';
import { fetchAgyQuota } from './providers/antigravity.js';
import { geminiApiFreeLimits } from './providers/llm-models.js';
import { fetchPaidAccess, providerFamily } from './providers/entitlements.js';
import { decryptConnector } from './connector-crypto.js';
import { fetchOpenRouterHasPaidCredits } from './providers/custom-openai.js';
import { GeminiOAuthProvider, hasGeminiApiKey, hasGeminiOAuth, type GeminiOAuthCredentials } from './providers/gemini.js';

export interface UsageReport { accounts: Record<string, AccountUsage>; chatgpt: AccountUsage | null; at: number }

const TTL = 60_000;
const cache = new Map<string, { at: number; value: Promise<UsageReport> }>();
onUsageChanged(() => cache.clear());
watchCodexRateLimits('codex:legacy', codex);

const withTimeout = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

async function codexAccountUsage(key: string, client: { request(method: string, params?: unknown, timeout?: number): Promise<any>; start(): Promise<void> }, force = false): Promise<AccountUsage> {
  const fresh = pushedCodexUsage(key);
  if (!force && fresh && Date.now() - fresh.at < TTL && fresh.resetCredits !== undefined) return fresh;
  try {
    await withTimeout(client.start(), 8000);
    const usage = codexUsage(await client.request('account/rateLimits/read', {}, 8000));
    if (usage) {
      setPushedCodexUsage(key, usage);
      return usage;
    }
  } catch { /* fall through */ }
  return (!force ? fresh : null) ?? fresh ?? unknownUsage('ChatGPT did not report usage right now.');
}

async function geminiAccountUsage(row: AccountRow): Promise<AccountUsage> {
  const today = requestsToday(row.id);
  const hit = usageOverride(row.id);
  if (hit) return { ...hit, requestsToday: today };
  let secret: any = null;
  try { if (row.encrypted_config) secret = decryptConnector(row.encrypted_config); } catch { /* ignore */ }
  if (hasGeminiOAuth(secret)) {
    try {
      const provider = new GeminiOAuthProvider(secret as GeminiOAuthCredentials, row.model);
      let raw: unknown = null;
      try { raw = await withTimeout(provider.quota(AbortSignal.timeout(8000)), 9000); }
      catch (error) {
        if (error instanceof ProviderError && error.code === 'login_required' && !hasGeminiApiKey(secret)) {
          markAccountAuthError(row.id, error.message);
          return reconnectUsage(error.message);
        }
      }
      const real = geminiQuotaUsage(raw, provider.modelId);
      if (real) return { ...real, requestsToday: today };
      if (!hasGeminiApiKey(secret)) return estimatedUsage(today, GEMINI_OAUTH_FREE_DAILY, nextPacificMidnight());
    } catch { /* fall through to API-key estimate */ }
  }
  const limits = geminiApiFreeLimits(row.model || 'gemini-3.5-flash-lite');
  const modelToday = requestsTodayForModel(row.id, row.model) || today;
  if (!limits.included || limits.rpd <= 0) {
    return {
      remainingPercent: 0, estimated: false, source: 'local', at: Date.now(), requestsToday: today,
      windows: [{ label: 'API free tier', usedPercent: 100, resetsAt: null, windowMins: null }],
      note: 'This model is not included on this AI Studio API key. Google AI Pro does not include API usage. Pick a Flash or Flash-Lite model.',
    };
  }
  const usage = estimatedUsage(modelToday, limits.rpd, nextPacificMidnight());
  usage.note = `Estimated from ${modelToday} request${modelToday === 1 ? '' : 's'} this app sent today vs about ${limits.rpd.toLocaleString('en-US')}/day on the AI Studio API free tier for this kind of model. Limits vary and reset at midnight Pacific. Google AI Pro (the Gemini app plan) does not add quota to this key.`;
  return usage;
}

async function customAccountUsage(row: AccountRow): Promise<AccountUsage> {
  const today = requestsToday(row.id);
  const hit = usageOverride(row.id);
  if (hit) return { ...hit, requestsToday: today };
  const headers = headerUsageFor(row.id);
  if (headers) return { ...headers, requestsToday: today };
  let secret: { apiKey?: string; baseUrl?: string } = {};
  try { if (row.encrypted_config) secret = decryptConnector(row.encrypted_config); } catch { /* ignore */ }
  const family = providerFamily({ provider: row.provider, kind: row.kind, baseUrl: secret.baseUrl });
  if ((family === 'deepseek' || family === 'kimi') && secret.apiKey) {
    const paid = await fetchPaidAccess(family, secret.apiKey, secret.baseUrl, AbortSignal.timeout(8000)).catch(() => null);
    if (paid === false) return { ...noCreditsUsage('No credits'), requestsToday: today };
    return unknownUsage('This account has a credit balance. The provider does not report a remaining allowance as a percentage.');
  }
  if (family === 'openrouter' && secret.apiKey) {
    const hasCredits = await fetchOpenRouterHasPaidCredits(secret.apiKey, AbortSignal.timeout(8000)).catch(() => null);
    const daily = hasCredits ? 1000 : 50;
    const usage = estimatedUsage(today, daily, nextPacificMidnight());
    usage.note = hasCredits
      ? `Estimated from ${today} request${today === 1 ? '' : 's'} this app sent today vs about ${daily.toLocaleString('en-US')}/day for OpenRouter accounts with credits.`
      : `Estimated from ${today} request${today === 1 ? '' : 's'} this app sent today vs about ${daily}/day on OpenRouter’s free allowance. This account has no credits, so paid models stay unavailable.`;
    return usage;
  }
  if (family === 'cohere') {
    const month = requestsThisMonth(row.id);
    const usage = estimatedPeriodUsage(month, COHERE_TRIAL_MONTHLY, nextPacificMonthStart(), {
      label: 'Monthly (est.)', windowMins: COHERE_TRIAL_MONTH_MINS, unit: 'month',
    });
    usage.requestsToday = today;
    usage.note = `Estimated from ${month} request${month === 1 ? '' : 's'} this app sent this month vs 1,000/month on a Cohere trial key (also 20 chat requests per minute). Limits reset at the start of the next month. Trial keys are for evaluation only.`;
    return usage;
  }
  if (family === 'groq') {
    return { ...unknownUsage(`This app sent ${today} request${today === 1 ? '' : 's'} today. Groq reports remaining quota in rate-limit headers after a request; the ring will fill in after you send one.`), source: 'local', requestsToday: today };
  }
  return { ...unknownUsage(`This provider does not report remaining usage. This app sent ${today} request${today === 1 ? '' : 's'} today.`), source: 'local', requestsToday: today };
}

async function accountUsage(row: AccountRow, force = false): Promise<AccountUsage> {
  const connected = row.state === 'connected' || row.state === 'verified' || (row.kind === 'chatgpt' && row.legacy === 1);
  if (row.state === 'error') return reconnectUsage(row.last_error || 'The last request to this account failed to sign in. Reconnect it in Settings → AI models.');
  if (!connected) return unknownUsage('Not connected.');
  if (row.kind === 'chatgpt') return codexAccountUsage(codexUsageKey(row), accountClient(row), force);
  if (row.kind === 'antigravity') {
    const today = requestsToday(row.id);
    const live = await withTimeout(fetchAgyQuota(row.id, row.model, AbortSignal.timeout(8000)), 9000).catch(() => null);
    if (live) {
      if (live.remainingPercent > 0) clearUsageOverride(row.id);
      return {
        remainingPercent: live.remainingPercent,
        estimated: false,
        source: 'google',
        windows: live.windows,
        requestsToday: today,
        note: `Live Google AI subscription quota via Antigravity CLI (agy). This app sent ${today} request${today === 1 ? '' : 's'} today.`,
        at: Date.now(),
      };
    }
    const hit = usageOverride(row.id);
    if (hit) return { ...hit, requestsToday: today };
    return { ...unknownUsage(`Uses your Google AI subscription via the official Antigravity CLI (agy). This app sent ${today} request${today === 1 ? '' : 's'} today.`), source: 'local', requestsToday: today };
  }
  if (row.kind === 'gemini') return geminiAccountUsage(row);
  if (row.kind === 'claude') return unknownUsage('Claude is usage-billed; it reports no remaining allowance.');
  return customAccountUsage(row);
}

async function build(userId: string, force = false): Promise<UsageReport> {
  migrateAccounts(userId);
  const rows = db.prepare('SELECT * FROM ai_accounts WHERE user_id=? ORDER BY created_at,id').all(userId) as AccountRow[];
  const entries = await Promise.all(rows.map(async (row) => [row.id, await accountUsage(row, force).catch(() => unknownUsage('Usage unavailable.'))] as const));
  const chatgpt = rows.some((r) => r.kind === 'chatgpt') ? null : await codexAccountUsage('codex:legacy', codex, force).catch(() => null);
  return { accounts: Object.fromEntries(entries), chatgpt, at: Date.now() };
}

export function usageForUser(userId: string, force = false): Promise<UsageReport> {
  const hit = cache.get(userId);
  if (!force && hit && Date.now() - hit.at < TTL) return hit.value;
  const value = build(userId, force);
  cache.set(userId, { at: Date.now(), value });
  value.catch(() => cache.delete(userId));
  return value;
}

export type ConsumeResetCreditOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed';

export async function consumeCodexUsageRefresh(
  userId: string,
  accountId?: string | null,
  creditId?: string | null,
): Promise<{ outcome: ConsumeResetCreditOutcome; message: string; usage: UsageReport }> {
  migrateAccounts(userId);
  let row: AccountRow | undefined;
  if (accountId) {
    row = db.prepare('SELECT * FROM ai_accounts WHERE user_id=? AND id=?').get(userId, accountId) as AccountRow | undefined;
    if (!row) throw new Error('Account not found.');
    if (row.kind !== 'chatgpt') throw new Error('Only ChatGPT accounts support Codex usage refresh credits.');
  } else {
    row = db.prepare("SELECT * FROM ai_accounts WHERE user_id=? AND kind='chatgpt' ORDER BY created_at,id LIMIT 1").get(userId) as AccountRow | undefined;
  }

  const client = row ? accountClient(row) : codex;
  const key = row ? codexUsageKey(row) : 'codex:legacy';
  await withTimeout(client.start(), 8000);
  const params: { idempotencyKey: string; creditId?: string } = { idempotencyKey: randomUUID() };
  if (creditId && creditId.trim()) params.creditId = creditId.trim();
  const res = await client.request('account/rateLimitResetCredit/consume', params, 15_000) as { outcome?: string } | null;
  const outcome = (res?.outcome ?? 'reset') as ConsumeResetCreditOutcome;
  setPushedCodexUsage(key, null);
  if (row) clearUsageOverride(row.id);
  const usage = await usageForUser(userId, true);
  const label = row?.label || 'ChatGPT';
  const message =
    outcome === 'reset'
      ? `Used 1 usage refresh credit on ${label}. Quota limits have been reset.`
      : outcome === 'nothingToReset'
        ? `Nothing to reset right now on ${label} — your usage allowance is still available (no refresh credit was used).`
        : outcome === 'noCredit'
          ? `No usage refresh credits are available on ${label}.`
          : `That usage refresh credit on ${label} was already redeemed.`;
  return { outcome, message, usage };
}
