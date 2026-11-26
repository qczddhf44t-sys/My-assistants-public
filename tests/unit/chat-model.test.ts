import test from 'node:test';
import assert from 'node:assert/strict';

const { chatModelOptions, chatModelKey } = await import('../../web/src/lib/chatModels.js');

const base = {
  claude: { connected: false, model: null, models: [] },
  gemini: { connected: false, model: null, models: [] },
  custom: { connected: false, model: null, models: [] },
  defaultProvider: 'chatgpt',
  defaultModel: null,
  showPaidProviders: false,
};

test('per-chat picker offers ChatGPT without Default (global) or paid providers by default', () => {
  const opts = chatModelOptions(base);
  assert.deepEqual(opts.map((o) => o.key), ['chatgpt::']);
  assert.equal(opts.some((o) => o.key === 'default'), false);
  assert.equal(opts.some((o) => o.paid), false);
});

test('per-chat picker lists connected free models; Claude needs a key and Show paid providers', () => {
  const status = {
    ...base,
    defaultProvider: 'gemini', defaultModel: 'gemini-2.5-flash',
    gemini: { connected: true, model: 'gemini-2.5-flash', models: [{ id: 'gemini-2.5-flash', displayName: 'Flash' }, { id: 'gemini-2.5-flash-lite', displayName: 'Flash-Lite' }] },
    custom: { connected: true, model: 'llama-3.3-70b-versatile', models: [], displayName: 'Groq' },
    claude: { connected: true, model: 'claude-sonnet-4-5', models: [{ id: 'claude-sonnet-4-5', displayName: 'Sonnet' }] },
  };
  const free = chatModelOptions(status);
  assert.deepEqual(free.map((o) => o.key), ['chatgpt::', 'gemini::gemini-2.5-flash', 'gemini::gemini-2.5-flash-lite', 'custom::llama-3.3-70b-versatile']);
  const paid = chatModelOptions({ ...status, showPaidProviders: true });
  assert.equal(paid.at(-1)!.key, 'claude::claude-sonnet-4-5');
  assert.equal(paid.at(-1)!.paid, true);
  // A chat already pinned to Claude keeps showing it so the user can see and change it.
  assert.ok(chatModelOptions(status, { provider: 'claude', model: 'claude-sonnet-4-5' }).some((o) => o.key === 'claude::claude-sonnet-4-5'));
  assert.equal(chatModelKey('', ''), 'default');
  assert.equal(chatModelKey('gemini', 'gemini-2.5-flash'), 'gemini::gemini-2.5-flash');
});
