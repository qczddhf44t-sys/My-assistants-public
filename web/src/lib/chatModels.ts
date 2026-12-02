// Builds the per-chat model picker list from the AI models status. Pure so it can be unit-tested.
// Free options come first; Claude (paid) only appears once it is connected AND "Show paid providers" is on.

export type ChatModelProvider = '' | 'chatgpt' | 'antigravity' | 'gemini' | 'custom' | 'claude';

export interface ChatModelOption { key: string; provider: ChatModelProvider; model: string; label: string; paid?: boolean }

interface ProviderStatusLike { connected: boolean; model: string | null; models: { id: string; displayName: string }[]; displayName?: string | null }
export interface LlmStatusLike {
  chatgpt?: ProviderStatusLike;
  claude: ProviderStatusLike;
  gemini: ProviderStatusLike;
  custom?: ProviderStatusLike;
  defaultProvider: string;
  defaultModel: string | null;
  showPaidProviders?: boolean;
}

export function providerName(provider: string, status?: LlmStatusLike | null): string {
  if (provider === 'antigravity') return 'Antigravity';
  if (provider === 'claude') return 'Claude (paid)';
  if (provider === 'gemini') return 'Gemini';
  if (provider === 'custom') return `${status?.custom?.displayName || 'Custom model'} (your key)`;
  return 'ChatGPT';
}

export function chatModelKey(provider: string, model: string | null | undefined): string {
  return provider ? `${provider}::${model ?? ''}` : 'default';
}

export function chatModelOptions(status: LlmStatusLike | null | undefined, current?: { provider: string; model: string }): ChatModelOption[] {
  const out: ChatModelOption[] = [
    { key: 'chatgpt::', provider: 'chatgpt', model: '', label: `ChatGPT (free, your account)${status?.chatgpt?.model ? ` — Settings model · ${status.chatgpt.model}` : ''}` },
  ];
  // Every GPT model the user's ChatGPT sign-in lists through Codex (no API key, no usage billing).
  for (const m of status?.chatgpt?.models ?? []) out.push({ key: `chatgpt::${m.id}`, provider: 'chatgpt', model: m.id, label: `ChatGPT — ${m.displayName || m.id}` });
  if (status?.gemini.connected) {
    for (const m of status.gemini.models) out.push({ key: `gemini::${m.id}`, provider: 'gemini', model: m.id, label: `Gemini — ${m.displayName || m.id}` });
  }
  if (status?.custom?.connected && status.custom.model) {
    out.push({ key: `custom::${status.custom.model}`, provider: 'custom', model: status.custom.model, label: `${status.custom.displayName || 'Custom model'} (your key) — ${status.custom.model}` });
  }
  const claudeAllowed = !!status?.claude.connected && (!!status.showPaidProviders || current?.provider === 'claude');
  if (claudeAllowed) {
    for (const m of status!.claude.models) out.push({ key: `claude::${m.id}`, provider: 'claude', model: m.id, label: `Claude (paid, usage-billed) — ${m.displayName || m.id}`, paid: true });
  }
  // Keep the chat's current pick visible even if it is no longer in the live list (e.g. a model with no id in the list).
  if (current?.provider && !out.some((o) => o.key === chatModelKey(current.provider, current.model))) {
    out.push({ key: chatModelKey(current.provider, current.model), provider: current.provider as ChatModelProvider, model: current.model, label: `${providerName(current.provider, status)}${current.model ? ` — ${current.model}` : ''}`, paid: current.provider === 'claude' });
  }
  return out;
}

// ── Two-level picker: provider connections first, then that connection's models ──────────────

export interface UsageWindowLike { label: string; usedPercent: number; resetsAt: number | null }
export interface UsageResetCreditLike { id: string; title: string | null; description?: string | null; status?: string; grantedAt?: number | null; expiresAt: number | null }
export interface UsageResetCreditsLike { availableCount: number; credits: UsageResetCreditLike[] }
export interface AccountUsageLike { remainingPercent: number | null; estimated: boolean; source: string; windows: UsageWindowLike[]; resetCredits?: UsageResetCreditsLike | null; requestsToday?: number; note?: string; needsReconnect?: boolean }
export interface UsageReportLike { accounts: Record<string, AccountUsageLike>; chatgpt: AccountUsageLike | null }
export interface PickerAccountLike { id: string; provider: string; kind: string; label: string; identity?: string | null; model: string; models: { id: string; displayName: string; isDefault?: boolean; available?: boolean; hint?: string }[]; connected: boolean; state?: string; error?: string | null; authMode?: string; activeAuth?: 'oauth' | 'api_key' | null; hasApiKey?: boolean; hasGoogleSignIn?: boolean; entitlement?: string | null }

const PROVIDER_NAMES: Record<string, string> = { chatgpt: 'ChatGPT', antigravity: 'Antigravity', gemini: 'Gemini', claude: 'Claude', mistral: 'Mistral', kimi: 'Kimi', deepseek: 'DeepSeek', groq: 'Groq', openrouter: 'OpenRouter', nvidia: 'NVIDIA', zai: 'Z.ai', cohere: 'Cohere', custom: 'Custom API' };
export const providerDisplayName = (provider: string) => PROVIDER_NAMES[provider] ?? (provider ? provider[0].toUpperCase() + provider.slice(1) : 'Model');

/** "ChatGPT Khalgmail" → "Khalgmail", "gemini · original" → "original". Falls back to the sign-in email. */
export function accountShortName(a: Pick<PickerAccountLike, 'provider' | 'label' | 'identity'>): string {
  const names = [a.provider, providerDisplayName(a.provider)].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const stripped = a.label.replace(new RegExp(`^\\s*(?:${names.join('|')})\\s*[·:\\-–—]?\\s*`, 'i'), '').trim();
  return stripped || a.identity || a.label || 'Account';
}

const title = (w: string) => (/^\d/.test(w) ? w : w[0].toUpperCase() + w.slice(1));
/** Clean model names: "gpt-6.1-sol" / "GPT-6.1-Sol" → "GPT-6.1 Sol"; already-spaced names stay as they are. */
export function cleanModelName(displayName: string | null | undefined, id = ''): string {
  const raw = String(displayName || id || '').trim();
  if (!raw) return 'Account default';
  if (/\s/.test(raw)) return raw;
  const parts = raw.split('-').filter(Boolean);
  if (/^gpt$/i.test(parts[0] ?? '') && parts[1]) return [`GPT-${parts[1]}`, ...parts.slice(2).map(title)].join(' ');
  return parts.map(title).join(' ');
}

export interface PickerModel { id: string; name: string; isDefault: boolean; available?: boolean; hint?: string }
export interface PickerProvider {
  key: string;
  accountId: string;
  provider: ChatModelProvider | string;
  kind: string;
  /** Provider family used for rankings (groq, gemini, cohere…), not the account kind. */
  family?: string;
  name: string;
  account: string;
  models: PickerModel[];
  defaultModel: string;
  paid?: boolean;
  /** Sign-in failed / token expired / key rejected: show "Reconnect" instead of a usage ring. */
  needsReconnect?: boolean;
  error?: string | null;
  entitlement?: string | null;
  activeAuth?: 'oauth' | 'api_key' | null;
}

function models(list: { id: string; displayName: string; isDefault?: boolean; available?: boolean; hint?: string }[], fallbackDefault: string): PickerModel[] {
  const def = list.find((m) => m.isDefault && m.available !== false)?.id ?? list.find((m) => m.available !== false)?.id ?? fallbackDefault;
  const out = list.map((m) => ({ id: m.id, name: cleanModelName(m.displayName, m.id), isDefault: m.id === def && m.available !== false, available: m.available !== false, hint: m.available === false ? (m.hint || 'Not on your plan') : undefined }));
  return out.length ? out : [{ id: '', name: 'Account default', isDefault: true, available: true }];
}

/** Level 1 rows. Uses AI accounts when there are any, else the legacy per-provider connections. */
export function pickerProviders(accounts: PickerAccountLike[], status: LlmStatusLike | null | undefined, current?: { provider: string; model: string; accountId?: string }): PickerProvider[] {
  if (accounts.length) {
    // Keep broken connections visible (as "Reconnect") — especially the one this chat is stuck on.
    return accounts.filter((a) => a.connected || a.kind === 'chatgpt' || a.state === 'error' || a.id === current?.accountId).map((a) => ({
      needsReconnect: a.state === 'error' || (!a.connected && a.kind !== 'chatgpt'),
      error: a.error ?? null,
      entitlement: a.entitlement ?? null,
      activeAuth: a.activeAuth ?? null,
      key: `acct:${a.id}`, accountId: a.id, provider: a.kind, kind: a.kind, family: a.provider, name: providerDisplayName(a.provider), account: accountShortName(a),
      models: models(a.models, a.model), defaultModel: a.model || (a.models.find((m) => m.isDefault)?.id ?? ''), paid: a.kind === 'claude',
    }));
  }
  const groups = new Map<string, PickerProvider>();
  for (const o of chatModelOptions(status, current)) {
    if (!o.provider) continue;
    const g = groups.get(o.provider) ?? { key: `legacy:${o.provider}`, accountId: '', provider: o.provider, kind: o.provider, family: o.provider, name: providerName(o.provider, status), account: o.provider === 'chatgpt' ? 'your account' : 'connected', models: [], defaultModel: '', paid: o.paid };
    const statusModels = (status as any)?.[o.provider]?.models as { id: string; displayName: string; isDefault?: boolean }[] | undefined;
    const meta = statusModels?.find((m) => m.id === o.model);
    g.models.push({ id: o.model, name: o.model ? cleanModelName(meta?.displayName, o.model) : 'Account default', isDefault: !o.model });
    groups.set(o.provider, g);
  }
  return [...groups.values()];
}

/** Which level-1 row and model the chat currently uses (null = follows the global default). */
export function pickerSelection(bot: { llmAccountId?: string; llmProvider: string; llmModel: string }, providers: PickerProvider[]): { key: string; model: string } | null {
  if (!bot.llmProvider && !bot.llmAccountId) return null;
  const p = bot.llmAccountId ? providers.find((x) => x.accountId === bot.llmAccountId) : providers.find((x) => !x.accountId && x.provider === bot.llmProvider);
  return p ? { key: p.key, model: bot.llmModel } : null;
}

export function usageFor(p: PickerProvider, report: UsageReportLike | null | undefined): AccountUsageLike | null {
  if (!report) return null;
  if (p.accountId) return report.accounts[p.accountId] ?? null;
  return p.provider === 'chatgpt' ? report.chatgpt : null;
}

/** A row needs reconnecting when the account says so or the latest usage check hit an auth failure. */
export const needsReconnect = (p: PickerProvider, u: AccountUsageLike | null | undefined) => !!(p.needsReconnect || u?.needsReconnect);
export function reconnectNote(p: PickerProvider, u: AccountUsageLike | null | undefined): string {
  return (u?.needsReconnect && u.note) || p.error || 'This connection is signed out or its key was rejected. Reconnect it in Settings → AI models.';
}

export type UsageTone = 'good' | 'warn' | 'low' | 'unknown';
export const usageTone = (pct: number | null | undefined): UsageTone => (pct == null ? 'unknown' : pct >= 50 ? 'good' : pct >= 20 ? 'warn' : 'low');

export function formatReset(at: number | null, nowMs = Date.now(), timeZone = 'Europe/Paris'): string {
  if (!at) return '';
  const sameDay = new Intl.DateTimeFormat('en-CA', { timeZone }).format(at) === new Intl.DateTimeFormat('en-CA', { timeZone }).format(nowMs);
  const fmt = new Intl.DateTimeFormat('en-GB', sameDay ? { timeZone, hour: '2-digit', minute: '2-digit' } : { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `resets ${fmt.format(at)}`;
}

export function formatExpiry(at: number | null, nowMs = Date.now(), timeZone = 'Europe/Paris'): string {
  if (!at) return 'no expiry';
  const sameDay = new Intl.DateTimeFormat('en-CA', { timeZone }).format(at) === new Intl.DateTimeFormat('en-CA', { timeZone }).format(nowMs);
  const fmt = new Intl.DateTimeFormat('en-GB', sameDay ? { timeZone, hour: '2-digit', minute: '2-digit' } : { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `expires ${fmt.format(at)}`;
}

export function resetCreditsLines(rc: UsageResetCreditsLike | null | undefined, nowMs = Date.now()): string[] {
  if (!rc) return [];
  const count = Math.max(0, Math.round(rc.availableCount ?? 0));
  const lines: string[] = [`Usage refreshes available: ${count}`];
  const list = Array.isArray(rc.credits) ? rc.credits : [];
  list.forEach((c, idx) => {
    const label = c.title || 'Full reset';
    const exp = c.expiresAt ? ` · ${formatExpiry(c.expiresAt, nowMs)}` : '';
    lines.push(`Refresh #${idx + 1}: ${label}${exp}`);
  });
  return lines;
}

/** Tooltip text: one line per window, any usage refresh credits & expiry dates, then any note. Honest about unknown/estimated values. */
export function usageTooltip(u: AccountUsageLike | null | undefined, nowMs = Date.now()): string {
  if (!u) return 'Usage loading…';
  const lines: string[] = [];
  if (u.remainingPercent === 0) lines.push(u.windows[0]?.resetsAt ? `Limit reached · ${formatReset(u.windows[0].resetsAt, nowMs)}` : (u.note && /no credits/i.test(u.note) ? 'No credits' : 'Limit reached'));
  lines.push(...u.windows.map((w) => `${w.label}: ${100 - w.usedPercent}% left${w.resetsAt ? ` · ${formatReset(w.resetsAt, nowMs)}` : ''}`));
  if (u.remainingPercent == null && !u.windows.length) lines.push('Remaining usage: unknown');
  if (u.resetCredits) lines.push(...resetCreditsLines(u.resetCredits, nowMs));
  if (u.note) lines.push(u.note);
  else if (u.estimated) lines.push('Estimated from this app’s own request count.');
  return lines.join('\n');
}

/** Hover tooltip for the models and usage refresh buttons. */
export function usageRefreshTooltip(u: AccountUsageLike | null | undefined, nowMs = Date.now()): string {
  if (!u) return 'Check for new models and refresh live usage for this account';
  const base = usageTooltip(u, nowMs);
  const count = u.resetCredits?.availableCount ?? 0;
  const hint = count > 0
    ? `Check for new models and refresh live usage (${count} usage refresh${count === 1 ? '' : 'es'} available to reset quota)`
    : 'Check for new models and refresh live usage';
  return base ? `${base}\n${hint}` : hint;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** "ChatGPT · ChatGPT Khalgmail" → "ChatGPT · Khalgmail"; "Gemini · Gemini khaki" → "Gemini · khaki". */
export function dedupeAccountLabel(label: string | null | undefined): string {
  const raw = String(label ?? '').trim();
  const i = raw.indexOf(' · ');
  if (i < 0) return raw;
  const head = raw.slice(0, i);
  const tail = raw.slice(i + 3);
  const base = head.split('(')[0].trim();
  if (!base) return raw;
  const stripped = tail.replace(new RegExp(`^\\s*${escapeRe(base)}\\s*[·:\\-–—]?\\s*`, 'i'), '').trim();
  return stripped ? `${head} · ${stripped}` : head;
}

export interface ResolvedLlmLike { provider: string; model: string | null; label: string; didFallback?: boolean; accountLabel?: string }
/** Full model line for the chat header: "ChatGPT · Khalgmail · gpt-6.1-sol". */
export function chatModelLine(r: ResolvedLlmLike | null | undefined): string {
  if (!r) return 'Model';
  return `${dedupeAccountLabel(r.label)}${r.model ? ` · ${r.model}` : ''}${r.didFallback ? ' (fallback)' : ''}`;
}
/** Compact chip for phones: the model ("GPT-6.1 Sol") or, without one, the short account name. */
export function compactModelLabel(r: ResolvedLlmLike | null | undefined): string {
  if (!r) return 'Model';
  if (r.model) return cleanModelName(null, r.model.includes('/') ? r.model.slice(r.model.lastIndexOf('/') + 1) : r.model);
  if (r.accountLabel) return accountShortName({ provider: r.provider, label: r.accountLabel, identity: null });
  return dedupeAccountLabel(r.label).split(' · ')[0].split('(')[0].trim() || 'Model';
}
