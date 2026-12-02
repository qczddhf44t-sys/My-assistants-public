import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import {
  connectLlmProvider,
  disconnectLlmProvider,
  isLlmKeyProvider,
  isLlmProviderId,
  llmPublicStatus,
  llmProviderLabel,
  llmStatusForUser,
  setLlmProviderModel,
  setUserLlmDefaults,
  testStoredLlmProvider,
} from './providers/llm-connect.js';
import { LlmHttpError } from './providers/llm-http.js';
import { ProviderError } from './providers/types.js';
import { hub } from './lib/hub.js';
import { loadChatgptModels } from './providers/codex-models.js';
import { consumeCodexUsageRefresh, usageForUser } from './llm-usage.js';

// Chats that inherit the global default show its label in the header, so refresh the roster when it changes.
const refreshChats = (userId: string) => hub.emit(userId, { type: 'roster' });

export const llmApi = new Hono<AuthVars>();
llmApi.use('/*', requireUser);

function fail(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : fallback;
  const status = error instanceof LlmHttpError ? (error.status === 401 || error.status === 403 ? 400 : 502)
    : error instanceof ProviderError ? (error.code === 'login_required' ? 400 : 502)
    : /paste a complete|should not contain|choose a model|not connected|base url|model name|blocked|could not find|does not list|did not return|connect the custom/i.test(message) ? 400
    : 502;
  return { error: message, status: status as 400 | 502 };
}


llmApi.get('/status', async (c) => { await loadChatgptModels(); return c.json(llmStatusForUser(c.get('user').id)); });

// Usage remaining per AI account (ChatGPT via Codex rate limits, Gemini via Code Assist quota or a labelled estimate). Cached ~60s unless ?refresh=1.
llmApi.get('/usage', async (c) => {
  const force = c.req.query('refresh') === '1' || c.req.query('force') === '1';
  return c.json(await usageForUser(c.get('user').id, force));
});

llmApi.post('/usage/refresh', async (c) => c.json(await usageForUser(c.get('user').id, true)));

llmApi.post('/usage/reset', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { accountId?: unknown; creditId?: unknown };
  try {
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : undefined;
    const creditId = typeof body.creditId === 'string' ? body.creditId.trim() : undefined;
    return c.json(await consumeCodexUsageRefresh(c.get('user').id, accountId, creditId));
  } catch (error) {
    const { error: message, status } = fail(error, 'Could not use usage refresh credit.');
    return c.json({ error: message }, status);
  }
});

llmApi.put('/default', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { provider?: unknown; model?: unknown };
  const provider = String(body.provider ?? '');
  if (!isLlmProviderId(provider)) return c.json({ error: 'Choose ChatGPT, Gemini, Claude or your custom model as the default.' }, 400);
  if (isLlmKeyProvider(provider) && !llmPublicStatus(c.get('user').id, provider).connected) {
    return c.json({ error: `Connect ${llmProviderLabel(provider)} before making it the default.` }, 409);
  }
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (provider === 'chatgpt' && model) await loadChatgptModels();
  let defaults;
  try { defaults = setUserLlmDefaults(c.get('user').id, provider, model); }
  catch (error) { return c.json({ error: (error as Error).message }, 400); }
  refreshChats(c.get('user').id);
  return c.json({ ...llmStatusForUser(c.get('user').id), defaultProvider: defaults.provider, defaultModel: defaults.model || null });
});

llmApi.post('/:provider/connect', async (c) => {
  const provider = c.req.param('provider');
  if (!isLlmKeyProvider(provider)) return c.json({ error: 'Unknown AI provider.' }, 404);
  const body = await c.req.json().catch(() => ({})) as { apiKey?: unknown; model?: unknown; baseUrl?: unknown; displayName?: unknown };
  try {
    const status = await connectLlmProvider(c.get('user').id, provider, body.apiKey, typeof body.model === 'string' ? body.model : undefined, { baseUrl: body.baseUrl, displayName: body.displayName });
    refreshChats(c.get('user').id);
    return c.json(status);
  } catch (error) {
    const { error: message, status } = fail(error, 'Could not connect this key.');
    return c.json({ error: message }, status);
  }
});

llmApi.post('/:provider/test', async (c) => {
  const provider = c.req.param('provider');
  if (!isLlmKeyProvider(provider)) return c.json({ error: 'Unknown AI provider.' }, 404);
  const body = await c.req.json().catch(() => ({})) as { apiKey?: unknown; baseUrl?: unknown; model?: unknown };
  try {
    return c.json(await testStoredLlmProvider(c.get('user').id, provider, body.apiKey, { baseUrl: body.baseUrl, model: body.model }));
  } catch (error) {
    const { error: message, status } = fail(error, 'The test request failed.');
    return c.json({ error: message }, status);
  }
});

llmApi.put('/:provider/model', async (c) => {
  const provider = c.req.param('provider');
  if (!isLlmKeyProvider(provider)) return c.json({ error: 'Unknown AI provider.' }, 404);
  const { model } = await c.req.json().catch(() => ({})) as { model?: unknown };
  if (typeof model !== 'string' || !model.trim()) return c.json({ error: 'Choose a model from the list.' }, 400);
  try { const status = setLlmProviderModel(c.get('user').id, provider, model.trim()); refreshChats(c.get('user').id); return c.json(status); }
  catch (error) { return c.json({ error: (error as Error).message }, 409); }
});

llmApi.delete('/:provider', (c) => {
  const provider = c.req.param('provider');
  if (!isLlmKeyProvider(provider)) return c.json({ error: 'Unknown AI provider.' }, 404);
  disconnectLlmProvider(c.get('user').id, provider);
  refreshChats(c.get('user').id);
  return c.json({ ok: true, ...llmStatusForUser(c.get('user').id) });
});
