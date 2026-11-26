/** Generic model entitlement: dim models an account cannot use, for every provider. */

import { isGeminiFreeTierModel, normalizeGeminiModelId } from './llm-models.js';
import { httpStatus, LlmHttpError } from './llm-http.js';
import { ProviderError } from './types.js';

export const HINT_NOT_ON_PLAN = 'Not on your plan';
export const HINT_NOT_CHAT = 'Not a chat model';
export const HINT_NO_TOOLS = 'No tool support';

/** Embeddings, ASR, TTS, guards and other non-chat endpoints stay listed but unselectable. */
export const NON_CHAT_MODEL = /embed|rerank|retriev|guard|safety|safeguard|parse|detect|transcri|\btts\b|whisper|orpheus|nvclip|clip$|translate|topic-control|ising-calibration|lyria|\bveo\b|imagen|aqa|moderation/i;

export type ProviderFamily = 'openrouter' | 'groq' | 'deepseek' | 'kimi' | 'nvidia' | 'zai' | 'cohere' | 'gemini' | 'antigravity' | 'mistral' | 'claude' | 'chatgpt' | 'custom';

export type EntitledModel = {
  id: string;
  displayName: string;
  isDefault?: boolean;
  available?: boolean;
  hint?: string;
  pricing?: { prompt?: number; completion?: number };
  active?: boolean;
};

export type EntitlementOptions = {
  family: ProviderFamily;
  connected?: boolean;
  /** true = paid models allowed; false = free/zero-balance plan; null/undefined = unknown. */
  hasPaidAccess?: boolean | null;
  /** When set (e.g. Groq /models), ids not in the set are not on the plan. */
  accessibleIds?: ReadonlySet<string> | null;
  learnedDenied?: Iterable<string | LearnedDenial> | string;
  /** OpenRouter-style pricing helper; defaults to :free / $0 detection. */
  isFreeModel?: (model: EntitledModel) => boolean;
  /** When true, models that pass every check are marked available (fresh list/credits). Otherwise a stored "Not on your plan" stays dimmed. */
  refreshAvailability?: boolean;
};

export function isNonChatModel(id: string): boolean {
  const n = String(id || '').trim();
  if (!n) return false;
  // Cohere Command / North / Aya translation models are chat models, not standalone translate endpoints.
  if (/^(command|north|c4ai-aya|tiny-aya|aya)[-/]/i.test(n) && !/embed|rerank|transcri|parse/i.test(n)) return false;
  return NON_CHAT_MODEL.test(n);
}

export function providerFamily(opts: { provider?: string; kind?: string; baseUrl?: string }): ProviderFamily {
  const provider = String(opts.provider || opts.kind || '').toLowerCase();
  if (provider === 'openrouter' || provider === 'groq' || provider === 'deepseek' || provider === 'kimi' || provider === 'nvidia' || provider === 'zai' || provider === 'cohere' || provider === 'gemini' || provider === 'antigravity' || provider === 'mistral' || provider === 'claude' || provider === 'chatgpt') {
    return provider;
  }
  const host = hostnameOf(opts.baseUrl);
  if (!host) return provider === 'custom' ? 'custom' : (provider as ProviderFamily) || 'custom';
  if (/(^|\.)openrouter\.ai$/.test(host)) return 'openrouter';
  if (/(^|\.)groq\.com$/.test(host)) return 'groq';
  if (/(^|\.)deepseek\.com$/.test(host) || /(^|\.)deepseek\.ai$/.test(host)) return 'deepseek';
  if (/(^|\.)moonshot\.(ai|cn)$/.test(host) || /(^|\.)kimi\.(ai|com)$/.test(host)) return 'kimi';
  if (/(^|\.)nvidia\.com$/.test(host)) return 'nvidia';
  if (/(^|\.)z\.ai$/.test(host)) return 'zai';
  if (/(^|\.)cohere\.(ai|com)$/.test(host)) return 'cohere';
  if (/(^|\.)mistral\.ai$/.test(host)) return 'mistral';
  if (/(^|\.)googleapis\.com$/.test(host) || /(^|\.)generativelanguage\.googleapis\.com$/.test(host)) return 'gemini';
  return 'custom';
}

function hostnameOf(baseUrl?: string): string {
  if (!baseUrl) return '';
  try { return new URL(baseUrl).hostname.toLowerCase(); } catch { return ''; }
}

export function isZaiCodingPlanUrl(baseUrl: string): boolean {
  try { return /\/coding(\/|$)/i.test(new URL(baseUrl).pathname); } catch { return /\/coding(\/|$)/i.test(baseUrl); }
}

export function isZaiFreeModel(id: string): boolean {
  const n = String(id || '').toLowerCase();
  return /glm/.test(n) && /flash/.test(n);
}

function pricingNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

export function isOpenRouterFreeModel(id: string, pricing?: { prompt?: number; completion?: number }): boolean {
  const mid = String(id || '').trim();
  if (!mid) return false;
  if (mid.endsWith(':free') || mid === 'openrouter/free') return true;
  const prompt = pricingNumber(pricing?.prompt);
  const completion = pricingNumber(pricing?.completion);
  return prompt === 0 && completion === 0;
}

/** Known paid-only ids when the account is on a free/zero-balance plan. null = no catalog opinion. */
export function isKnownPaidModel(family: ProviderFamily, id: string): boolean | null {
  const n = String(id || '').toLowerCase();
  if (!n) return null;
  if (family === 'gemini') return isGeminiFreeTierModel(n) ? false : true;
  if (family === 'zai') return isZaiFreeModel(n) ? false : true;
  if (family === 'deepseek' || family === 'kimi') {
    if (/(^|[-/.])(pro|plus|ultra|max)([-/.]|$)/.test(n)) return true;
    return null;
  }
  if (family === 'mistral') {
    if (/small|nemo|ministral|open-/.test(n)) return false;
    if (/large|medium|codestral|premier|(^|[-/.])pro([-/.]|$)/.test(n)) return true;
    return null;
  }
  return null;
}

/**
 * Families whose default product is a free tier: unpaid models stay dimmed unless we know the key can pay.
 * DeepSeek/Kimi/OpenRouter wait for a balance/credits signal instead of guessing.
 */
function assumesFreeTier(family: ProviderFamily): boolean {
  return family === 'gemini' || family === 'zai' || family === 'mistral';
}

export function applyModelEntitlements(models: EntitledModel[], opts: EntitlementOptions): EntitledModel[] {
  const learnedList = parseLearnedDenials(opts.learnedDenied ?? []);
  const learned = new Set(learnedList.map((d) => d.id).filter(Boolean));
  const learnedHint = new Map(learnedList.filter((d) => d.id && d.hint).map((d) => [d.id, d.hint!]));
  const connected = opts.connected !== false;
  const hasPaidAccess = opts.hasPaidAccess;
  const accessible = opts.accessibleIds;
  const isFree = opts.isFreeModel ?? ((model: EntitledModel) => {
    if (opts.family === 'openrouter') return isOpenRouterFreeModel(model.id, model.pricing);
    if (opts.family === 'gemini') return isGeminiFreeTierModel(model.id);
    if (opts.family === 'zai') return isZaiFreeModel(model.id);
    return isKnownPaidModel(opts.family, model.id) === false;
  });

  return models.map((model) => {
    const id = String(model.id || '');
    if (!id) return model;
    if (!connected) return { ...model, available: false, hint: model.hint && model.hint !== HINT_NOT_ON_PLAN ? model.hint : HINT_NOT_ON_PLAN };
    if (isNonChatModel(id)) return { ...model, available: false, hint: HINT_NOT_CHAT };
    if (learned.has(id) || learned.has(normalizeGeminiModelId(id))) {
      const hint = learnedHint.get(id) || learnedHint.get(normalizeGeminiModelId(id)) || HINT_NOT_ON_PLAN;
      return { ...model, available: false, hint };
    }
    if (model.active === false) return { ...model, available: false, hint: HINT_NOT_ON_PLAN };
    if (accessible && !accessible.has(id)) return { ...model, available: false, hint: HINT_NOT_ON_PLAN };

    const knownPaid = isKnownPaidModel(opts.family, id);
    if (hasPaidAccess !== true && knownPaid === true) return { ...model, available: false, hint: HINT_NOT_ON_PLAN };
    const treatAsUnpaid = hasPaidAccess === false || (hasPaidAccess !== true && assumesFreeTier(opts.family));
    if (treatAsUnpaid) {
      if ((opts.family === 'deepseek' || opts.family === 'kimi') && hasPaidAccess === false) {
        // No lasting free inference once the balance is gone.
        return { ...model, available: false, hint: HINT_NOT_ON_PLAN };
      } else if (opts.family !== 'deepseek' && opts.family !== 'kimi' && (!isFree(model) || knownPaid === true)) {
        if (model.available === false && model.hint && model.hint !== HINT_NOT_ON_PLAN && model.hint !== HINT_NOT_CHAT) return model;
        return { ...model, available: false, hint: HINT_NOT_ON_PLAN };
      }
    }

    if (model.available === false && model.hint && model.hint !== HINT_NOT_ON_PLAN && model.hint !== HINT_NOT_CHAT) return model;
    if (opts.refreshAvailability || model.available !== false) return { ...model, available: true, hint: undefined };
    return { ...model, available: false, hint: model.hint || HINT_NOT_ON_PLAN };
  });
}

function numberish(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

const DEEPSEEK_HOSTS = new Set(['api.deepseek.com', 'api.deepseek.ai']);
const KIMI_HOSTS = new Set(['api.moonshot.ai', 'api.moonshot.cn', 'api.kimi.ai', 'api.kimi.com']);

function allowlistedOrigin(baseUrl: string | undefined, hosts: Set<string>, fallback: string): string {
  const host = hostnameOf(baseUrl);
  if (host && hosts.has(host)) {
    try { return new URL(baseUrl!).origin; } catch { /* fall through */ }
  }
  return fallback;
}

/**
 * Provider billing/plan signal. Returns whether the key can spend on paid models.
 * Never logs or returns amounts. null = the endpoint was missing or failed.
 */
export async function fetchPaidAccess(family: ProviderFamily, apiKey: string, baseUrl?: string, signal?: AbortSignal): Promise<boolean | null> {
  if (family === 'zai') return isZaiCodingPlanUrl(baseUrl || '') ? true : false;
  try {
    if (family === 'deepseek') {
      const origin = allowlistedOrigin(baseUrl, DEEPSEEK_HOSTS, 'https://api.deepseek.com');
      const res = await fetch(`${origin}/user/balance`, { headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' }, signal, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) return null;
      if (!res.ok) return null;
      const body = await res.json() as { is_available?: boolean; balance_infos?: { total_balance?: string | number }[] };
      if (body?.is_available === false) return false;
      const infos = Array.isArray(body?.balance_infos) ? body.balance_infos : [];
      const total = infos.reduce((sum, row) => sum + (numberish(row?.total_balance) ?? 0), 0);
      return total > 0;
    }
    if (family === 'kimi') {
      const origin = allowlistedOrigin(baseUrl, KIMI_HOSTS, 'https://api.moonshot.ai');
      const res = await fetch(`${origin}/v1/users/me/balance`, { headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' }, signal, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) return null;
      if (!res.ok) return null;
      const body = await res.json() as { data?: { available_balance?: number }; available_balance?: number };
      const data = body?.data ?? body;
      const available = numberish(data?.available_balance);
      if (available === undefined) return null;
      return available > 0;
    }
  } catch {
    return null;
  }
  return null;
}

function errorText(error: unknown): string {
  return String((error as Error)?.message ?? error ?? '');
}

function walkQuotaLimits(value: unknown, found: number[]) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walkQuotaLimits(item, found);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/^(quota_limit|quota_limit_value|limit)$/i.test(key)) {
      const n = numberish(child);
      if (n !== undefined) found.push(n);
    }
    if (child && typeof child === 'object') walkQuotaLimits(child, found);
  }
}

/** Gemini (and similar) 429 with a plan limit of 0 — the model is not on this tier, not a short rate limit. */
export function isZeroQuotaLimitError(error: unknown): boolean {
  const text = errorText(error);
  if (
    /(quota_limit(?:_value)?|quota[\s\S]{0,120}limit)\s*[:=]\s*["']?0\b/i.test(text)
    || /limit['":\s]+0\b[\s\S]{0,80}(quota|free[\s_-]?tier|not available)/i.test(text)
    || (/limit\s*[:=]\s*["']?0\b/i.test(text) && /free[\s_-]?tier/i.test(text))
  ) {
    if (/quota|resource.?exhausted|429|free.?tier|not available/i.test(text)) return true;
  }
  const body = error instanceof LlmHttpError ? error.body : (error as { body?: unknown })?.body;
  if (body && typeof body === 'object') {
    const limits: number[] = [];
    walkQuotaLimits(body, limits);
    if (limits.some((n) => n === 0)) return true;
  }
  return false;
}

export function isCreditsOrPaymentError(status: number | undefined, text: string): boolean {
  return status === 402 || /payment required|insufficient.?(credits|balance)|add credits|can only afford|no credits|requires.?credits|billing|quota exceeded|exceeded_current_quota_error/i.test(text);
}

export function isRetiredOrMissingModel(status: number | undefined, text: string): boolean {
  return status === 410 || /end of life|no longer available|isn.?t available|model.*(not found|not supported|does not exist|unavailable|gone)|model_not_found/i.test(text) || (status === 404 && /model/i.test(text));
}


/** The model can chat, but this app always sends tools, and the model rejects tool calling. */
export function isNoToolSupportError(error: unknown): boolean {
  const text = errorText(error);
  return /tool[- ]?calling.{0,8}is not supported|tools? (are|is) not supported|does not support (tool|function)s?( calling| calls| use)?|function[- ]?calling.{0,8}is not supported|tool_?choice.{0,40}not supported|this model does not support tools|tools are not available (for|on) this model/i.test(text);
}

export type LearnedDenial = { id: string; hint?: string };

export function parseLearnedDenials(raw: unknown): LearnedDenial[] {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw || '[]'); } catch { return []; }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw) && Symbol.iterator in raw) {
    value = [...(raw as Iterable<unknown>)];
  }
  if (!Array.isArray(value)) return [];
  const out: LearnedDenial[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const id = typeof item === 'string' ? item : String((item as { id?: unknown })?.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const hint = typeof item === 'object' && item && 'hint' in item && typeof (item as { hint?: unknown }).hint === 'string'
      ? String((item as { hint: string }).hint)
      : undefined;
    out.push(hint ? { id, hint } : { id });
  }
  return out;
}

export function entitlementDenialHint(error: unknown): string {
  if (isNoToolSupportError(error)) return HINT_NO_TOOLS;
  return HINT_NOT_ON_PLAN;
}

/** Errors that mean this account cannot use this model — learn and dim it. Not transient rate limits or revoked keys. */
export function isEntitlementDenial(error: unknown): boolean {
  const status = httpStatus(error);
  const text = errorText(error);
  if (isZeroQuotaLimitError(error)) return true;
  if (isNoToolSupportError(error)) return true;
  if (error instanceof ProviderError) {
    if (error.code === 'model_unavailable') return true;
    if (error.code === 'usage_limit' && (isCreditsOrPaymentError(status, text) || /needs credits|free allowance|not on your plan|not available for (your )?account|insufficient (balance|credits)/i.test(text))) return true;
    return false;
  }
  if (isCreditsOrPaymentError(status, text)) return true;
  if (isRetiredOrMissingModel(status, text)) return true;
  if (/not available for (your )?account|does not have access to (this )?model|not included (in|on) (your )?(plan|tier|subscription)/i.test(text)) return true;
  return false;
}

export function preferredAvailableModel(models: EntitledModel[], family?: ProviderFamily): string | undefined {
  const usable = models.filter((m) => m.available !== false && m.id && !isNonChatModel(m.id));
  if (!usable.length) return undefined;
  if (family === 'openrouter') {
    const preferred = [
      'google/gemma-4-31b-it:free',
      'google/gemma-4-26b-a4b-it:free',
      'openrouter/free',
    ];
    for (const id of preferred) if (usable.some((m) => m.id === id)) return id;
    const free = usable.find((m) => isOpenRouterFreeModel(m.id, m.pricing));
    if (free) return free.id;
  }
  if (family === 'gemini' || family === 'zai') {
    const free = usable.find((m) => (family === 'gemini' ? isGeminiFreeTierModel(m.id) : isZaiFreeModel(m.id)));
    if (free) return free.id;
  }
  if (family === 'cohere') {
    const preferred = ['command-a-plus-05-2026', 'command-a-03-2025', 'command-r7b-12-2024'];
    for (const id of preferred) if (usable.some((m) => m.id === id)) return id;
  }
  return usable[0]?.id;
}
