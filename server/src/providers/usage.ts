// Usage remaining per AI account, for the per-chat model picker.
// ChatGPT: Codex rate limits. Gemini Google sign-in: Code Assist quota when available.
// API keys: local request counts against published free limits, provider rate-limit headers, or a 429 snapshot.
// Amounts (balances, dollar figures) are never logged or shown.
import { db, now } from '../db.js';

export interface UsageWindow { label: string; usedPercent: number; resetsAt: number | null; windowMins: number | null }
export interface UsageResetCredit {
  id: string;
  title: string | null;
  description?: string | null;
  status: string;
  grantedAt: number | null;
  expiresAt: number | null;
}
export interface UsageResetCredits {
  availableCount: number;
  credits: UsageResetCredit[];
}
export interface AccountUsage {
  /** 0-100, or null when the provider doesn't tell us. */
  remainingPercent: number | null;
  estimated: boolean;
  source: 'codex' | 'google' | 'local' | 'provider' | 'balance' | 'none';
  windows: UsageWindow[];
  /** Codex / ChatGPT rate-limit reset credits ("usage refreshes") available on this account. */
  resetCredits?: UsageResetCredits | null;
  /** Requests this app sent today (provider's day), when we count them. */
  requestsToday?: number;
  note?: string;
  /** The connection's last call failed to authenticate (expired/revoked sign-in, rejected key, no free tier). */
  needsReconnect?: boolean;
  at: number;
}

export const reconnectUsage = (note: string): AccountUsage => ({ remainingPercent: null, estimated: false, source: 'none', windows: [], note, needsReconnect: true, at: now() });

export const unknownUsage = (note: string): AccountUsage => ({ remainingPercent: null, estimated: false, source: 'none', windows: [], note, at: now() });

const clampPct = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);

export function windowLabel(mins: number | null, fallback: string): string {
  if (!mins) return fallback;
  if (mins === 43200) return 'Monthly';
  if (mins === 10080) return 'Weekly';
  if (mins === 1440) return 'Daily';
  if (mins % 60 === 0) return `${mins / 60}-hour`;
  return `${mins}-minute`;
}

/** Codex resetsAt is unix seconds; accept ms or ISO too. */
function resetMs(v: unknown): number | null {
  const n = num(v);
  if (n !== null) return n < 1e12 ? n * 1000 : n;
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isFinite(t) ? t : null; }
  return null;
}

function codexWindow(raw: any, fallback: string): UsageWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const used = num(raw.usedPercent ?? raw.used_percent);
  if (used === null) return null;
  const mins = num(raw.windowDurationMins ?? raw.window_minutes ?? raw.windowMinutes);
  const resets = resetMs(raw.resetsAt ?? raw.resets_at) ?? (num(raw.resetsInSeconds ?? raw.resets_in_seconds) !== null ? now() + num(raw.resetsInSeconds ?? raw.resets_in_seconds)! * 1000 : null);
  return { label: windowLabel(mins, fallback), usedPercent: clampPct(used), resetsAt: resets, windowMins: mins };
}

function codexResetCredits(raw: any): UsageResetCredits | null {
  const block = raw?.rateLimitResetCredits ?? raw?.rate_limit_reset_credits;
  if (!block || typeof block !== 'object') return null;
  const rawList: any[] = Array.isArray(block.credits) ? block.credits : [];
  const credits: UsageResetCredit[] = rawList
    .filter((c) => c && typeof c === 'object')
    .map((c) => ({
      id: String(c.id ?? '').trim(),
      title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : null,
      ...(typeof c.description === 'string' && c.description.trim() ? { description: c.description.trim() } : {}),
      status: typeof c.status === 'string' && c.status.trim() ? c.status.trim() : 'available',
      grantedAt: resetMs(c.grantedAt ?? c.granted_at),
      expiresAt: resetMs(c.expiresAt ?? c.expires_at),
    }))
    .filter((c) => c.status === 'available' || c.status === 'redeeming')
    .sort((a, b) => (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER));
  const rawCount = num(block.availableCount ?? block.available_count);
  const availableCount = Math.max(0, Math.round(rawCount ?? credits.length));
  return { availableCount, credits };
}

/** Normalise a Codex rate-limit snapshot (`{ rateLimits: { primary, secondary } }`, or the snapshot itself). */
export function codexUsage(raw: unknown): AccountUsage | null {
  const snap: any = (raw as any)?.rateLimits ?? (raw as any)?.rate_limits ?? raw;
  if (!snap || typeof snap !== 'object') return null;
  const windows = [codexWindow(snap.primary, '5-hour'), codexWindow(snap.secondary, 'Weekly')].filter((w): w is UsageWindow => !!w);
  if (!windows.length) return null;
  const worst = Math.max(...windows.map((w) => w.usedPercent));
  const resetCredits = codexResetCredits(raw) ?? codexResetCredits(snap);
  return {
    remainingPercent: clampPct(100 - worst),
    estimated: false,
    source: 'codex',
    windows,
    ...(resetCredits ? { resetCredits } : {}),
    at: now(),
  };
}

/** Normalise Code Assist `retrieveUserQuota` buckets for one model (falls back to the tightest bucket). */
export function geminiQuotaUsage(raw: unknown, model?: string): AccountUsage | null {
  const buckets: any[] = Array.isArray((raw as any)?.buckets) ? (raw as any).buckets : [];
  const usable = buckets.filter((b) => num(b?.remainingFraction) !== null);
  if (!usable.length) return null;
  const forModel = model ? usable.filter((b) => String(b.modelId ?? '') === model) : [];
  const pick = (forModel.length ? forModel : usable).reduce((a, b) => (num(b.remainingFraction)! < num(a.remainingFraction)! ? b : a));
  const remaining = clampPct(num(pick.remainingFraction)! * 100);
  const resetsAt = resetMs(pick.resetTime);
  return {
    remainingPercent: remaining, estimated: false, source: 'google', at: now(),
    windows: [{ label: pick.modelId ? `Daily · ${pick.modelId}` : 'Daily', usedPercent: 100 - remaining, resetsAt, windowMins: 1440 }],
  };
}

// Gemini CLI's documented free tier for a personal Google account: 1,000 model requests per day.
export const GEMINI_OAUTH_FREE_DAILY = 1000;

/** Local estimate: requests we sent today vs a documented daily limit. */
export function estimatedUsage(requestsToday: number, dailyLimit: number, resetsAt: number | null): AccountUsage {
  const used = clampPct((requestsToday / dailyLimit) * 100);
  return { remainingPercent: 100 - used, estimated: true, source: 'local', requestsToday, at: now(),
    windows: [{ label: 'Daily (est.)', usedPercent: used, resetsAt, windowMins: 1440 }],
    note: `Estimated from ${requestsToday} request${requestsToday === 1 ? '' : 's'} this app sent today vs the ${dailyLimit.toLocaleString('en-US')}/day free tier.` };
}

// ── Live Codex snapshots pushed after normal turns ─────────────────────────────────────────────
const pushed = new Map<string, AccountUsage>();
const watched = new WeakSet<object>();
/** Cache the latest `account/rateLimits/updated` a Codex client sends during normal requests. */
export function watchCodexRateLimits(key: string, client: { on(fn: (method: string, params: any) => void): unknown }) {
  if (watched.has(client)) return;
  watched.add(client);
  client.on((method, params) => {
    if (method !== 'account/rateLimits/updated') return;
    const usage = codexUsage(params);
    if (!usage) return;
    const prev = pushed.get(key);
    if (prev?.resetCredits && !usage.resetCredits) usage.resetCredits = prev.resetCredits;
    pushed.set(key, usage);
  });
}
export const pushedCodexUsage = (key: string) => pushed.get(key);
export const setPushedCodexUsage = (key: string, usage: AccountUsage | null) => { if (usage) pushed.set(key, usage); else pushed.delete(key); };

// ── Local request counts (Gemini's day resets at midnight Pacific) ──────────────────────────────
db.exec('CREATE TABLE IF NOT EXISTS llm_request_counts (account_id TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, day))');
export const pacificDay = (t = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
/** Next midnight in America/Los_Angeles, in ms. */
export function nextPacificMidnight(t = Date.now()): number {
  const day = pacificDay(t);
  let probe = t + 60_000;
  // Step forward by the hour, then minute, until the Pacific date changes (DST-safe, at most ~26 steps).
  while (pacificDay(probe) === day) probe += 3_600_000;
  probe -= 3_600_000;
  while (pacificDay(probe) === day) probe += 60_000;
  return probe - (probe % 60_000);
}
export function noteRequest(accountId: string, t = Date.now()) {
  if (!accountId) return;
  try { db.prepare('INSERT INTO llm_request_counts (account_id, day, count) VALUES (?, ?, 1) ON CONFLICT(account_id, day) DO UPDATE SET count = count + 1').run(accountId, pacificDay(t)); } catch { /* counting is best-effort */ }
}
export function requestsToday(accountId: string, t = Date.now()): number {
  const row = db.prepare('SELECT count FROM llm_request_counts WHERE account_id=? AND day=?').get(accountId, pacificDay(t)) as { count: number } | undefined;
  return row?.count ?? 0;
}

/** Pacific calendar month as YYYY-MM, matching the day keys used by request counts. */
export function pacificMonth(t = Date.now()): string {
  return pacificDay(t).slice(0, 7);
}

function nextPacificMonthKey(yyyyMm: string): string {
  const [year, month] = yyyyMm.split('-').map(Number);
  return month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`;
}

/** First Pacific midnight of the next calendar month, in ms. */
export function nextPacificMonthStart(t = Date.now()): number {
  const month = pacificMonth(t);
  let probe = t + 60_000;
  while (pacificMonth(probe) === month) probe += 12 * 3_600_000;
  while (pacificMonth(probe - 60_000) === pacificMonth(probe)) probe -= 60_000;
  return probe - (probe % 60_000);
}

export function requestsThisMonth(accountId: string, t = Date.now()): number {
  if (!accountId) return 0;
  const month = pacificMonth(t);
  const row = db.prepare('SELECT COALESCE(SUM(count), 0) AS count FROM llm_request_counts WHERE account_id=? AND day >= ? AND day < ?')
    .get(accountId, `${month}-01`, `${nextPacificMonthKey(month)}-01`) as { count: number } | undefined;
  return Number(row?.count) || 0;
}

/** Local estimate against a published period cap (e.g. Cohere's 1,000 trial calls a month). */
export function estimatedPeriodUsage(used: number, limit: number, resetsAt: number | null, opts: { label: string; windowMins: number; unit: string }): AccountUsage {
  const pct = clampPct((used / limit) * 100);
  return {
    remainingPercent: 100 - pct, estimated: true, source: 'local', at: now(),
    windows: [{ label: opts.label, usedPercent: pct, resetsAt, windowMins: opts.windowMins }],
    note: `Estimated from ${used} request${used === 1 ? '' : 's'} this app sent this ${opts.unit} vs the ${limit.toLocaleString('en-US')}/${opts.unit} trial allowance.`,
  };
}

export const COHERE_TRIAL_MONTHLY = 1000;
export const COHERE_TRIAL_MONTH_MINS = 43_200;


db.exec('CREATE TABLE IF NOT EXISTS llm_model_request_counts (account_id TEXT NOT NULL, model TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, model, day))');
db.exec('CREATE TABLE IF NOT EXISTS llm_usage_overrides (account_id TEXT PRIMARY KEY, remaining_percent INTEGER NOT NULL, resets_at INTEGER, note TEXT, windows_json TEXT, source TEXT, at INTEGER NOT NULL)');

const usageListeners = new Set<() => void>();
/** Called when a limit snapshot changes so the /api/llm/usage cache can drop. */
export function onUsageChanged(fn: () => void): () => void {
  usageListeners.add(fn);
  return () => usageListeners.delete(fn);
}
const emitUsage = () => { for (const fn of usageListeners) try { fn(); } catch { /* ignore */ } };

export function noteModelRequest(accountId: string, model: string, t = Date.now()) {
  if (!accountId || !model) return;
  try {
    db.prepare('INSERT INTO llm_model_request_counts (account_id, model, day, count) VALUES (?, ?, ?, 1) ON CONFLICT(account_id, model, day) DO UPDATE SET count = count + 1')
      .run(accountId, model, pacificDay(t));
  } catch { /* counting is best-effort */ }
}

export function requestsTodayForModel(accountId: string, model: string, t = Date.now()): number {
  if (!accountId || !model) return 0;
  const row = db.prepare('SELECT count FROM llm_model_request_counts WHERE account_id=? AND model=? AND day=?').get(accountId, model, pacificDay(t)) as { count: number } | undefined;
  return row?.count ?? 0;
}

/** Europe/Paris clock label for reset times shown to the user. */
export function formatParisReset(at: number, nowMs = Date.now()): string {
  const timeZone = 'Europe/Paris';
  const sameDay = new Intl.DateTimeFormat('en-CA', { timeZone }).format(at) === new Intl.DateTimeFormat('en-CA', { timeZone }).format(nowMs);
  const fmt = new Intl.DateTimeFormat('en-GB', sameDay
    ? { timeZone, hour: '2-digit', minute: '2-digit' }
    : { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `${fmt.format(at)} (Europe/Paris)`;
}

export function limitReachedUsage(note: string, resetsAt: number | null, label = 'Allowance'): AccountUsage {
  return {
    remainingPercent: 0, estimated: false, source: 'provider', at: now(), note,
    windows: [{ label, usedPercent: 100, resetsAt, windowMins: resetsAt && resetsAt - Date.now() < 2 * 3600_000 ? 1 : 1440 }],
  };
}

export const noCreditsUsage = (note = 'No credits'): AccountUsage => ({
  remainingPercent: 0, estimated: false, source: 'balance', at: now(), note,
  windows: [{ label: 'Credits', usedPercent: 100, resetsAt: null, windowMins: null }],
});

const headerUsage = new Map<string, AccountUsage>();

export function recordUsageLimit(accountId: string, opts: { note: string; resetsAt?: number | null; label?: string }) {
  if (!accountId) return;
  const usage = limitReachedUsage(opts.note, opts.resetsAt ?? null, opts.label || 'Allowance');
  try {
    db.prepare('INSERT INTO llm_usage_overrides (account_id, remaining_percent, resets_at, note, windows_json, source, at) VALUES (?, 0, ?, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET remaining_percent=0, resets_at=excluded.resets_at, note=excluded.note, windows_json=excluded.windows_json, source=excluded.source, at=excluded.at')
      .run(accountId, usage.windows[0]?.resetsAt ?? null, usage.note ?? '', JSON.stringify(usage.windows), usage.source, usage.at);
  } catch { /* best-effort */ }
  headerUsage.set(accountId, usage);
  emitUsage();
}

export function clearUsageOverride(accountId: string) {
  if (!accountId) return;
  headerUsage.delete(accountId);
  try {
    const res = db.prepare('DELETE FROM llm_usage_overrides WHERE account_id=?').run(accountId);
    if (res.changes) emitUsage();
  } catch { /* best-effort */ }
}

export function usageOverride(accountId: string, t = Date.now()): AccountUsage | null {
  const mem = headerUsage.get(accountId);
  if (mem && mem.remainingPercent === 0) {
    const resets = mem.windows[0]?.resetsAt ?? null;
    if ((resets && resets <= t) || (!resets && t - mem.at >= 24 * 3600_000)) {
      headerUsage.delete(accountId);
    } else {
      return mem;
    }
  }
  try {
    const row = db.prepare('SELECT remaining_percent, resets_at, note, windows_json, source, at FROM llm_usage_overrides WHERE account_id=?').get(accountId) as
      { remaining_percent: number; resets_at: number | null; note: string; windows_json: string; source: string; at: number } | undefined;
    if (!row) return null;
    if ((row.resets_at && row.resets_at <= t) || (!row.resets_at && t - row.at >= 24 * 3600_000)) {
      db.prepare('DELETE FROM llm_usage_overrides WHERE account_id=?').run(accountId);
      return null;
    }
    let windows: UsageWindow[] = [];
    try { windows = JSON.parse(row.windows_json || '[]'); } catch { windows = []; }
    return {
      remainingPercent: row.remaining_percent, estimated: row.source === 'local', source: (row.source as AccountUsage['source']) || 'provider',
      windows, note: row.note || undefined, at: row.at, requestsToday: requestsToday(accountId, t),
    };
  } catch { return mem && (!mem.windows[0]?.resetsAt || mem.windows[0]!.resetsAt! > t) ? mem : null; }
}

function headerNum(headers: Headers, names: string[]): number | null {
  for (const name of names) {
    const raw = headers.get(name);
    if (raw == null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function headerReset(headers: Headers, names: string[], t = Date.now()): number | null {
  for (const name of names) {
    const raw = headers.get(name);
    if (!raw) continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) {
      // Groq often sends remaining seconds; some providers send a unix timestamp.
      if (n > 1e11) return n;
      if (n > 1e9) return n * 1000;
      return t + n * 1000;
    }
    const at = Date.parse(raw);
    if (Number.isFinite(at)) return at;
  }
  return null;
}

/** Read Groq-style rate-limit headers into a usage snapshot. */
export function ingestRateLimitHeaders(accountId: string, headers: Headers, t = Date.now()) {
  if (!accountId) return;
  const remainingReq = headerNum(headers, ['x-ratelimit-remaining-requests', 'x-ratelimit-remaining-request']);
  const limitReq = headerNum(headers, ['x-ratelimit-limit-requests', 'x-ratelimit-limit-request']);
  const remainingTok = headerNum(headers, ['x-ratelimit-remaining-tokens']);
  const limitTok = headerNum(headers, ['x-ratelimit-limit-tokens']);
  if (remainingReq == null && remainingTok == null) return;
  const windows: UsageWindow[] = [];
  const reqReset = headerReset(headers, ['x-ratelimit-reset-requests', 'x-ratelimit-reset'], t);
  const tokReset = headerReset(headers, ['x-ratelimit-reset-tokens'], t);
  if (remainingReq != null && limitReq && limitReq > 0) {
    windows.push({ label: 'Requests', usedPercent: clampPct(((limitReq - remainingReq) / limitReq) * 100), resetsAt: reqReset, windowMins: 1 });
  }
  if (remainingTok != null && limitTok && limitTok > 0) {
    windows.push({ label: 'Tokens', usedPercent: clampPct(((limitTok - remainingTok) / limitTok) * 100), resetsAt: tokReset, windowMins: 1 });
  }
  if (!windows.length) return;
  const worst = windows.reduce((a, b) => (a.usedPercent >= b.usedPercent ? a : b));
  const usage: AccountUsage = {
    remainingPercent: 100 - worst.usedPercent, estimated: false, source: 'provider', windows, at: t,
    requestsToday: requestsToday(accountId, t),
  };
  headerUsage.set(accountId, usage);
  emitUsage();
}

export function headerUsageFor(accountId: string): AccountUsage | null {
  return headerUsage.get(accountId) ?? null;
}
