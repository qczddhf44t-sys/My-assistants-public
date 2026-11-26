// GPT models available through the user's own ChatGPT (Codex) sign-in. The list always comes from the
// official Codex app-server `model/list` for the connected account — never a hard-coded, paid API model list.
import type { LlmModelOption } from './llm-models.js';

export interface ChatgptModelOption extends LlmModelOption { isDefault?: boolean; description?: string; available?: boolean; hint?: string }

const MODEL_ID = /^[a-z0-9][a-z0-9._:-]{0,79}$/i;
export const isChatgptModelId = (id: string) => MODEL_ID.test(id);

const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function codexReasoningEffort(models: unknown, model: string | undefined, requested = 'medium'): string | undefined {
  const list = Array.isArray(models) ? models : [];
  const option = model ? list.find((entry) => entry?.id === model || entry?.model === model) : list.find((entry) => entry?.isDefault);
  if (!Array.isArray(option?.supportedReasoningEfforts)) return undefined;
  const supported = new Set(option.supportedReasoningEfforts.map((entry: { reasoningEffort?: string } | null) => entry?.reasoningEffort));
  const index = REASONING_LEVELS.indexOf(requested);
  if (index < 0) return undefined;
  return REASONING_LEVELS.slice(0, index + 1).reverse().find((level) => supported.has(level))
    ?? REASONING_LEVELS.slice(index + 1).find((level) => supported.has(level));
}

/**
 * Keep only models the account can use as-is: not hidden (internal/review helpers) and not behind an
 * upgrade prompt (which would mean a higher paid plan). Order follows Codex, de-duplicated.
 */
export function chatgptModelOptions(raw: unknown): ChatgptModelOption[] {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const out: ChatgptModelOption[] = [];
  for (const m of list as any[]) {
    const id = String(m?.model ?? m?.id ?? '').trim();
    // Skip hidden internal helpers; keep upgrade/plan-gated models visible but unselectable.
    if (!id || !isChatgptModelId(id) || m?.hidden || seen.has(id)) continue;
    seen.add(id);
    const onPlan = !m?.upgrade && !m?.upgradeInfo;
    out.push({
      id,
      displayName: String(m?.displayName || id),
      ...(m?.isDefault && onPlan ? { isDefault: true } : {}),
      ...(m?.description ? { description: String(m.description) } : {}),
      ...(onPlan ? {} : { available: false, hint: 'Not on your plan' }),
    });
  }
  return out;
}

export const accountDefaultChatgptModel = (models: ChatgptModelOption[]) => models.find((m) => m.isDefault && m.available !== false)?.id ?? models.find((m) => m.available !== false)?.id ?? models[0]?.id ?? null;

interface Cache { connected: boolean; models: ChatgptModelOption[]; at: number }
let cache: Cache = { connected: false, models: [], at: 0 };
let inflight: Promise<Cache> | undefined;
const TTL = 5 * 60_000;

/** Test hook and post-login/logout reset. */
export function setChatgptModelCache(next: { connected: boolean; models: unknown } | null) {
  cache = next ? { connected: next.connected, models: chatgptModelOptions(next.models), at: Date.now() } : { connected: false, models: [], at: 0 };
}
export const cachedChatgptModels = () => cache;

/** Refresh from Codex (cached for 5 minutes). Never throws: a Codex outage just leaves the last known list. */
export async function loadChatgptModels(force = false): Promise<Cache> {
  if (process.env.NODE_ENV === 'test') return cache;
  // Not signed in yet: re-check soon so the list appears right after ChatGPT login.
  if (!force && cache.at && Date.now() - cache.at < (cache.connected ? TTL : 15_000)) return cache;
  inflight ??= (async () => {
    try {
      const { codex } = await import('./codex.js');
      const status: any = await Promise.race([codex.status(), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000))]);
      cache = { connected: status?.account?.type === 'chatgpt', models: chatgptModelOptions(status?.models), at: Date.now() };
    } catch { /* keep last known */ }
    return cache;
  })().finally(() => { inflight = undefined; });
  return inflight;
}

/** Sync check used by validators. Unknown list (Codex not reachable yet) → accept a well-formed id; the run falls back if Codex rejects it. */
export function chatgptModelAllowed(id: string): boolean {
  if (!isChatgptModelId(id)) return false;
  return !cache.models.length || cache.models.some((m) => m.id === id && m.available !== false);
}
