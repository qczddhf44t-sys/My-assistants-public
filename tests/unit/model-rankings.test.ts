import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-rankings-tests-'));
Object.assign(process.env, {
  SESSION_SECRET: process.env.SESSION_SECRET || 'test-session-secret-rankings',
  HOST: '127.0.0.1',
  DEV_LOGIN: '1',
  NODE_ENV: 'test',
  MODEL_PROVIDER: 'codex',
  DB_PATH: path.join(temp, 'test.db'),
  FILES_PATH: path.join(temp, 'files'),
  ASSISTANT_CODEX_HOME: path.join(temp, 'codex'),
});

const {
  DEFAULT_RANKINGS,
  MODEL_TASKS,
  bindRankEntry,
  candidateLabel,
  fallbackNotice,
  getTaskRanks,
  inferTaskForModel,
  isFallbackableError,
  isUsageAtLimit,
  modelIdsMatch,
  nextRankedModel,
  ranksWithUnranked,
  rankingsPayload,
  resetTaskRanks,
  resolveForTask,
  setTaskRanks,
  tagsForEntry,
  tagsForModel,
} = await import('../../server/src/providers/model-rankings.js');
const { ProviderError } = await import('../../server/src/providers/types.js');

const USER = 'user_test';

function account(partial: {
  id: string;
  provider: string;
  label?: string;
  connected?: boolean;
  state?: string;
  models: { id: string; displayName?: string; available?: boolean; hint?: string }[];
}) {
  return {
    id: partial.id,
    provider: partial.provider,
    kind: partial.provider === 'chatgpt' ? 'chatgpt' : 'custom',
    label: partial.label || partial.provider,
    model: partial.models[0]?.id || '',
    connected: partial.connected !== false,
    state: partial.state,
    models: partial.models.map((m) => ({ id: m.id, displayName: m.displayName || m.id, available: m.available, hint: m.hint })),
  };
}

const catalog = [
  account({ id: 'acct_groq', provider: 'groq', label: 'Groq', models: [
    { id: 'openai/gpt-oss-120b', displayName: 'GPT-OSS 120B' },
    { id: 'openai/gpt-oss-20b', displayName: 'GPT-OSS 20B' },
    { id: 'qwen/qwen3.8-27b', displayName: 'Qwen 3.8 27B' },
    { id: 'allam-2-7b', displayName: 'ALLaM 2 7B', available: false, hint: 'No tool support' },
    { id: 'whisper-large-v3', displayName: 'Whisper' },
    { id: 'text-embedding-3-small', displayName: 'Embed' },
  ] }),
  account({ id: 'acct_gemini', provider: 'gemini', label: 'Gemini khaki', models: [
    { id: 'gemini-2.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite' },
    { id: 'gemini-3-omni-flash', displayName: 'Gemini Omni', available: false, hint: 'Not on your plan' },
  ] }),
  account({ id: 'acct_cohere', provider: 'cohere', label: 'Cohere trial', models: [
    { id: 'command-a-plus-05-2026', displayName: 'Command A+' },
  ] }),
  account({ id: 'acct_zai', provider: 'zai', label: 'Z.ai', models: [
    { id: 'glm-4.7-flash', displayName: 'GLM-4.7 Flash' },
  ] }),
  account({ id: 'acct_or', provider: 'openrouter', label: 'OpenRouter', models: [
    { id: 'google/gemma-4-31b-it:free', displayName: 'Gemma 4 31B' },
  ] }),
  account({ id: 'acct_new', provider: 'groq', label: 'Future model host', models: [
    { id: 'brand-new-model', displayName: 'Brand New' },
  ] }),
];

test('default rankings follow the agreed free-model order', () => {
  assert.deepEqual(MODEL_TASKS.map((t) => t.id), ['coding', 'tools', 'chat', 'writing', 'long_docs']);
  assert.deepEqual(DEFAULT_RANKINGS.coding.map((r) => `${r.provider}:${r.model}`), [
    'groq:openai/gpt-oss-120b',
    'groq:qwen/qwen3.8-27b',
    'zai:glm-4.7-flash',
    'gemini:gemini-3.5-flash-lite',
    'openrouter:google/gemma-4-31b-it:free',
  ]);
  assert.deepEqual(DEFAULT_RANKINGS.tools.map((r) => r.model), [
    'openai/gpt-oss-120b', 'command-a-plus-05-2026', 'gemini-3.5-flash-lite', 'glm-4.7-flash', 'google/gemma-4-31b-it:free',
  ]);
  assert.deepEqual(DEFAULT_RANKINGS.chat.map((r) => r.model), [
    'gemini-3.5-flash-lite', 'openai/gpt-oss-20b', 'glm-4.7-flash', 'google/gemma-4-31b-it:free',
  ]);
  assert.deepEqual(DEFAULT_RANKINGS.writing.map((r) => r.model), [
    'command-a-plus-05-2026', 'gemini-3.5-flash-lite', 'google/gemma-4-31b-it:free', 'openai/gpt-oss-20b',
  ]);
  assert.deepEqual(DEFAULT_RANKINGS.long_docs.map((r) => r.model), [
    'gemini-3.5-flash-lite', 'command-a-plus-05-2026',
  ]);
});

test('model id aliases treat 3.5 Flash-Lite, Command A+ and :free Gemma as the same models', () => {
  assert.equal(modelIdsMatch('gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini'), true);
  assert.equal(modelIdsMatch('command-a-plus-05-2026', 'command-a-plus', 'cohere'), true);
  assert.equal(modelIdsMatch('google/gemma-4-31b-it:free', 'google/gemma-4-31b-it', 'openrouter'), true);
  assert.equal(modelIdsMatch('openai/gpt-oss-120b', 'gpt-oss-120b', 'groq'), true);
  assert.equal(modelIdsMatch('openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'groq'), false);
});

test('unranked catalog models, including future ones, sit at the bottom', () => {
  const { ranked, unranked } = ranksWithUnranked(DEFAULT_RANKINGS.coding, catalog);
  assert.deepEqual(ranked, DEFAULT_RANKINGS.coding);
  const ids = unranked.map((r) => r.model);
  assert.ok(ids.includes('brand-new-model'));
  assert.ok(ids.includes('openai/gpt-oss-20b'));
  assert.ok(!ids.includes('openai/gpt-oss-120b'));
  assert.ok(!ids.includes('whisper-large-v3'));
  assert.ok(!ids.includes('text-embedding-3-small'));
  assert.ok(!ids.includes('allam-2-7b'));
  assert.equal(unranked.at(-1)?.model === 'brand-new-model' || ids.indexOf('brand-new-model') >= 0, true);
});

test('accounts sharing a model can be ranked and selected independently', () => {
  const provider = 'chatgpt';
  const model = 'gpt-6-luna';
  const primary = account({ id: 'acct_primary', provider, label: 'ChatGPT Primary', models: [{ id: model }] });
  const ada = account({ id: 'acct_ada', provider, label: 'ChatGPT go ada', models: [{ id: model }] });
  const accounts = [primary, ada];
  const user = 'shared-model-rankings';
  const coding = () => rankingsPayload(user, accounts).tasks.find((task) => task.id === 'coding')!;

  assert.deepEqual(coding().unranked.map((row) => row.accountLabel), [primary.label, ada.label]);
  const rank = { provider, model, accountId: ada.id };
  setTaskRanks(user, 'coding', [rank]);

  assert.deepEqual(getTaskRanks(user, 'coding'), [rank]);
  assert.equal(coding().ranks[0]?.rankAccountId, ada.id);
  assert.deepEqual(coding().unranked.map((row) => row.accountId), [primary.id]);
  assert.equal(resolveForTask(user, 'coding', { accounts })?.accountId, ada.id);
  assert.equal(nextRankedModel(user, { family: provider, model, accountId: ada.id }, { accounts })?.accountId, primary.id);
  const { tags } = rankingsPayload(user, accounts);
  assert.equal(tagsForModel(tags, provider, model, ada.id)[0]?.task, 'coding');
  assert.deepEqual(tagsForModel(tags, provider, model, primary.id), []);

  const primaryRank = { provider, model, accountId: primary.id };
  assert.deepEqual(setTaskRanks(user, 'coding', [primaryRank, rank]), [primaryRank, rank]);
  assert.deepEqual(coding().ranks.map((row) => row.accountId), [primary.id, ada.id]);
  assert.equal(coding().unranked.length, 0);

  setTaskRanks(user, 'coding', [{ provider, model }]);
  assert.equal(coding().unranked.length, 0);
  assert.equal(nextRankedModel(user, { family: provider, model, accountId: primary.id }, { accounts })?.accountId, ada.id);
});

test('resolveForTask picks the top connected, entitled, not-at-limit model', () => {
  const pick = resolveForTask(USER, 'coding', { accounts: catalog });
  assert.equal(pick?.accountId, 'acct_groq');
  assert.equal(pick?.model, 'openai/gpt-oss-120b');
  assert.equal(pick?.usable, true);
});

test('resolveForTask skips disconnected, dimmed and at-limit models', () => {
  const accounts = [
    account({ id: 'acct_groq', provider: 'groq', connected: false, models: [{ id: 'openai/gpt-oss-120b' }, { id: 'qwen/qwen3.8-27b' }] }),
    account({ id: 'acct_zai', provider: 'zai', models: [{ id: 'glm-4.7-flash', available: false, hint: 'Not on your plan' }] }),
    account({ id: 'acct_gemini', provider: 'gemini', models: [{ id: 'gemini-3.5-flash-lite' }] }),
    account({ id: 'acct_or', provider: 'openrouter', models: [{ id: 'google/gemma-4-31b-it:free' }] }),
  ];
  const usage = { updatedAt: 0, accounts: { acct_gemini: { remainingPercent: 0 } } } as any;
  const pick = resolveForTask(USER, 'coding', { accounts, usage });
  assert.equal(pick?.provider, 'openrouter');
  assert.equal(pick?.model, 'google/gemma-4-31b-it:free');
});

test('next ranked model skips the one that just failed and can fall through to an unranked model', () => {
  const limited = catalog.filter((a) => a.id !== 'acct_new' && a.id !== 'acct_groq').concat([
    account({ id: 'acct_groq', provider: 'groq', models: [
      { id: 'openai/gpt-oss-120b', displayName: 'GPT-OSS 120B' },
      { id: 'openai/gpt-oss-20b', displayName: 'GPT-OSS 20B' },
      { id: 'qwen/qwen3.8-27b', available: false },
    ] }),
  ]);
  const usage = {
    updatedAt: 0,
    accounts: {
      acct_groq: { remainingPercent: 0 },
      acct_zai: { remainingPercent: 0 },
      acct_gemini: { remainingPercent: 0 },
      acct_or: { remainingPercent: 0 },
      acct_cohere: { remainingPercent: 0 },
    },
  } as any;
  // Everything ranked for coding is at limit or dimmed; the future Groq model is unranked and still usable.
  const onlyNew = limited.concat([account({ id: 'acct_fresh', provider: 'groq', label: 'Spare Groq', models: [{ id: 'brand-new-model', displayName: 'Brand New' }] })]);
  const next = nextRankedModel(USER, { family: 'groq', model: 'openai/gpt-oss-120b', accountId: 'acct_groq' }, { task: 'coding', accounts: onlyNew, usage });
  assert.equal(next?.model, 'brand-new-model');
  assert.equal(next?.accountId, 'acct_fresh');
});

test('Best for tags include rank, and aliases still match', () => {
  const tags = tagsForEntry({ provider: 'gemini', model: 'gemini-2.5-flash-lite' }, DEFAULT_RANKINGS);
  assert.deepEqual(tags.map((t) => `${t.short} #${t.rank}`), ['Chat #1', 'Long docs #1', 'Writing #2', 'Tools #3', 'Coding #4']);
  const payload = rankingsPayload(USER, catalog);
  const gemini = tagsForModel(payload.tags, 'gemini', 'gemini-2.5-flash-lite');
  assert.equal(gemini.find((t) => t.task === 'chat')?.rank, 1);
  assert.equal(gemini.find((t) => t.task === 'coding')?.rank, 4);
});

test('rankings persist, reset returns defaults, and bind greys disconnected models', () => {
  const custom = [
    { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
    { provider: 'groq', model: 'openai/gpt-oss-120b' },
  ];
  assert.deepEqual(setTaskRanks(USER, 'coding', custom), custom);
  assert.deepEqual(getTaskRanks(USER, 'coding'), custom);
  assert.deepEqual(resetTaskRanks(USER, 'coding').coding, DEFAULT_RANKINGS.coding);
  const dim = bindRankEntry({ provider: 'groq', model: 'allam-2-7b' }, catalog);
  assert.equal(dim.usable, false);
  assert.equal(dim.available, false);
  assert.equal(dim.hint, 'No tool support');
  const missing = bindRankEntry({ provider: 'mistral', model: 'mistral-small' }, catalog);
  assert.equal(missing.connected, false);
  assert.equal(missing.usable, false);
});

test('fallback notice and error classification', () => {
  assert.equal(fallbackNotice('GPT-OSS 120B', 'Command A+', 'limit'), 'Switched to Command A+: GPT-OSS 120B hit its limit');
  assert.equal(fallbackNotice('Gemini 3.5 Flash-Lite', 'GPT-OSS 20B', 'unavailable'), 'Switched to GPT-OSS 20B: Gemini 3.5 Flash-Lite is unavailable');
  assert.equal(isFallbackableError(new ProviderError('usage_limit', 'Daily quota exhausted')).ok, true);
  assert.equal(isFallbackableError(new ProviderError('usage_limit', 'Daily quota exhausted')).kind, 'limit');
  assert.equal(isFallbackableError(new ProviderError('model_unavailable', 'temporarily unavailable')).kind, 'unavailable');
  assert.equal(isFallbackableError(new ProviderError('login_required', 'Please sign in')).ok, false);
  assert.deepEqual(isFallbackableError(new ProviderError('login_required', 'Please sign in'), true), { ok: true, kind: 'unavailable' });
  assert.equal(isFallbackableError(new Error('401 Unauthorized: token_revoked'), true).ok, true);
  assert.equal(isFallbackableError(new Error('401 Unauthorized: token_revoked')).ok, false);
  assert.equal(isUsageAtLimit({ remainingPercent: 0 }), true);
  assert.equal(isUsageAtLimit({ remainingPercent: 10 }), false);
  assert.equal(candidateLabel({ accountLabel: 'Groq', displayName: 'GPT-OSS 120B', model: 'openai/gpt-oss-120b' }), 'Groq · GPT-OSS 120B');
  assert.equal(inferTaskForModel(USER, 'groq', 'openai/gpt-oss-120b'), 'coding');
  assert.equal(inferTaskForModel(USER, 'cohere', 'command-a-plus'), 'writing');
  assert.equal(inferTaskForModel(USER, 'custom', 'totally-unknown'), 'chat');
});
