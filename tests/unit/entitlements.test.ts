import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-entitlements-tests-'));
Object.assign(process.env, {
  SESSION_SECRET: process.env.SESSION_SECRET || 'test-session-secret-entitlements',
  HOST: '127.0.0.1',
  DEV_LOGIN: '1',
  NODE_ENV: 'test',
  MODEL_PROVIDER: 'codex',
  DB_PATH: path.join(temp, 'test.db'),
  FILES_PATH: path.join(temp, 'files'),
  ASSISTANT_CODEX_HOME: path.join(temp, 'codex'),
});

const { LlmHttpError } = await import('../../server/src/providers/llm-http.js');
const { ProviderError } = await import('../../server/src/providers/types.js');
const {
  applyModelEntitlements,
  fetchPaidAccess,
  isCreditsOrPaymentError,
  isEntitlementDenial,
  isKnownPaidModel,
  isNonChatModel,
  isOpenRouterFreeModel,
  isZeroQuotaLimitError,
  isNoToolSupportError,
  parseLearnedDenials,
  entitlementDenialHint,
  HINT_NO_TOOLS,
  isZaiFreeModel,
  preferredAvailableModel,
  providerFamily,
  HINT_NOT_CHAT,
  HINT_NOT_ON_PLAN,
} = await import('../../server/src/providers/entitlements.js');
const { applyOpenRouterEntitlement } = await import('../../server/src/providers/custom-openai.js');
const { accountModels } = await import('../../server/src/providers/accounts.js');

test('providerFamily maps presets and OpenAI-compatible hosts, including future custom URLs', () => {
  assert.equal(providerFamily({ provider: 'groq', kind: 'custom' }), 'groq');
  assert.equal(providerFamily({ baseUrl: 'https://api.groq.com/openai/v1' }), 'groq');
  assert.equal(providerFamily({ baseUrl: 'https://api.deepseek.com' }), 'deepseek');
  assert.equal(providerFamily({ baseUrl: 'https://api.moonshot.ai/v1' }), 'kimi');
  assert.equal(providerFamily({ baseUrl: 'https://api.z.ai/api/paas/v4' }), 'zai');
  assert.equal(providerFamily({ baseUrl: 'https://integrate.api.nvidia.com/v1' }), 'nvidia');
  assert.equal(providerFamily({ baseUrl: 'https://openrouter.ai/api/v1' }), 'openrouter');
  assert.equal(providerFamily({ provider: 'cohere', kind: 'custom' }), 'cohere');
  assert.equal(providerFamily({ baseUrl: 'https://api.cohere.ai/compatibility/v1' }), 'cohere');
  assert.equal(providerFamily({ baseUrl: 'https://api.cohere.com/compatibility/v1' }), 'cohere');
  assert.equal(providerFamily({ provider: 'custom', baseUrl: 'https://example.com/v1' }), 'custom');
});

test('non-chat models are detected for whisper, tts, guards, embeddings and lyria', () => {
  assert.equal(isNonChatModel('whisper-large-v3'), true);
  assert.equal(isNonChatModel('canopylabs/orpheus-v1-english'), true);
  assert.equal(isNonChatModel('meta-llama/llama-prompt-guard-2-22m'), true);
  assert.equal(isNonChatModel('openai/gpt-oss-safeguard-20b'), true);
  assert.equal(isNonChatModel('google/lyria-3-pro-preview'), true);
  assert.equal(isNonChatModel('qwen/qwen3.8-27b'), false);
  assert.equal(isNonChatModel('kimi-k3'), false);
  assert.equal(isNonChatModel('embed-v5.0-pro'), true);
  assert.equal(isNonChatModel('rerank-v5.0-fast'), true);
  assert.equal(isNonChatModel('command-a-plus-05-2026'), false);
  assert.equal(isNonChatModel('command-a-translate-08-2025'), false);
});

test('Cohere trial lists dim embed and rerank models and prefers Command A+', () => {
  const models = applyModelEntitlements([
    { id: 'command-r7b-12-2024', displayName: 'Command R7B' },
    { id: 'command-a-plus-05-2026', displayName: 'Command A+' },
    { id: 'command-a-translate-08-2025', displayName: 'Command A Translate' },
    { id: 'embed-v5.0-pro', displayName: 'Embed v5 Pro' },
    { id: 'rerank-v5.0-fast', displayName: 'Rerank v5 Fast' },
  ], { family: 'cohere', connected: true, refreshAvailability: true });
  assert.equal(models.find((m) => m.id === 'command-a-plus-05-2026')?.available, true);
  assert.equal(models.find((m) => m.id === 'command-a-translate-08-2025')?.available, true);
  assert.equal(models.find((m) => m.id === 'embed-v5.0-pro')?.available, false);
  assert.equal(models.find((m) => m.id === 'embed-v5.0-pro')?.hint, HINT_NOT_CHAT);
  assert.equal(models.find((m) => m.id === 'rerank-v5.0-fast')?.available, false);
  assert.equal(models.find((m) => m.id === 'rerank-v5.0-fast')?.hint, HINT_NOT_CHAT);
  assert.equal(preferredAvailableModel(models, 'cohere'), 'command-a-plus-05-2026');
});

test('Groq lists dim inactive, non-chat and unlisted models, and leave usable chat models clickable', () => {
  const models = applyModelEntitlements([
    { id: 'qwen/qwen3.8-27b', displayName: 'Qwen', active: true },
    { id: 'allam-2-7b', displayName: 'Allam', active: true },
    { id: 'openai/gpt-oss-120b', displayName: 'GPT OSS 120B', active: false },
    { id: 'whisper-large-v3', displayName: 'Whisper', active: true },
    { id: 'stale-old-model', displayName: 'Gone' },
  ], {
    family: 'groq',
    connected: true,
    accessibleIds: new Set(['qwen/qwen3.8-27b', 'allam-2-7b', 'openai/gpt-oss-120b', 'whisper-large-v3']),
    refreshAvailability: true,
  });
  assert.equal(models.find((m) => m.id === 'qwen/qwen3.8-27b')?.available, true);
  assert.equal(models.find((m) => m.id === 'allam-2-7b')?.available, true);
  assert.equal(models.find((m) => m.id === 'openai/gpt-oss-120b')?.available, false);
  assert.equal(models.find((m) => m.id === 'openai/gpt-oss-120b')?.hint, HINT_NOT_ON_PLAN);
  assert.equal(models.find((m) => m.id === 'whisper-large-v3')?.available, false);
  assert.equal(models.find((m) => m.id === 'whisper-large-v3')?.hint, HINT_NOT_CHAT);
  assert.equal(models.find((m) => m.id === 'stale-old-model')?.available, false);
});

test('DeepSeek and Kimi dim every chat model when the balance is zero, and dim known pro models when the balance is unknown', () => {
  const deepseek = [
    { id: 'deepseek-flash', displayName: 'Flash' },
    { id: 'deepseek-v4-pro', displayName: 'Pro' },
  ];
  const empty = applyModelEntitlements(deepseek, { family: 'deepseek', hasPaidAccess: false, refreshAvailability: true });
  assert.equal(empty.every((m) => m.available === false), true);
  const funded = applyModelEntitlements(deepseek, { family: 'deepseek', hasPaidAccess: true, refreshAvailability: true });
  assert.equal(funded.find((m) => m.id === 'deepseek-flash')?.available, true);
  assert.equal(funded.find((m) => m.id === 'deepseek-v4-pro')?.available, true);
  const unknown = applyModelEntitlements(deepseek, { family: 'deepseek', hasPaidAccess: null, refreshAvailability: true });
  assert.equal(unknown.find((m) => m.id === 'deepseek-flash')?.available, true);
  assert.equal(unknown.find((m) => m.id === 'deepseek-v4-pro')?.available, false);

  const kimi = applyModelEntitlements([
    { id: 'kimi-k3', displayName: 'Kimi K3' },
    { id: 'kimi-k3.1-pro', displayName: 'Kimi K3.1 Pro' },
  ], { family: 'kimi', hasPaidAccess: false, refreshAvailability: true });
  assert.equal(kimi.every((m) => m.available === false), true);
  assert.equal(isKnownPaidModel('kimi', 'kimi-k3.1-pro'), true);
  assert.equal(isKnownPaidModel('deepseek', 'deepseek-v4-pro'), true);
});

test('Z.ai free-tier keeps glm flash models and dims the rest; coding-plan URL is treated as paid', async () => {
  assert.equal(isZaiFreeModel('glm-4.7-flash'), true);
  assert.equal(isZaiFreeModel('glm-4.6'), false);
  const models = applyModelEntitlements([
    { id: 'glm-4.7-flash', displayName: 'Flash' },
    { id: 'glm-4.7', displayName: 'GLM 4.7' },
  ], { family: 'zai', hasPaidAccess: false, refreshAvailability: true });
  assert.equal(models.find((m) => m.id === 'glm-4.7-flash')?.available, true);
  assert.equal(models.find((m) => m.id === 'glm-4.7')?.available, false);
  assert.equal(await fetchPaidAccess('zai', 'k', 'https://api.z.ai/api/paas/v4'), false);
  assert.equal(await fetchPaidAccess('zai', 'k', 'https://api.z.ai/api/coding/paas/v4'), true);
});

test('Gemini API-key entitlements keep Flash/Flash-Lite, dim Pro, and apply the learned-error cache', () => {
  const models = applyModelEntitlements([
    { id: 'gemini-3.5-flash-lite', displayName: '3.5 Flash-Lite' },
    { id: 'gemini-3.5-pro', displayName: '3.5 Pro' },
    { id: 'gemini-2.5-flash', displayName: '2.5 Flash' },
    { id: 'gemini-flash-latest', displayName: 'Flash latest' },
  ], {
    family: 'gemini',
    hasPaidAccess: false,
    learnedDenied: ['gemini-2.5-flash', 'gemini-flash-latest'],
    refreshAvailability: true,
  });
  assert.equal(models.find((m) => m.id === 'gemini-3.5-flash-lite')?.available, true);
  assert.equal(models.find((m) => m.id === 'gemini-3.5-pro')?.available, false);
  assert.equal(models.find((m) => m.id === 'gemini-3.5-pro')?.hint, HINT_NOT_ON_PLAN);
  assert.equal(models.find((m) => m.id === 'gemini-2.5-flash')?.available, false);
  assert.equal(models.find((m) => m.id === 'gemini-flash-latest')?.available, false);
  assert.equal(preferredAvailableModel(models, 'gemini'), 'gemini-3.5-flash-lite');
});

test('a disconnected account, including a legacy Gemini one, has every model dimmed', () => {
  const row = {
    provider: 'gemini',
    kind: 'gemini',
    state: 'disconnected',
    models_json: JSON.stringify([
      { id: 'gemini-3.5-flash-lite', displayName: 'Lite', available: true },
      { id: 'gemini-3.5-flash', displayName: 'Flash', available: true },
    ]),
    unavailable_models: '[]',
  } as any;
  const models = accountModels(row);
  assert.equal(models.length, 2);
  assert.ok(models.every((m: any) => m.available === false && m.hint === HINT_NOT_ON_PLAN));
});

test('learned denials stay dimmed at read time even before the next provider sync', () => {
  const row = {
    provider: 'groq',
    kind: 'custom',
    state: 'connected',
    models_json: JSON.stringify([
      { id: 'qwen/qwen3.8-27b', displayName: 'Qwen', available: true },
      { id: 'whisper-large-v3', displayName: 'Whisper', available: true },
    ]),
    unavailable_models: '["qwen/qwen3.8-27b"]',
  } as any;
  const models = accountModels(row);
  assert.equal(models.find((m: any) => m.id === 'qwen/qwen3.8-27b')?.available, false);
  assert.equal(models.find((m: any) => m.id === 'whisper-large-v3')?.available, false);
  assert.equal(models.find((m: any) => m.id === 'whisper-large-v3')?.hint, HINT_NOT_CHAT);
});

test('new OpenAI-compatible providers dim non-chat models and learned denials without any preset-specific code', () => {
  const models = applyModelEntitlements([
    { id: 'acme-chat', displayName: 'Chat' },
    { id: 'acme-embed', displayName: 'Embed' },
    { id: 'acme-paid', displayName: 'Paid' },
  ], {
    family: 'custom',
    connected: true,
    learnedDenied: ['acme-paid'],
    refreshAvailability: true,
  });
  assert.equal(models.find((m) => m.id === 'acme-chat')?.available, true);
  assert.equal(models.find((m) => m.id === 'acme-embed')?.hint, HINT_NOT_CHAT);
  assert.equal(models.find((m) => m.id === 'acme-paid')?.available, false);
});

test('OpenRouter entitlement still dims paid models and now marks non-chat :free models as not a chat model', () => {
  const listed = [
    { id: 'google/gemini-4-carbon', displayName: 'Carbon', pricing: { prompt: 1.5, completion: 7.5 } },
    { id: 'whisper-large-v3:free', displayName: 'Whisper', pricing: { prompt: 0, completion: 0 } },
    { id: 'google/gemma-4-31b-it:free', displayName: 'Gemma', pricing: { prompt: 0, completion: 0 } },
  ];
  const dimmed = applyOpenRouterEntitlement(listed, false);
  assert.equal(dimmed.find((m) => m.id === 'google/gemma-4-31b-it:free')?.available, true);
  assert.equal(dimmed.find((m) => m.id === 'google/gemini-4-carbon')?.available, false);
  assert.equal(dimmed.find((m) => m.id === 'whisper-large-v3:free')?.available, false);
  assert.equal(dimmed.find((m) => m.id === 'whisper-large-v3:free')?.hint, HINT_NOT_CHAT);
  assert.equal(isOpenRouterFreeModel('whisper-large-v3:free', { prompt: 0, completion: 0 }), true);
});

test('Gemini 429 with quota_limit 0 is an entitlement denial, not a short rate limit', () => {
  const body = {
    error: {
      code: 429,
      message: 'Resource exhausted',
      status: 'RESOURCE_EXHAUSTED',
      details: [{ metadata: { quota_limit: '0', quota_limit_value: '0' } }],
    },
  };
  const err = new LlmHttpError(429, 'Resource exhausted', body);
  assert.equal(isZeroQuotaLimitError(err), true);
  assert.equal(isEntitlementDenial(err), true);
  assert.equal(isZeroQuotaLimitError(new LlmHttpError(429, 'Resource exhausted', { error: { details: [{ metadata: { quota_limit: '15' } }] } })), false);
});

test('credits, model_not_found, and "needs credits" errors are learned; plain rate limits are not', () => {
  assert.equal(isEntitlementDenial(new ProviderError('model_unavailable', 'This model isn’t available for your account — pick another.')), true);
  assert.equal(isEntitlementDenial(new ProviderError('usage_limit', 'Groq needs credits for this model, or the free allowance is used up.')), true);
  assert.equal(isCreditsOrPaymentError(402, 'Insufficient Balance'), true);
  assert.equal(isEntitlementDenial(new LlmHttpError(404, 'model_not_found')), true);
  assert.equal(isEntitlementDenial(new ProviderError('usage_limit', 'Gemini free-tier quota was reached.')), false);
  assert.equal(isEntitlementDenial(new ProviderError('unavailable', 'Gemini is temporarily unavailable. Check the connection in Settings, then resume.')), false);
  assert.equal(isEntitlementDenial(new ProviderError('login_required', 'The API key was rejected.')), false);
});


test('Groq-style "tool calling is not supported" is learned as No tool support, not a temporary outage', () => {
  const err = new LlmHttpError(400, '`tool calling` is not supported with this model');
  assert.equal(isNoToolSupportError(err), true);
  assert.equal(isEntitlementDenial(err), true);
  assert.equal(entitlementDenialHint(err), HINT_NO_TOOLS);
  assert.equal(isNoToolSupportError(new LlmHttpError(429, 'Rate limit exceeded')), false);
  const models = applyModelEntitlements(
    [{ id: 'allam-2-7b', displayName: 'ALLaM-2-7b' }, { id: 'llama-3.3-70b-versatile', displayName: 'Llama 3.3' }],
    { family: 'groq', connected: true, hasPaidAccess: true, refreshAvailability: true, learnedDenied: parseLearnedDenials([{ id: 'allam-2-7b', hint: HINT_NO_TOOLS }]) },
  );
  assert.deepEqual(models.map((m) => [m.id, m.available, m.hint]), [['allam-2-7b', false, 'No tool support'], ['llama-3.3-70b-versatile', true, undefined]]);
  assert.deepEqual(parseLearnedDenials('["legacy-id", {"id":"allam-2-7b","hint":"No tool support"}]'), [{ id: 'legacy-id' }, { id: 'allam-2-7b', hint: 'No tool support' }]);
});
