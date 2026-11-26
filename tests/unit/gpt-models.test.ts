import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-gpt-tests-'));
Object.assign(process.env, { SESSION_SECRET: 'test-session-secret-gpt', HOST: '127.0.0.1', DEV_LOGIN: '1', NODE_ENV: 'test', MODEL_PROVIDER: 'codex', DB_PATH: path.join(temp, 'test.db'), FILES_PATH: path.join(temp, 'files'), ASSISTANT_CODEX_HOME: path.join(temp, 'codex') });

const { chatgptModelOptions, chatgptModelAllowed, accountDefaultChatgptModel, setChatgptModelCache } = await import('../../server/src/providers/codex-models.js');
const { validateChatModel, ChatModelError } = await import('../../server/src/chat-model.js');
const { resolveModelProvider, CodexProvider } = await import('../../server/src/providers/model.js');
const { chatModelOptions } = await import('../../web/src/lib/chatModels.js');

// Shape of the Codex app-server `model/list` reply for a ChatGPT sign-in.
const codexList = [
  { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', hidden: false, upgrade: null, isDefault: true },
  { id: 'gpt-6-astra', model: 'gpt-6-astra', displayName: 'GPT-6-Astra', hidden: false, upgrade: null, isDefault: false },
  { id: 'gpt-reserve', model: 'gpt-reserve', displayName: 'GPT-Reserve', hidden: true, upgrade: null },
  { id: 'gpt-7-pro', model: 'gpt-7-pro', displayName: 'GPT-7 Pro', hidden: false, upgrade: { model: 'pro-plan' } },
  { id: 'gpt-6-luna', model: 'gpt-6-luna', displayName: 'GPT-6-Luna', hidden: false, upgrade: null },
  { id: 'gpt-6-luna', model: 'gpt-6-luna', displayName: 'dup', hidden: false },
  { id: 'bad id; rm', model: 'bad id; rm', displayName: 'bad', hidden: false },
];

test('GPT list keeps plan models selectable and leaves upgrade models visible but unusable', () => {
  const opts = chatgptModelOptions(codexList);
  assert.deepEqual(opts.map((m) => m.id), ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-7-pro', 'gpt-6-luna']);
  assert.equal(opts.find((m) => m.id === 'gpt-7-pro')?.available, false);
  assert.equal(opts.find((m) => m.id === 'gpt-7-pro')?.hint, 'Not on your plan');
  assert.equal(opts.find((m) => m.id === 'gpt-6.1-sol')?.available, undefined);
  assert.equal(accountDefaultChatgptModel(opts), 'gpt-6.1-sol');
  assert.deepEqual(chatgptModelOptions(null), []);
});

test('GPT model validation follows the cached Codex list', () => {
  setChatgptModelCache(null);
  assert.equal(chatgptModelAllowed('gpt-6-astra'), true, 'unknown list accepts a well-formed id');
  assert.equal(chatgptModelAllowed('bad id'), false);
  setChatgptModelCache({ connected: true, models: codexList });
  assert.equal(chatgptModelAllowed('gpt-6-astra'), true);
  assert.equal(chatgptModelAllowed('gpt-reserve'), false, 'hidden models are not offered');
  assert.equal(chatgptModelAllowed('gpt-7-pro'), false, 'upgrade-only models are not offered');
  assert.equal(chatgptModelAllowed('gpt-4o'), false);
});

test('per-chat ChatGPT choice stores a listed GPT model and rejects others', () => {
  setChatgptModelCache({ connected: true, models: codexList });
  assert.deepEqual(validateChatModel('u-test', 'chatgpt', ''), { provider: 'chatgpt', model: '' });
  assert.deepEqual(validateChatModel('u-test', 'ChatGPT', 'gpt-6-luna'), { provider: 'chatgpt', model: 'gpt-6-luna' });
  assert.throws(() => validateChatModel('u-test', 'chatgpt', 'gpt-7-pro'), (e: unknown) => e instanceof ChatModelError && e.status === 400);
});

test('the chosen GPT model reaches the Codex provider; empty falls back to the Settings model', () => {
  const pinned = resolveModelProvider('u-test', { llm_provider: 'chatgpt', llm_model: 'gpt-6-astra' });
  assert.equal(pinned.source, 'chatgpt');
  assert.equal(pinned.model, 'gpt-6-astra');
  assert.ok(pinned.provider instanceof CodexProvider);
  assert.equal((pinned.provider as InstanceType<typeof CodexProvider>).model, 'gpt-6-astra');
  const inherited = resolveModelProvider('u-test', {});
  assert.equal(inherited.source, 'chatgpt');
  assert.equal((inherited.provider as InstanceType<typeof CodexProvider>).model ?? null, null);
});

test('per-chat picker lists every GPT model from the account next to Gemini', () => {
  const status = {
    chatgpt: { connected: true, model: 'gpt-6.1-sol', models: chatgptModelOptions(codexList) },
    claude: { connected: false, model: null, models: [] },
    gemini: { connected: true, model: 'gemini-2.5-flash', models: [{ id: 'gemini-2.5-flash', displayName: 'Flash' }] },
    defaultProvider: 'chatgpt', defaultModel: 'gpt-6.1-sol', showPaidProviders: false,
  };
  const opts = chatModelOptions(status);
  assert.deepEqual(opts.map((o) => o.key), ['default', 'chatgpt::', 'chatgpt::gpt-6.1-sol', 'chatgpt::gpt-6-astra', 'chatgpt::gpt-7-pro', 'chatgpt::gpt-6-luna', 'gemini::gemini-2.5-flash']);
  assert.match(opts[0].label, /ChatGPT · gpt-6\.1-sol/);
  assert.equal(opts.find((o) => o.key === 'chatgpt::gpt-6-astra')!.label, 'ChatGPT — GPT-6-Astra');
  assert.equal(opts.some((o) => o.paid), false);
});
