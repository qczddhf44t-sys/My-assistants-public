import { db, now } from '../db.js';
import { encryptConnector, decryptConnector } from '../connector-crypto.js';
import { testAnthropicKey } from './anthropic.js';
import { testGeminiKey } from './gemini.js';
import { geminiFreeTierModels, isGeminiFreeTierModel, pickDefaultGeminiModel, type LlmModelOption } from './llm-models.js';
import { getPrivacySettings } from '../privacy-settings.js';
import { env } from '../env.js';
import { accountDefaultChatgptModel, cachedChatgptModels, chatgptModelAllowed } from './codex-models.js';
import { CUSTOM_LLM_PRESETS, sanitizeCustomModel, sanitizeDisplayName, testCustomKey, validateCustomBaseUrl } from './custom-openai.js';

export const LLM_PROVIDERS = ['chatgpt', 'antigravity', 'claude', 'gemini', 'custom'] as const;
export type LlmProviderId = (typeof LLM_PROVIDERS)[number];
export type LlmKeyProvider = 'claude' | 'gemini' | 'custom';

export function llmProviderLabel(id: LlmProviderId | string): string {
  return id === 'antigravity' ? 'Antigravity' : id === 'claude' ? 'Claude' : id === 'gemini' ? 'Gemini' : id === 'custom' ? 'Custom model' : 'ChatGPT';
}

export function isLlmProviderId(value: string): value is LlmProviderId {
  return (LLM_PROVIDERS as readonly string[]).includes(value);
}
export function isLlmKeyProvider(value: string): value is LlmKeyProvider {
  return value === 'claude' || value === 'gemini' || value === 'custom';
}

db.exec(`
CREATE TABLE IF NOT EXISTS llm_connectors (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  encrypted_config TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  models_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider)
);
`);

function addUserCol(col: string, ddl: string) {
  const cols = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE users ADD COLUMN ${col} ${ddl}`);
}
addUserCol('default_llm_provider', "TEXT NOT NULL DEFAULT 'chatgpt'");
addUserCol('default_llm_model', "TEXT NOT NULL DEFAULT ''");

interface StoredKey { apiKey: string; baseUrl?: string; displayName?: string }

export interface CustomConnectOptions { baseUrl?: unknown; displayName?: unknown }

function row(userId: string, provider: LlmKeyProvider) {
  return db.prepare('SELECT * FROM llm_connectors WHERE user_id=? AND provider=?').get(userId, provider) as any;
}

export function getLlmConnector(userId: string, provider: LlmKeyProvider): { apiKey: string; model: string; models: LlmModelOption[]; baseUrl?: string; displayName?: string } | null {
  const r = row(userId, provider);
  if (!r) return null;
  const { apiKey, baseUrl, displayName } = decryptConnector<StoredKey>(r.encrypted_config);
  if (!apiKey) return null;
  let models: LlmModelOption[] = [];
  try { models = JSON.parse(r.models_json) as LlmModelOption[]; } catch { models = []; }
  if (provider === 'gemini') {
    const presented = presentGemini(models, r.model || null);
    return { apiKey, model: presented.model || '', models: presented.models };
  }
  if (provider === 'custom') return { apiKey, model: r.model, models, baseUrl, displayName };
  return { apiKey, model: r.model, models };
}

function presentGemini(models: LlmModelOption[], current: string | null) {
  const free = geminiFreeTierModels(models);
  const model = current && isGeminiFreeTierModel(current) && free.some((m) => m.id === current) ? current : pickDefaultGeminiModel(free);
  return { models: free, model: model || null };
}

export function llmPublicStatus(userId: string, provider: LlmKeyProvider) {
  const r = row(userId, provider);
  if (!r) return { connected: false, model: null as string | null, models: [] as LlmModelOption[] };
  let models: LlmModelOption[] = [];
  try { models = JSON.parse(r.models_json) as LlmModelOption[]; } catch { models = []; }
  if (provider === 'gemini') {
    const presented = presentGemini(models, r.model || null);
    if (presented.model && presented.model !== r.model) {
      db.prepare('UPDATE llm_connectors SET model=?, models_json=?, updated_at=? WHERE user_id=? AND provider=?')
        .run(presented.model, JSON.stringify(presented.models), now(), userId, provider);
    }
    return { connected: true, model: presented.model, models: presented.models };
  }
  if (provider === 'custom') {
    // Base URL and display name are not secret; the API key never leaves the server.
    const { baseUrl, displayName } = decryptConnector<StoredKey>(r.encrypted_config);
    return { connected: true, model: r.model || null, models, baseUrl: baseUrl ?? null, displayName: displayName ?? null };
  }
  return { connected: true, model: r.model || null, models };
}

export function getUserLlmDefaults(userId: string): { provider: LlmProviderId; model: string } {
  const u = db.prepare('SELECT default_llm_provider, default_llm_model FROM users WHERE id=?').get(userId) as any;
  const provider = isLlmProviderId(u?.default_llm_provider) ? u.default_llm_provider : 'chatgpt';
  return { provider, model: String(u?.default_llm_model ?? '') };
}

export function setUserLlmDefaults(userId: string, provider: LlmProviderId, model = ''): { provider: LlmProviderId; model: string } {
  if (provider === 'gemini' && model && !isGeminiFreeTierModel(model)) {
    throw new Error('Only free-tier Gemini Flash and Flash-Lite models can be selected.');
  }
  if (provider === 'chatgpt' && model && !chatgptModelAllowed(model)) throw new Error('Choose a GPT model listed for your ChatGPT account.');
  db.prepare('UPDATE users SET default_llm_provider=?, default_llm_model=? WHERE id=?').run(provider, model, userId);
  return getUserLlmDefaults(userId);
}

function sanitizeKey(value: unknown): string {
  const key = String(value ?? '').trim();
  if (key.length < 20 || key.length > 4096) throw new Error('Paste a complete API key.');
  if (/\s/.test(key)) throw new Error('The API key should not contain spaces.');
  return key;
}

function sanitizeCustomKey(value: unknown): string {
  const key = String(value ?? '').trim();
  if (key.length < 8 || key.length > 4096) throw new Error('Paste a complete API key.');
  if (/\s/.test(key)) throw new Error('The API key should not contain spaces.');
  return key;
}

export async function connectLlmProvider(userId: string, provider: LlmKeyProvider, apiKeyRaw: unknown, preferredModel?: string, custom: CustomConnectOptions = {}) {
  if (provider === 'custom') return connectCustomProvider(userId, apiKeyRaw, preferredModel, custom);
  const apiKey = sanitizeKey(apiKeyRaw);
  const tested = provider === 'claude' ? await testAnthropicKey(apiKey) : await testGeminiKey(apiKey);
  const allowed = new Set(tested.models.map((m) => m.id));
  const model = preferredModel && allowed.has(preferredModel) ? preferredModel : tested.model;
  const payload = encryptConnector({ apiKey } satisfies StoredKey);
  const t = now();
  db.prepare(`
    INSERT INTO llm_connectors(user_id,provider,encrypted_config,model,models_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(user_id,provider) DO UPDATE SET encrypted_config=excluded.encrypted_config, model=excluded.model, models_json=excluded.models_json, updated_at=excluded.updated_at
  `).run(userId, provider, payload, model, JSON.stringify(tested.models), t, t);
  return llmPublicStatus(userId, provider);
}

function saveConnector(userId: string, provider: LlmKeyProvider, stored: StoredKey, model: string, models: LlmModelOption[]) {
  const t = now();
  db.prepare(`
    INSERT INTO llm_connectors(user_id,provider,encrypted_config,model,models_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(user_id,provider) DO UPDATE SET encrypted_config=excluded.encrypted_config, model=excluded.model, models_json=excluded.models_json, updated_at=excluded.updated_at
  `).run(userId, provider, encryptConnector(stored), model, JSON.stringify(models), t, t);
}

async function connectCustomProvider(userId: string, apiKeyRaw: unknown, modelRaw: unknown, custom: CustomConnectOptions) {
  const existing = getLlmConnector(userId, 'custom');
  const baseUrl = await validateCustomBaseUrl(custom.baseUrl ?? existing?.baseUrl);
  const keyGiven = apiKeyRaw != null && String(apiKeyRaw).trim() !== '';
  // Reusing the stored key is only allowed for the same endpoint, so a key can never be sent to a new host by editing the URL.
  if (!keyGiven && (!existing || existing.baseUrl !== baseUrl)) throw new Error('Paste a complete API key.');
  const apiKey = keyGiven ? sanitizeCustomKey(apiKeyRaw) : existing!.apiKey;
  const model = sanitizeCustomModel(modelRaw ?? existing?.model);
  const displayName = sanitizeDisplayName(custom.displayName ?? existing?.displayName, baseUrl);
  const tested = await testCustomKey(baseUrl, apiKey, model);
  saveConnector(userId, 'custom', { apiKey, baseUrl, displayName }, tested.model, tested.models);
  return llmPublicStatus(userId, 'custom');
}

export async function testStoredLlmProvider(userId: string, provider: LlmKeyProvider, apiKeyRaw?: unknown, custom: CustomConnectOptions & { model?: unknown } = {}) {
  if (provider === 'custom') {
    const existing = getLlmConnector(userId, 'custom');
    const keyGiven = apiKeyRaw != null && String(apiKeyRaw).trim() !== '';
    const baseUrl = await validateCustomBaseUrl(custom.baseUrl ?? existing?.baseUrl);
    if (!keyGiven && (!existing || existing.baseUrl !== baseUrl)) throw new Error('Connect the custom provider first, or paste a key to test.');
    const apiKey = keyGiven ? sanitizeCustomKey(apiKeyRaw) : existing!.apiKey;
    const modelInput = String(custom.model ?? '').trim() || existing?.model || '';
    const tested = await testCustomKey(baseUrl, apiKey, modelInput ? sanitizeCustomModel(modelInput) : undefined);
    if (existing && !keyGiven) {
      db.prepare('UPDATE llm_connectors SET models_json=?, updated_at=? WHERE user_id=? AND provider=?').run(JSON.stringify(tested.models), now(), userId, 'custom');
    }
    return { ok: true, models: tested.models, model: tested.model };
  }
  const apiKey = apiKeyRaw != null && String(apiKeyRaw).trim() ? sanitizeKey(apiKeyRaw) : getLlmConnector(userId, provider)?.apiKey;
  if (!apiKey) throw new Error(`Connect ${llmProviderLabel(provider)} first, or paste a key to test.`);
  const tested = provider === 'claude' ? await testAnthropicKey(apiKey) : await testGeminiKey(apiKey);
  const existing = row(userId, provider);
  if (existing && apiKeyRaw == null) {
    const allowed = new Set(tested.models.map((m) => m.id));
    const model = allowed.has(existing.model) ? existing.model : tested.model;
    db.prepare('UPDATE llm_connectors SET model=?, models_json=?, updated_at=? WHERE user_id=? AND provider=?').run(model, JSON.stringify(tested.models), now(), userId, provider);
  }
  return { ok: true, models: tested.models, model: tested.model };
}

export function setLlmProviderModel(userId: string, provider: LlmKeyProvider, model: string) {
  const r = row(userId, provider);
  if (!r) throw new Error(`${llmProviderLabel(provider)} is not connected.`);
  if (provider === 'custom') {
    const clean = sanitizeCustomModel(model);
    db.prepare('UPDATE llm_connectors SET model=?, updated_at=? WHERE user_id=? AND provider=?').run(clean, now(), userId, provider);
    return llmPublicStatus(userId, provider);
  }
  let models: LlmModelOption[] = [];
  try { models = JSON.parse(r.models_json) as LlmModelOption[]; } catch { models = []; }
  if (provider === 'gemini') {
    models = geminiFreeTierModels(models);
    if (!isGeminiFreeTierModel(model)) throw new Error('Only free-tier Gemini Flash and Flash-Lite models can be selected.');
  }
  if (models.length && !models.some((m) => m.id === model || m.id === model.replace(/^models\//, ''))) throw new Error('Choose a model from the list returned for this key.');
  db.prepare('UPDATE llm_connectors SET model=?, updated_at=? WHERE user_id=? AND provider=?').run(model.replace(/^models\//, ''), now(), userId, provider);
  return llmPublicStatus(userId, provider);
}

export function disconnectLlmProvider(userId: string, provider: LlmKeyProvider) {
  db.prepare('DELETE FROM llm_connectors WHERE user_id=? AND provider=?').run(userId, provider);
  const defaults = getUserLlmDefaults(userId);
  if (defaults.provider === provider) setUserLlmDefaults(userId, 'chatgpt', '');
}

export function llmStatusForUser(userId: string) {
  const defaults = getUserLlmDefaults(userId);
  const privacy = getPrivacySettings(userId);
  const defaultProvider = defaults.provider;
  const gpt = cachedChatgptModels();
  const chatgptModel = env.codexModel && gpt.models.some((m) => m.id === env.codexModel) ? env.codexModel : (env.codexModel && !gpt.models.length ? env.codexModel : accountDefaultChatgptModel(gpt.models));
  const defaultModel = defaults.model || (defaultProvider === 'chatgpt' ? chatgptModel : null) || null;
  return {
    chatgpt: {
      connected: gpt.connected,
      model: chatgptModel,
      models: gpt.models,
      selectable: true,
      label: 'Free with your ChatGPT account',
      billingNote: 'These are the GPT models your ChatGPT sign-in offers through Codex. They use your plan’s included limits — no API key and no usage billing. The “Fast” priority tier is never used.',
    },
    claude: {
      ...llmPublicStatus(userId, 'claude'),
      // Always visible and connectable. Opt-in: Claude is only used after a key is saved AND it is selected.
      selectable: true,
      label: 'Paid, usage-billed — not free',
    },
    gemini: {
      ...llmPublicStatus(userId, 'gemini'),
      selectable: true,
      label: 'Free tier (Google AI Studio)',
      billingNote: 'Google AI Studio keys include a free tier. Enabling billing on the Google Cloud project that owns this key would make usage paid.',
    },
    custom: {
      ...llmPublicStatus(userId, 'custom'),
      selectable: true,
      label: 'Your own key (OpenAI-compatible)',
      billingNote: 'Pick a provider with a free tier (Groq, OpenRouter “:free” models, Google AI Studio, Mistral free tier) and keep billing off on that account. If it hits a limit (429) or errors, the app falls back to ChatGPT.',
      presets: CUSTOM_LLM_PRESETS,
    },
    defaultProvider,
    defaultModel,
    showPaidProviders: privacy.showPaidProviders,
  };
}
