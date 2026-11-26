import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { ProviderError, type ModelProvider, type ModelRequest } from './types.js';
import { errorFromHttp, httpStatus, LlmHttpError, readJson, readSse } from './llm-http.js';
import { ingestRateLimitHeaders } from './usage.js';
import { completedResponse, extractSystem, functionTools, toOpenAIChatMessages } from './llm-history.js';
import type { LlmModelOption } from './llm-models.js';
import {
  applyModelEntitlements,
  fetchPaidAccess,
  isCreditsOrPaymentError,
  isNoToolSupportError,
  isNonChatModel,
  isOpenRouterFreeModel,
  isRetiredOrMissingModel,
  preferredAvailableModel,
  providerFamily,
} from './entitlements.js';
export { isOpenRouterFreeModel };

/** Free-tier OpenAI-compatible endpoints offered as presets in Settings → AI models. */
export const CUSTOM_LLM_PRESETS = [
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  { id: 'openrouter', name: 'OpenRouter (:free models)', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemma-4-31b-it:free' },
  { id: 'gemini', name: 'Google Gemini (OpenAI-compatible)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  { id: 'mistral', name: 'Mistral (free tier)', baseUrl: 'https://api.mistral.ai/v1', model: 'mistral-small-latest' },
  { id: 'nvidia', name: 'NVIDIA', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'openai/gpt-oss-20b' },
  { id: 'zai', name: 'Z.ai (GLM-4.7-Flash free)', baseUrl: 'https://api.z.ai/api/paas/v4', model: 'glm-4.7-flash' },
  { id: 'cohere', name: 'Cohere (trial key)', baseUrl: 'https://api.cohere.ai/compatibility/v1', model: 'command-a-plus-05-2026' },
] as const;

export const COHERE_BASE_URL = 'https://api.cohere.ai/compatibility/v1';
export const COHERE_DEFAULT_MODEL = 'command-a-plus-05-2026';

/** Cohere's compatibility API can reject some JSON Schema keywords on tools, similar to Gemini. */
const COHERE_SCHEMA_DROP = new Set([
  'additionalProperties', '$schema', '$id', '$defs', '$ref', 'default', 'examples',
  'exclusiveMinimum', 'exclusiveMaximum', 'const', 'unevaluatedProperties',
  'contentEncoding', 'contentMediaType', 'nullable',
]);

export function sanitizeCohereSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeCohereSchema);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (COHERE_SCHEMA_DROP.has(key)) continue;
    out[key] = sanitizeCohereSchema(child);
  }
  return out;
}

/** Prefer current chat models over embeddings, guards and retired IDs when the user does not name one. */
const PREFERRED_CHAT_MODELS = [
  'openai/gpt-oss-20b',
  'google/gemma-4-31b-it',
  'google/gemma-3-12b-it',
  'google/gemma-3-4b-it',
  'nvidia/nemotron-3.5-bolt-e4b',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'z-ai/glm-5.3-flash',
  'deepseek-ai/deepseek-v4.1-flash',
  'minimaxai/minimax-m3.1-flash',
  'meta/llama-3.2-90b-vision-instruct',
  'command-a-plus-05-2026',
  'command-a-03-2025',
  'command-r7b-12-2024',
];
/** Small/fast models for the connect test. Reasoning models like gpt-oss can queue for minutes even with max_tokens: 1. */
const FAST_TEST_MODELS = [
  'google/gemma-3-4b-it',
  'google/gemma-3-12b-it',
  'google/gemma-4-31b-it',
  'nvidia/nemotron-3.5-bolt-e4b',
  'meta/llama-3.2-3b-instruct',
  'meta/llama-3.2-1b-instruct',
  'meta/llama-3.1-8b-instruct',
  'microsoft/phi-3.5-mini-instruct',
  'command-r7b-12-2024',
];
const SLOW_REASONING_MODEL = /gpt-oss|reasoning|\bthink\b|qwq|deepseek-r1|\br1-/i;
const SMALL_OR_FAST_MODEL = /(\b|\/)(\d+(\.\d+)?b\b|mini|small|flash|lite|tiny|nano|bolt)/i;

/** Overall budget for listing models + the test chat so Connect cannot hang. */
export const CONNECT_TEST_BUDGET_MS = 22_000;
const CONNECT_ATTEMPT_MS = 8_000;
const CONNECT_MAX_CHAT_ATTEMPTS = 2;

export function preferredChatModelIds(models: LlmModelOption[]): string[] {
  const ids = models.map((m) => m.id).filter(Boolean);
  const preferred = PREFERRED_CHAT_MODELS.filter((id) => ids.includes(id));
  const rest = ids.filter((id) => !preferred.includes(id) && !isNonChatModel(id));
  const last = ids.filter((id) => !preferred.includes(id) && !rest.includes(id));
  return [...preferred, ...rest, ...last];
}

/** Models to try for the short connect test, smallest/fastest first. */
export function testChatModelIds(models: LlmModelOption[]): string[] {
  const ids = preferredChatModelIds(models);
  const fast = FAST_TEST_MODELS.filter((id) => ids.includes(id));
  const small = ids.filter((id) => !fast.includes(id) && SMALL_OR_FAST_MODEL.test(id) && !SLOW_REASONING_MODEL.test(id));
  const rest = ids.filter((id) => !fast.includes(id) && !small.includes(id) && !SLOW_REASONING_MODEL.test(id));
  const last = ids.filter((id) => !fast.includes(id) && !small.includes(id) && !rest.includes(id));
  return [...fast, ...small, ...rest, ...last];
}

export type CustomKeyTestOptions = { budgetMs?: number; attemptMs?: number };
export type CustomKeyTestResult = { models: OpenRouterListedModel[]; model: string; warning?: string };

export function isTimeoutError(error: unknown): boolean {
  const name = error && typeof error === 'object' ? String((error as { name?: string }).name || '') : '';
  const text = String((error as Error)?.message ?? error ?? '');
  return name === 'AbortError' || name === 'TimeoutError' || /aborted|timed? out|The operation was aborted/i.test(text);
}

function combineSignals(signals: AbortSignal[]): AbortSignal {
  const live = signals.filter(Boolean);
  if (live.length === 1) return live[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(live);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  for (const signal of live) {
    if (signal.aborted) { controller.abort(signal.reason); break; }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
}

function attemptSignal(parent: AbortSignal | undefined, ms: number): AbortSignal {
  return parent ? combineSignals([parent, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
}

/** Hard deadline that wins even if fetch ignores AbortSignal (some provider connections never close). */
async function raceBudget<T>(budgetMs: number, parent: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeoutError = Object.assign(new Error('The connection test timed out. This provider may be slow or queued. Try again, or pick a smaller model.'), { name: 'TimeoutError' });
  const onParent = () => controller.abort(parent?.reason ?? timeoutError);
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason ?? timeoutError);
    else parent.addEventListener('abort', onParent, { once: true });
  }
  const timer = setTimeout(() => controller.abort(timeoutError), budgetMs);
  let settled = false;
  const lost = new Promise<T>((_, reject) => {
    const fail = () => { if (!settled) reject(controller.signal.reason instanceof Error ? controller.signal.reason : timeoutError); };
    if (controller.signal.aborted) fail();
    else controller.signal.addEventListener('abort', fail, { once: true });
  });
  lost.catch(() => undefined);
  try {
    const result = await Promise.race([fn(controller.signal), lost]);
    settled = true;
    return result;
  } catch (error) {
    settled = true;
    throw error;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParent);
    if (!controller.signal.aborted) controller.abort();
  }
}

const CONNECT_TIMEOUT_WARNING = 'The API key was accepted, but the test chat timed out (this endpoint can be slow or queued). The account was saved anyway — try a message, or pick a smaller model if replies are slow.';

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** Loopback endpoints (e.g. a local Ollama) are only allowed outside production, or when ALLOW_LOCAL_LLM=1. */
function loopbackAllowed(): boolean {
  return process.env.ALLOW_LOCAL_LLM === '1' || process.env.NODE_ENV !== 'production';
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function inV4(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

const BLOCKED_V4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4'];

/** True for loopback, private, link-local, CGNAT, multicast, reserved and unspecified addresses (IPv4 and IPv6). */
export function isPrivateAddress(address: string): boolean {
  let ip = address.replace(/^\[|\]$/g, '').toLowerCase();
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) ip = mapped[1];
  if (net.isIPv4(ip)) return BLOCKED_V4.some((cidr) => inV4(ip, cidr));
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    const first = parseInt(ip.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    if (ip.startsWith('64:ff9b:') || ip.startsWith('2001:db8:')) return true;
    if (/^::ffff:/.test(ip) || /^::\d/.test(ip)) return true; // other embedded IPv4 forms
    return false;
  }
  return true; // not an IP at all: refuse rather than guess
}

/** Validate a user-supplied base URL: https only (http only for loopback outside production), no credentials, no private hosts. */
export async function validateCustomBaseUrl(raw: unknown): Promise<string> {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('Enter the provider’s base URL, for example https://api.groq.com/openai/v1.');
  if (text.length > 500) throw new Error('The base URL is too long.');
  let url: URL;
  try { url = new URL(text); } catch { throw new Error('The base URL is not a valid URL.'); }
  if (url.username || url.password) throw new Error('The base URL should not contain a username or password. Put the key in the API key field.');
  if (url.search || url.hash) throw new Error('The base URL should not contain ? or # parts.');
  const host = url.hostname.toLowerCase();
  const loopback = LOOPBACK_NAMES.has(host);
  if (loopback) {
    if (!loopbackAllowed()) throw new Error('Local addresses are blocked on this server. Use the provider’s public https URL.');
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The base URL must start with https://.');
  } else {
    if (url.protocol !== 'https:') throw new Error('The base URL must start with https:// (plain http is only allowed for localhost).');
    if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.')) {
      throw new Error('Private or internal host names are blocked. Use the provider’s public https URL.');
    }
    if (net.isIP(host.replace(/^\[|\]$/g, ''))) {
      if (isPrivateAddress(host)) throw new Error('Private network addresses are blocked. Use the provider’s public https URL.');
    } else {
      let addresses: { address: string }[] = [];
      try { addresses = await lookup(host, { all: true, verbatim: true }); }
      catch { throw new Error(`Could not find ${host}. Check the base URL.`); }
      if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) {
        throw new Error('That host resolves to a private network address, which is blocked. Use the provider’s public https URL.');
      }
    }
  }
  return url.toString().replace(/\/+$/, '');
}

export function sanitizeCustomModel(raw: unknown): string {
  const model = String(raw ?? '').trim();
  if (!model) throw new Error('Enter a model name, for example llama-3.3-70b-versatile.');
  if (model.length > 200 || /\s/.test(model)) throw new Error('The model name should be a single word without spaces.');
  return model;
}

export function sanitizeDisplayName(raw: unknown, baseUrl: string): string {
  const name = [...String(raw ?? '')].filter((ch) => ch.charCodeAt(0) >= 32).join('').trim().slice(0, 60);
  if (name) return name;
  try { return new URL(baseUrl).hostname; } catch { return 'Custom model'; }
}

function headers(apiKey: string): Record<string, string> {
  return { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
}

/** Fetch that re-validates the host every time and never follows redirects (a redirect could point at an internal host). */
async function safeFetch(baseUrl: string, path: string, init: RequestInit): Promise<Response> {
  const base = await validateCustomBaseUrl(baseUrl);
  const res = await fetch(`${base}${path}`, { ...init, redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) throw new LlmHttpError(502, 'The provider tried to redirect the request. Use its final API base URL.');
  return res;
}

function isAuthFailure(status: number | undefined, text: string): boolean {
  return status === 401 || status === 403 || /invalid.?api.?key|unauthori[sz]ed|authentication|authorization failed|forbidden/i.test(text);
}


/** User-facing Error for the connect form (not the mid-chat ProviderError codes). */
export function explainCustomConnectError(error: unknown, label = 'This provider'): Error {
  if (error instanceof ProviderError) return new Error(error.message);
  const status = httpStatus(error);
  const text = String((error as Error)?.message ?? error);
  if (isAuthFailure(status, text)) return new Error('The API key was rejected. Check that it is complete, starts with the prefix this provider expects, and belongs to this endpoint.');
  if (isCreditsOrPaymentError(status, text)) {
    return new Error(`${label} needs credits for this model, or the free allowance is used up. Pick a free model (OpenRouter names ending in :free), or try again later.`);
  }
  if (status === 429 || /rate.?limit|usage.?limit|quota|resource.?exhausted/i.test(text)) {
    return new Error(`${label} free-tier or rate limit was reached. Try again in a bit, or pick another model.`);
  }
  if (isRetiredOrMissingModel(status, text)) {
    return new Error("This model isn't available for this account — pick another.");
  }
  if (isTimeoutError(error) || /timed? out|aborted/i.test(text)) {
    return new Error('The connection test timed out. This provider may be slow or queued. Try again, or pick a smaller model.');
  }
  if (status === 404) return new Error('That base URL did not accept an OpenAI-compatible /models or /chat/completions request. For NVIDIA, use https://integrate.api.nvidia.com/v1.');
  if (/Could not find |ENOTFOUND|EAI_AGAIN/i.test(text)) return new Error(text.startsWith('Could not find ') ? text : `Could not reach that host. Check the base URL.`);
  if (error instanceof Error && error.message && error.message.length <= 400 && !/ECONNREFUSED|sqlite|TypeError|EACCES|EPERM/i.test(error.message)) return error;
  return new Error('Could not reach this provider. Check the base URL, API key and model name.');
}

function wrap(error: unknown, label: string): never {
  if (error instanceof ProviderError) throw error;
  const status = httpStatus(error);
  const text = String((error as Error)?.message ?? error);
  if (isAuthFailure(status, text)) {
    throw new ProviderError('login_required', `${label} rejected the API key. Check Settings → AI models, then resume.`);
  }
  if (isCreditsOrPaymentError(status, text)) {
    throw new ProviderError('usage_limit', `${label} needs credits for this model, or the free allowance is used up. Pick a free model (names ending in :free).`);
  }
  if (status === 429 || /rate.?limit|usage.?limit|quota|resource.?exhausted/i.test(text)) {
    throw new ProviderError('usage_limit', `${label} reached its usage limit. Wait for it to reset, then resume.`);
  }
  if (isNoToolSupportError(text) || isNoToolSupportError(error)) {
    throw new ProviderError('model_unavailable', `${label} can't use this model in this app — it doesn't support tools.`);
  }
  if (isRetiredOrMissingModel(status, text) || status === 404) {
    throw new ProviderError('model_unavailable', `${label} could not use this model. Check the model name in Settings → AI models.`);
  }
  throw new ProviderError('unavailable', `${label} is temporarily unavailable.`);
}

const OPENROUTER_HOST = /(^|\.)openrouter\.ai$/i;
const PREFERRED_OPENROUTER_FREE = [
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'openrouter/free',
  'baidu/ernie-5.5-flash-preview:free',
  'nvidia/nemotron-3.5-lightning:free',
  'inclusionai/ling-3.2-flash:free',
];

export function isOpenRouterBaseUrl(baseUrl: string): boolean {
  try { return OPENROUTER_HOST.test(new URL(baseUrl).hostname); } catch { return false; }
}

export type OpenRouterPricing = { prompt?: number; completion?: number };
export type OpenRouterListedModel = LlmModelOption & { available?: boolean; hint?: string; pricing?: OpenRouterPricing; active?: boolean };

function pricingNumber(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}


/**
 * Whether this key can spend on paid OpenRouter models.
 * Prefers /credits (balance = total_credits - total_usage) when that payload is available;
 * otherwise uses the /key free-tier and per-key limit fields. Never returns or logs amounts.
 */
export function openRouterHasPaidCredits(
  key: { is_free_tier?: boolean; limit?: number | null; limit_remaining?: number | null } | null | undefined,
  credits?: { total_credits?: number; total_usage?: number } | null,
): boolean {
  if (credits && typeof credits.total_credits === 'number' && typeof credits.total_usage === 'number') {
    return (credits.total_credits - credits.total_usage) > 0;
  }
  const data = key || {};
  if (data.limit === 0) return false;
  if (typeof data.limit_remaining === 'number' && data.limit_remaining <= 0) return false;
  if (data.is_free_tier === true) return false;
  return true;
}

export async function fetchOpenRouterHasPaidCredits(apiKey: string, signal?: AbortSignal): Promise<boolean | null> {
  try {
    const res = await safeFetch('https://openrouter.ai/api/v1', '/key', { headers: headers(apiKey), signal });
    const body = await readJson(res);
    if (!res.ok) return null;
    const key = (body as { data?: unknown })?.data ?? body;
    let credits: { total_credits?: number; total_usage?: number } | null = null;
    try {
      const credRes = await safeFetch('https://openrouter.ai/api/v1', '/credits', { headers: headers(apiKey), signal });
      if (credRes.ok) {
        const credBody = await readJson(credRes);
        const data = (credBody as { data?: unknown })?.data ?? credBody;
        if (data && typeof data === 'object') credits = data as { total_credits?: number; total_usage?: number };
      }
    } catch {
      // /credits often requires a management key; /key is enough for free-tier accounts.
    }
    return openRouterHasPaidCredits(key as { is_free_tier?: boolean; limit?: number | null; limit_remaining?: number | null }, credits);
  } catch {
    return null;
  }
}

export function applyOpenRouterEntitlement(models: OpenRouterListedModel[], hasCredits: boolean): OpenRouterListedModel[] {
  return applyModelEntitlements(models, { family: 'openrouter', hasPaidAccess: hasCredits, connected: true, refreshAvailability: true });
}

export function preferredOpenRouterFreeModel(models: OpenRouterListedModel[]): string | undefined {
  const usable = models.filter((m) => m.available !== false && isOpenRouterFreeModel(m.id, m.pricing) && !isNonChatModel(m.id));
  for (const id of PREFERRED_OPENROUTER_FREE) {
    if (usable.some((m) => m.id === id)) return id;
  }
  return usable[0]?.id;
}

export async function listCustomModels(baseUrl: string, apiKey: string, signal?: AbortSignal): Promise<OpenRouterListedModel[]> {
  const res = await safeFetch(baseUrl, '/models', { headers: headers(apiKey), signal });
  const body = await readJson(res);
  if (!res.ok) throw errorFromHttp(res, body, 'Could not list models.');
  const rows = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : [];
  return rows
    .map((row: any) => {
      const id = String(row.id ?? row.name ?? '').replace(/^models\//, '');
      const prompt = pricingNumber(row?.pricing?.prompt);
      const completion = pricingNumber(row?.pricing?.completion);
      const pricing = prompt !== undefined || completion !== undefined ? { prompt, completion } : undefined;
      const active = typeof row.active === 'boolean' ? row.active : undefined;
      return { id, displayName: String(row.name ?? row.display_name ?? row.displayName ?? id), ...(pricing ? { pricing } : {}), ...(active !== undefined ? { active } : {}) };
    })
    .filter((row: OpenRouterListedModel) => row.id)
    .slice(0, 500);
}

async function oneTokenChat(baseUrl: string, apiKey: string, model: string, signal?: AbortSignal) {
  const res = await safeFetch(baseUrl, '/chat/completions', {
    method: 'POST',
    headers: headers(apiKey),
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      max_tokens: 1,
      max_completion_tokens: 1,
      temperature: 0,
      stream: false,
    }),
    signal,
  });
  const body = await readJson(res);
  if (!res.ok) throw errorFromHttp(res, body, 'The test chat request failed.');
}

function acceptUnverified(models: LlmModelOption[], model: string, warning: string): CustomKeyTestResult {
  const list = models.some((m) => m.id === model) ? models : [{ id: model, displayName: model }, ...models];
  return { models: list, model, warning };
}

/** Test a key: list models when the provider supports it, then send a short chat on a fast model. Times out instead of hanging; a timeout with no 401/403 still returns a usable account plus a warning. */
export async function testCustomKey(baseUrl: string, apiKey: string, model: string | undefined, signal?: AbortSignal, options?: CustomKeyTestOptions): Promise<CustomKeyTestResult> {
  const budgetMs = Math.max(200, options?.budgetMs ?? CONNECT_TEST_BUDGET_MS);
  const attemptMs = Math.max(100, options?.attemptMs ?? CONNECT_ATTEMPT_MS);
  const acc: { models: OpenRouterListedModel[] } = { models: [] };
  try {
    return await raceBudget(budgetMs, signal, (budgetSignal) => testCustomKeyWithinBudget(baseUrl, apiKey, model, budgetSignal, budgetMs, attemptMs, acc));
  } catch (error) {
    if (isAuthFailure(httpStatus(error), String((error as Error)?.message ?? error))) throw explainCustomConnectError(error);
    const fallback = String(model ?? '').trim() || preferredChatModelIds(acc.models)[0] || '';
    if (fallback && isTimeoutError(error)) return acceptUnverified(acc.models, fallback, CONNECT_TIMEOUT_WARNING);
    throw explainCustomConnectError(error);
  }
}

async function testCustomKeyWithinBudget(baseUrl: string, apiKey: string, model: string | undefined, budgetSignal: AbortSignal, budgetMs: number, attemptMs: number, acc: { models: LlmModelOption[] }): Promise<CustomKeyTestResult> {
  const started = Date.now();
  const leftover = () => Math.max(50, budgetMs - (Date.now() - started));

  let models: OpenRouterListedModel[] = [];
  let listed = false;
  let openRouterHasCredits: boolean | null = null;
  try {
    models = await listCustomModels(baseUrl, apiKey, attemptSignal(budgetSignal, Math.min(attemptMs, leftover())));
    acc.models = models;
    listed = true;
  } catch (error) {
    if (isAuthFailure(httpStatus(error), String((error as Error)?.message ?? error))) throw explainCustomConnectError(error);
    // Network, URL-validation and key errors are real failures unless this is only a timeout; 404 on /models falls back to a chat test.
    if (!isTimeoutError(error) && (!(error instanceof LlmHttpError) || error.status === 401 || error.status === 403)) {
      throw explainCustomConnectError(error);
    }
    if (!model && !isTimeoutError(error)) throw new Error('This provider does not list its models. Enter the model name, then test again.', { cause: error });
  }
  const family = providerFamily({ baseUrl });
  if (listed && leftover() > 80) {
    if (family === 'openrouter') {
      openRouterHasCredits = await fetchOpenRouterHasPaidCredits(apiKey, attemptSignal(budgetSignal, Math.min(attemptMs, leftover())));
    } else {
      openRouterHasCredits = await fetchPaidAccess(family, apiKey, baseUrl, attemptSignal(budgetSignal, Math.min(attemptMs, leftover())));
    }
    const accessibleIds = family === 'groq' ? new Set(models.filter((m) => m.active !== false).map((m) => m.id)) : null;
    models = applyModelEntitlements(models, {
      family,
      hasPaidAccess: openRouterHasCredits,
      connected: true,
      accessibleIds,
      refreshAvailability: true,
    });
    acc.models = models;
  }
  const requested = String(model ?? '').trim();
  if (listed && requested && !models.some((m) => m.id === requested && m.available !== false)) {
    const suggestion = preferredOpenRouterFreeModel(models) || preferredChatModelIds(models.filter((m) => m.available !== false))[0];
    if (models.some((m) => m.id === requested && m.available === false)) {
      throw new Error(suggestion
        ? `This model isn't available for this account — pick a free model, for example ${suggestion}.`
        : "This model isn't available for this account — pick a free model (names ending in :free).");
    }
    throw new Error(suggestion
      ? `This model isn't available for this account — pick another, for example ${suggestion}.`
      : "This model isn't available for this account — pick another.");
  }
  const usable = models.filter((m) => m.available !== false);
  const freeDefault = openRouterHasCredits === false || family === 'gemini' || family === 'zai' || family === 'mistral'
    ? (preferredOpenRouterFreeModel(models) || preferredAvailableModel(models, family))
    : preferredAvailableModel(models, family);
  const candidates = (requested ? [requested] : [freeDefault, ...testChatModelIds(usable.length ? usable : models)].filter((id, i, all): id is string => Boolean(id) && all.indexOf(id) === i)).slice(0, requested ? 1 : CONNECT_MAX_CHAT_ATTEMPTS);
  if (!candidates.length) {
    const fallback = freeDefault || preferredChatModelIds(usable.length ? usable : models)[0];
    if (listed && fallback) {
      return acceptUnverified(models, fallback, CONNECT_TIMEOUT_WARNING);
    }
    throw new Error(listed
      ? 'This key did not return any models. Enter the model name, then test again.'
      : 'This provider does not list its models. Enter the model name, then test again.');
  }
  let lastError: unknown;
  for (const candidate of candidates) {
    if (budgetSignal.aborted || leftover() < 80) break;
    try {
      await oneTokenChat(baseUrl, apiKey, candidate, attemptSignal(budgetSignal, Math.min(attemptMs, leftover())));
      if (!models.some((m) => m.id === candidate)) models = [{ id: candidate, displayName: candidate }, ...models];
      acc.models = models;
      return { models, model: candidate };
    } catch (error) {
      lastError = error;
      const status = httpStatus(error);
      const text = String((error as Error)?.message ?? error);
      if (isAuthFailure(status, text)) throw explainCustomConnectError(error);
      if (requested && !isTimeoutError(error)) throw explainCustomConnectError(error);
      if (isTimeoutError(error)) break; // don't queue another slow model
    }
  }
  const fallback = (requested && (!listed || models.some((m) => m.id === requested && m.available !== false)) ? requested : preferredOpenRouterFreeModel(models) || preferredChatModelIds(models.filter((m) => m.available !== false))[0] || candidates[0] || '');
  if (fallback && !isAuthFailure(httpStatus(lastError), String((lastError as Error)?.message ?? lastError ?? ''))) {
    return acceptUnverified(models, fallback, CONNECT_TIMEOUT_WARNING);
  }
  throw explainCustomConnectError(lastError || new Error('The connection test timed out. Try again, or pick a smaller model.'));
}

export class CustomOpenAIProvider implements ModelProvider {
  readonly name = 'custom';
  accountId?: string;
  constructor(private readonly baseUrl: string, private readonly apiKey: string, private readonly model: string, private readonly label = 'Custom model') {}

  async *stream(req: ModelRequest): AsyncIterable<any> {
    const { system, items } = extractSystem(req.input);
    const family = providerFamily({ baseUrl: this.baseUrl });
    const tools = functionTools(req.tools).map((tool) => {
      const raw = tool.parameters?.type ? tool.parameters : { type: 'object', properties: {}, ...tool.parameters };
      const parameters = family === 'cohere' ? sanitizeCohereSchema(raw) : raw;
      return { type: 'function', function: { name: tool.name, description: tool.description, parameters } };
    });
    const messages = [...(system ? [{ role: 'system', content: system }] : []), ...toOpenAIChatMessages(items)];
    let res: Response;
    try {
      res = await safeFetch(this.baseUrl, '/chat/completions', {
        method: 'POST',
        headers: headers(this.apiKey),
        body: JSON.stringify({ model: this.model, messages, tools: tools.length ? tools : undefined, stream: true, temperature: 0.7 }),
        signal: req.signal,
      });
    } catch (error) {
      if (req.signal.aborted) throw error;
      wrap(error, this.label);
    }
    if (this.accountId) ingestRateLimitHeaders(this.accountId, res.headers);
    if (!res.ok) wrap(errorFromHttp(res, await readJson(res), `${this.label} request failed.`), this.label);

    let text = '';
    const partial = new Map<number, { id: string; name: string; args: string }>();
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    try {
      for await (const ev of readSse(res)) {
        if (ev.error) wrap(new LlmHttpError(Number(ev.error.code) || 502, String(ev.error.message ?? 'Provider error')), this.label);
        if (ev.usage) {
          inputTokens = ev.usage.prompt_tokens ?? inputTokens;
          outputTokens = ev.usage.completion_tokens ?? outputTokens;
        }
        const delta = ev.choices?.[0]?.delta ?? {};
        if (typeof delta.content === 'string' && delta.content) {
          text += delta.content;
          yield { type: 'response.output_text.delta', delta: delta.content };
        }
        for (const call of delta.tool_calls ?? []) {
          const index = Number(call.index ?? partial.size);
          const cur = partial.get(index) ?? { id: '', name: '', args: '' };
          if (call.id) cur.id = String(call.id);
          if (call.function?.name) cur.name += String(call.function.name);
          if (call.function?.arguments) cur.args += String(call.function.arguments);
          partial.set(index, cur);
        }
      }
    } catch (error) {
      if (req.signal.aborted) throw error;
      wrap(error, this.label);
    }
    const calls = [...partial.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => ({ call_id: c.id || randomUUID(), name: c.name, arguments: c.args || '{}' })).filter((c) => c.name);
    yield completedResponse(text, calls, { input_tokens: inputTokens, output_tokens: outputTokens });
  }
}
