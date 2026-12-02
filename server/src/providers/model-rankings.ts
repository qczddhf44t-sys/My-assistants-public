/** Task-based model rankings: Best for tags, Pick for me, and fallback. */
import { db, now } from '../db.js';
import { listAccounts } from './accounts.js';
import { isNonChatModel, providerFamily } from './entitlements.js';
import { normalizeGeminiModelId } from './llm-models.js';
import { usageForUser, type UsageReport } from '../llm-usage.js';
import { COHERE_TRIAL_MONTHLY, headerUsageFor, requestsThisMonth, requestsToday, requestsTodayForModel, usageOverride } from './usage.js';
import { geminiApiFreeLimits } from './llm-models.js';

export const MODEL_TASKS = [
  { id: 'coding', label: 'Coding', short: 'Coding' },
  { id: 'tools', label: 'Tools / agents', short: 'Tools' },
  { id: 'chat', label: 'Chat', short: 'Chat' },
  { id: 'writing', label: 'Writing', short: 'Writing' },
  { id: 'long_docs', label: 'Long docs', short: 'Long docs' },
] as const;

export type ModelTaskId = (typeof MODEL_TASKS)[number]['id'];
export type RankEntry = { provider: string; model: string; accountId?: string };

export const DEFAULT_RANKINGS: Record<ModelTaskId, RankEntry[]> = {
  coding: [
    { provider: 'groq', model: 'openai/gpt-oss-120b' },
    { provider: 'groq', model: 'qwen/qwen3.8-27b' },
    { provider: 'zai', model: 'glm-4.7-flash' },
    { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
    { provider: 'openrouter', model: 'google/gemma-4-31b-it:free' },
  ],
  tools: [
    { provider: 'groq', model: 'openai/gpt-oss-120b' },
    { provider: 'cohere', model: 'command-a-plus-05-2026' },
    { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
    { provider: 'zai', model: 'glm-4.7-flash' },
    { provider: 'openrouter', model: 'google/gemma-4-31b-it:free' },
  ],
  chat: [
    { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
    { provider: 'groq', model: 'openai/gpt-oss-20b' },
    { provider: 'zai', model: 'glm-4.7-flash' },
    { provider: 'openrouter', model: 'google/gemma-4-31b-it:free' },
  ],
  writing: [
    { provider: 'cohere', model: 'command-a-plus-05-2026' },
    { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
    { provider: 'openrouter', model: 'google/gemma-4-31b-it:free' },
    { provider: 'groq', model: 'openai/gpt-oss-20b' },
  ],
  long_docs: [
    { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
    { provider: 'cohere', model: 'command-a-plus-05-2026' },
  ],
};

/** Alternate IDs the same ranked model may appear as on a live account. */
const MODEL_ALIASES: Record<string, string[]> = {
  'gemini-3.5-flash-lite': ['gemini-2.5-flash-lite', 'gemini-3.5-flash-lite-preview', 'gemini-2.5-flash-lite-preview'],
  'command-a-plus-05-2026': ['command-a-plus'],
  'google/gemma-4-31b-it:free': ['google/gemma-4-31b-it'],
  'openai/gpt-oss-120b': ['gpt-oss-120b'],
  'openai/gpt-oss-20b': ['gpt-oss-20b'],
};

if (!(db.prepare('PRAGMA table_info(bots)').all() as { name: string }[]).some((c) => c.name === 'llm_task')) {
  db.exec("ALTER TABLE bots ADD COLUMN llm_task TEXT NOT NULL DEFAULT ''");
}
db.exec(`CREATE TABLE IF NOT EXISTS model_task_rankings (
  user_id TEXT NOT NULL,
  task TEXT NOT NULL,
  ranks_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, task)
)`);

export function isModelTaskId(value: unknown): value is ModelTaskId {
  return MODEL_TASKS.some((t) => t.id === value);
}

export function taskMeta(id: string) {
  return MODEL_TASKS.find((t) => t.id === id);
}

function normalizeModelId(id: string, family?: string): string {
  const raw = String(id || '').trim();
  if (!raw) return '';
  return family === 'gemini' || raw.toLowerCase().startsWith('gemini') ? normalizeGeminiModelId(raw) : raw;
}

export function modelIdsMatch(a: string, b: string, family?: string): boolean {
  const left = normalizeModelId(a, family).toLowerCase();
  const right = normalizeModelId(b, family).toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  const group = (id: string) => new Set([id, ...(MODEL_ALIASES[id] || []).map((x) => normalizeModelId(x, family).toLowerCase()),
    ...Object.entries(MODEL_ALIASES).filter(([, aliases]) => aliases.some((x) => normalizeModelId(x, family).toLowerCase() === id)).map(([k]) => normalizeModelId(k, family).toLowerCase())]);
  const aSet = group(left);
  const bSet = group(right);
  for (const item of aSet) if (bSet.has(item)) return true;
  return false;
}

export function entryKey(entry: RankEntry): string {
  return JSON.stringify([entry.provider.toLowerCase(), entry.model, entry.accountId || '']);
}

function parseRanks(raw: string | null | undefined, fallback: RankEntry[]): RankEntry[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) return fallback;
    const out: RankEntry[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      const provider = String(item?.provider || '').toLowerCase().trim();
      const model = String(item?.model || '').trim();
      if (!provider || !model) continue;
      const accountId = typeof item?.accountId === 'string' ? item.accountId.trim() : '';
      const entry = { provider, model, ...(accountId && { accountId }) };
      const key = entryKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
    }
    return out.length ? out : fallback;
  } catch {
    return fallback;
  }
}

export function getTaskRanks(userId: string, task: ModelTaskId): RankEntry[] {
  const row = db.prepare('SELECT ranks_json FROM model_task_rankings WHERE user_id=? AND task=?').get(userId, task) as { ranks_json: string } | undefined;
  return parseRanks(row?.ranks_json, DEFAULT_RANKINGS[task]);
}

export function getAllTaskRanks(userId: string): Record<ModelTaskId, RankEntry[]> {
  const out = {} as Record<ModelTaskId, RankEntry[]>;
  for (const task of MODEL_TASKS) out[task.id] = getTaskRanks(userId, task.id);
  return out;
}

export function setTaskRanks(userId: string, task: ModelTaskId, ranks: RankEntry[]): RankEntry[] {
  const clean = parseRanks(JSON.stringify(ranks), []);
  if (!clean.length) throw new Error('Add at least one model to this ranking.');
  db.prepare('INSERT INTO model_task_rankings(user_id,task,ranks_json,updated_at) VALUES (?,?,?,?) ON CONFLICT(user_id,task) DO UPDATE SET ranks_json=excluded.ranks_json, updated_at=excluded.updated_at')
    .run(userId, task, JSON.stringify(clean), now());
  return clean;
}

export function resetTaskRanks(userId: string, task?: ModelTaskId): Record<ModelTaskId, RankEntry[]> {
  if (task) db.prepare('DELETE FROM model_task_rankings WHERE user_id=? AND task=?').run(userId, task);
  else db.prepare('DELETE FROM model_task_rankings WHERE user_id=?').run(userId);
  return getAllTaskRanks(userId);
}

export type AccountLike = {
  id: string;
  provider: string;
  kind: string;
  label: string;
  model: string;
  connected: boolean;
  state?: string;
  models: { id: string; displayName: string; available?: boolean; hint?: string }[];
};

export function accountFamily(account: { provider: string; kind: string }): string {
  return providerFamily({ provider: account.provider, kind: account.kind });
}

export function accountUsageSync(accountId: string, family: string, model = ''): { remainingPercent?: number | null; needsReconnect?: boolean } | null {
  if (!accountId) return null;
  const over = usageOverride(accountId);
  if (over) return over;
  const headers = headerUsageFor(accountId);
  if (headers) return headers;
  if (family === 'cohere') {
    const used = requestsThisMonth(accountId);
    const remaining = Math.max(0, 100 - Math.round((used / COHERE_TRIAL_MONTHLY) * 100));
    return { remainingPercent: remaining };
  }
  if (family === 'gemini') {
    const limits = geminiApiFreeLimits(model || 'gemini-3.5-flash-lite');
    const today = requestsTodayForModel(accountId, model) || requestsToday(accountId);
    if (!limits.included || limits.rpd <= 0) return { remainingPercent: 0 };
    return { remainingPercent: Math.max(0, 100 - Math.round((today / limits.rpd) * 100)) };
  }
  return null;
}

export function isUsageAtLimit(usage: { remainingPercent?: number | null; needsReconnect?: boolean } | null | undefined): boolean {
  if (!usage) return false;
  if (usage.needsReconnect) return true;
  return usage.remainingPercent === 0;
}

export type RankedCandidate = {
  provider: string;
  model: string;
  displayName: string;
  accountId: string;
  rankAccountId?: string;
  accountLabel: string;
  connected: boolean;
  available: boolean;
  atLimit: boolean;
  hint?: string;
  usable: boolean;
};

function accountsOfFamily(accounts: AccountLike[], family: string): AccountLike[] {
  return accounts.filter((a) => accountFamily(a) === family);
}

function matchModel(account: AccountLike, model: string) {
  const family = accountFamily(account);
  return (account.models || []).find((m) => modelIdsMatch(m.id, model, family));
}

/** Bind a rank entry to a live account/model when one exists. */
export function bindRankEntry(entry: RankEntry, accounts: AccountLike[], usage?: UsageReport | null): RankedCandidate {
  const scope = entry.accountId ? { rankAccountId: entry.accountId } : {};
  const matches = accountsOfFamily(accounts, entry.provider)
    .filter((account) => !entry.accountId || account.id === entry.accountId)
    .map((account): RankedCandidate | null => {
      const model = matchModel(account, entry.model);
      if (!model) return null;
      const u = usage?.accounts?.[account.id] ?? accountUsageSync(account.id, accountFamily(account), model.id);
      const connected = account.connected && account.state !== 'error' && account.state !== 'disconnected';
      const available = model.available !== false;
      const atLimit = isUsageAtLimit(u);
      const bound: RankedCandidate = {
        ...scope,
        provider: entry.provider,
        model: model.id,
        displayName: model.displayName || model.id,
        accountId: account.id,
        accountLabel: account.label,
        connected,
        available,
        atLimit,
        usable: !!(connected && available && !atLimit),
      };
      if (!connected) bound.hint = 'Not connected';
      else if (atLimit) bound.hint = 'At its limit';
      else if (!available) bound.hint = model.hint || 'Not on your plan';
      return bound;
    })
    .filter((item): item is RankedCandidate => !!item);
  const usable = matches.find((m) => m.usable);
  if (usable) return usable;
  if (matches[0]) return matches[0];
  return {
    ...scope,
    provider: entry.provider,
    model: entry.model,
    displayName: entry.model,
    accountId: '',
    accountLabel: '',
    connected: false,
    available: false,
    atLimit: false,
    hint: 'Not connected',
    usable: false,
  };
}

function catalogEntries(accounts: AccountLike[]): RankEntry[] {
  const out: RankEntry[] = [];
  const seen = new Set<string>();
  for (const account of accounts) {
    const provider = accountFamily(account);
    for (const model of account.models || []) {
      if (!model.id || isNonChatModel(model.id) || model.available === false) continue;
      const entry = { provider, model: model.id, accountId: account.id };
      const key = entryKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
    }
  }
  return out;
}

export function entryInRanks(entry: RankEntry, ranks: RankEntry[], familyHint?: string): boolean {
  return ranks.some((r) => matchesRank(entry, r, familyHint));
}

function matchesRank(entry: RankEntry, rank: RankEntry, familyHint?: string): boolean {
  return rank.provider === entry.provider && (!rank.accountId || rank.accountId === entry.accountId)
    && modelIdsMatch(rank.model, entry.model, familyHint || entry.provider);
}

/** Ranked models first, then any other connected chat models at the bottom. */
export function ranksWithUnranked(ranks: RankEntry[], accounts: AccountLike[]): { ranked: RankEntry[]; unranked: RankEntry[] } {
  const unranked: RankEntry[] = [];
  for (const entry of catalogEntries(accounts)) {
    if (!entryInRanks(entry, ranks, entry.provider)) unranked.push(entry);
  }
  return { ranked: ranks, unranked };
}

export type ModelTag = { task: ModelTaskId; label: string; short: string; rank: number };

export function tagsForEntry(entry: RankEntry, all: Record<ModelTaskId, RankEntry[]>): ModelTag[] {
  const tags: ModelTag[] = [];
  for (const task of MODEL_TASKS) {
    const ranks = all[task.id] || [];
    const index = ranks.findIndex((r) => matchesRank(entry, r));
    if (index >= 0) tags.push({ task: task.id, label: task.label, short: task.short, rank: index + 1 });
  }
  tags.sort((a, b) => a.rank - b.rank || a.task.localeCompare(b.task));
  return tags;
}

export async function liveContext(userId: string): Promise<{ accounts: AccountLike[]; usage: UsageReport }> {
  const accounts = listAccounts(userId) as unknown as AccountLike[];
  const usage = await usageForUser(userId);
  return { accounts, usage };
}

export function resolveForTask(
  userId: string,
  task: ModelTaskId,
  opts?: { accounts?: AccountLike[]; usage?: UsageReport | null; skip?: { accountId?: string; model?: string } },
): RankedCandidate | null {
  const accounts = opts?.accounts ?? (listAccounts(userId, { migrate: false }) as unknown as AccountLike[]);
  const ranks = getTaskRanks(userId, task);
  const { unranked } = ranksWithUnranked(ranks, accounts);
  const ordered = [...ranks, ...unranked];
  const skip = opts?.skip;
  for (const entry of ordered) {
    const eligibleAccounts = skip?.accountId && modelIdsMatch(entry.model, skip.model || entry.model, entry.provider)
      ? accounts.filter((account) => account.id !== skip.accountId)
      : accounts;
    const bound = bindRankEntry(entry, eligibleAccounts, opts?.usage);
    if (!bound.usable) continue;
    return bound;
  }
  return null;
}

export function inferTaskForModel(userId: string, provider: string, model: string, accountId?: string): ModelTaskId {
  const all = getAllTaskRanks(userId);
  let best: { task: ModelTaskId; rank: number } | null = null;
  for (const task of MODEL_TASKS) {
    const index = all[task.id].findIndex((r) => matchesRank({ provider, model, accountId }, r));
    if (index >= 0 && (!best || index < best.rank)) best = { task: task.id, rank: index };
  }
  return best?.task ?? 'chat';
}

export function nextRankedModel(
  userId: string,
  current: { family: string; model: string; accountId?: string },
  opts?: { task?: ModelTaskId | ''; accounts?: AccountLike[]; usage?: UsageReport | null },
): RankedCandidate | null {
  const family = String(current.family || '').toLowerCase();
  const task = (opts?.task && isModelTaskId(opts.task) ? opts.task : inferTaskForModel(userId, family, current.model, current.accountId));
  return resolveForTask(userId, task, { accounts: opts?.accounts, usage: opts?.usage, skip: { accountId: current.accountId, model: current.model } });
}

export function candidateLabel(c: Pick<RankedCandidate, 'accountLabel' | 'displayName' | 'model'>): string {
  const account = String(c.accountLabel || '').trim();
  const model = String(c.displayName || c.model || '').trim();
  if (account && model) return `${account} · ${model}`;
  return account || model || 'another model';
}

export function fallbackNotice(previous: string, next: string, kind: 'limit' | 'unavailable' = 'limit'): string {
  return kind === 'limit'
    ? `Switched to ${next}: ${previous} hit its limit`
    : `Switched to ${next}: ${previous} is unavailable`;
}

export function isFallbackableError(error: unknown, allowLoginFallback = false): { ok: boolean; kind: 'limit' | 'unavailable' } {
  const code = error && typeof error === 'object' ? String((error as { code?: string }).code || '') : '';
  const text = String((error as Error)?.message ?? error ?? '');
  if (code === 'login_required' || /\b(?:token_revoked|token_expired|invalid_grant|401 Unauthorized)\b/i.test(text)) {
    return { ok: allowLoginFallback, kind: 'unavailable' };
  }
  if (code === 'usage_limit' || /usage.?limit|rate.?limit|quota|credits?|free allowance|resource.?exhausted/i.test(text)) {
    return { ok: true, kind: 'limit' };
  }
  if (code === 'model_unavailable' || code === 'unavailable' || /unavailable|not available|temporarily/i.test(text)) {
    return { ok: true, kind: 'unavailable' };
  }
  return { ok: false, kind: 'unavailable' };
}

export type RankingsPayload = {
  tasks: {
    id: ModelTaskId;
    label: string;
    short: string;
    ranks: RankedCandidate[];
    unranked: RankedCandidate[];
  }[];
  tags: (RankEntry & { tags: ModelTag[] })[];
};

export function rankingsPayload(userId: string, accounts: AccountLike[], usage?: UsageReport | null): RankingsPayload {
  const all = getAllTaskRanks(userId);
  const tasks = MODEL_TASKS.map((task) => {
    const { ranked, unranked } = ranksWithUnranked(all[task.id], accounts);
    return {
      id: task.id,
      label: task.label,
      short: task.short,
      ranks: ranked.map((entry) => bindRankEntry(entry, accounts, usage)),
      unranked: unranked.map((entry) => bindRankEntry(entry, accounts, usage)),
    };
  });
  const tagMap = new Map<string, RankingsPayload['tags'][number]>();
  for (const task of tasks) {
    for (const row of [...task.ranks, ...task.unranked]) {
      const entry = { provider: row.provider, model: row.model, ...(row.rankAccountId && { accountId: row.rankAccountId }) };
      const key = entryKey(entry);
      if (!tagMap.has(key)) tagMap.set(key, { ...entry, tags: tagsForEntry(entry, all) });
    }
  }
  return { tasks, tags: [...tagMap.values()] };
}

export function tagsForModel(tags: RankingsPayload['tags'], provider: string, model: string, accountId?: string): ModelTag[] {
  const family = String(provider || '').toLowerCase();
  const matches = tags.filter((t) => t.provider === family && modelIdsMatch(t.model, model, family));
  const found = matches.find((t) => t.accountId === accountId) ?? matches.find((t) => !t.accountId);
  return found?.tags ?? [];
}

