import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-usage-tests-'));
Object.assign(process.env, { SESSION_SECRET: 'test-session-secret-usage', HOST: '127.0.0.1', DEV_LOGIN: '1', NODE_ENV: 'test', MODEL_PROVIDER: 'codex', DB_PATH: path.join(temp, 'test.db'), FILES_PATH: path.join(temp, 'files'), ASSISTANT_CODEX_HOME: path.join(temp, 'codex') });

const { COHERE_TRIAL_MONTHLY, codexUsage, estimatedPeriodUsage, geminiQuotaUsage, estimatedUsage, windowLabel, nextPacificMidnight, nextPacificMonthStart, pacificDay, pacificMonth, requestsThisMonth, noteRequest, watchCodexRateLimits, pushedCodexUsage, setPushedCodexUsage } = await import('../../server/src/providers/usage.js');
const { pickerProviders, pickerSelection, cleanModelName, accountShortName, usageTone, usageTooltip, usageRefreshTooltip, usageFor, needsReconnect, reconnectNote } = await import('../../web/src/lib/chatModels.js');

test('Codex rate limits: remaining = 100 - worst window, reset seconds become ms', () => {
  const u = codexUsage({ rateLimits: { primary: { usedPercent: 4, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 31.6, windowDurationMins: 10080, resetsAt: 1_800_400_000 } } })!;
  assert.equal(u.remainingPercent, 68);
  assert.equal(u.estimated, false);
  assert.deepEqual(u.windows.map((w) => [w.label, w.usedPercent, w.resetsAt]), [['5-hour', 4, 1_800_000_000_000], ['Weekly', 32, 1_800_400_000_000]]);
});

test('Codex rate limits accept snake_case and reject missing data', () => {
  const u = codexUsage({ primary: { used_percent: 10, window_minutes: 300, resets_at: 1_800_000_000 } })!;
  assert.equal(u.remainingPercent, 90);
  assert.equal(codexUsage(null), null);
  assert.equal(codexUsage({ rateLimits: { primary: null, secondary: null } }), null);
  assert.equal(windowLabel(120, 'x'), '2-hour');
});

test('pushed account/rateLimits/updated notifications are cached per account', () => {
  let fn: (m: string, p: any) => void = () => {};
  const client = { on: (f: typeof fn) => { fn = f; } };
  watchCodexRateLimits('codex:t', client);
  setPushedCodexUsage('codex:t', codexUsage({
    rateLimits: { primary: { usedPercent: 2, windowDurationMins: 43200, resetsAt: 1_798_214_408 } },
    rateLimitResetCredits: {
      availableCount: 3,
      credits: [
        { id: 'c2', status: 'available', grantedAt: 1_794_509_853, expiresAt: 1_797_101_853, title: 'Full reset (Monthly)' },
        { id: 'c1', status: 'available', grantedAt: 1_793_561_316, expiresAt: 1_796_153_316, title: 'Full reset (Monthly)' },
        { id: 'c3', status: 'available', grantedAt: 1_795_664_363, expiresAt: 1_798_256_363, title: 'Full reset (Monthly)' },
      ],
    },
  }));
  assert.equal(pushedCodexUsage('codex:t')!.windows[0].label, 'Monthly');
  assert.equal(pushedCodexUsage('codex:t')!.resetCredits?.availableCount, 3);
  assert.deepEqual(pushedCodexUsage('codex:t')!.resetCredits?.credits.map((c) => c.id), ['c1', 'c2', 'c3']);
  fn('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300 } } });
  assert.equal(pushedCodexUsage('codex:t')!.remainingPercent, 80);
  assert.equal(pushedCodexUsage('codex:t')!.resetCredits?.availableCount, 3);
  fn('other/event', {});
  assert.equal(pushedCodexUsage('codex:t')!.remainingPercent, 80);
});

test('Gemini quota buckets pick the chat model bucket', () => {
  const raw = { buckets: [{ modelId: 'gemini-2.5-pro', remainingFraction: 0.1, resetTime: '2026-11-17T08:00:00Z' }, { modelId: 'gemini-2.5-flash', remainingFraction: 0.955, resetTime: '2026-11-17T08:00:00Z' }] };
  const u = geminiQuotaUsage(raw, 'gemini-2.5-flash')!;
  assert.equal(u.remainingPercent, 96);
  assert.equal(u.source, 'google');
  assert.equal(u.windows[0].resetsAt, Date.parse('2026-11-17T08:00:00Z'));
  assert.equal(geminiQuotaUsage(raw, 'unknown')!.remainingPercent, 10);
  assert.equal(geminiQuotaUsage({}), null);
});

test('local estimate is labelled estimated', () => {
  const u = estimatedUsage(40, 1000, null);
  assert.equal(u.remainingPercent, 96);
  assert.equal(u.estimated, true);
  assert.match(u.note!, /40 requests/);
});

test('next Pacific midnight is in the future and on the next Pacific day', () => {
  const t = Date.parse('2026-11-16T05:00:00Z');
  const m = nextPacificMidnight(t);
  assert.ok(m > t && m - t <= 24 * 3600_000);
  assert.notEqual(pacificDay(m), pacificDay(t));
  assert.equal(pacificDay(m - 60_000), pacificDay(t));
});

test('Cohere trial usage is estimated against 1,000 calls a month', () => {
  const t = Date.parse('2026-11-16T08:00:00-08:00');
  assert.equal(pacificMonth(t), '2026-11');
  const start = nextPacificMonthStart(t);
  assert.ok(start > t);
  assert.equal(pacificMonth(start), '2026-12');
  assert.equal(pacificMonth(start - 60_000), '2026-11');
  const midMonth = Date.parse('2026-11-20T12:00:00-08:00');
  const lateMonth = Date.parse('2026-11-30T23:30:00-08:00');
  noteRequest('cohere-acct', midMonth);
  noteRequest('cohere-acct', midMonth);
  noteRequest('cohere-acct', lateMonth);
  noteRequest('cohere-acct', Date.parse('2026-10-31T12:00:00-08:00'));
  assert.equal(requestsThisMonth('cohere-acct', t), 3);
  const usage = estimatedPeriodUsage(3, COHERE_TRIAL_MONTHLY, start, { label: 'Monthly (est.)', windowMins: 43_200, unit: 'month' });
  assert.equal(usage.remainingPercent, 100);
  assert.equal(usage.estimated, true);
  assert.equal(usage.windows[0].label, 'Monthly (est.)');
  assert.match(usage.note!, /3 requests this app sent this month/);
  const full = estimatedPeriodUsage(1000, COHERE_TRIAL_MONTHLY, start, { label: 'Monthly (est.)', windowMins: 43_200, unit: 'month' });
  assert.equal(full.remainingPercent, 0);
  assert.equal(full.windows[0].usedPercent, 100);
});

test('model names are cleaned', () => {
  assert.equal(cleanModelName('GPT-6.1-Sol', 'gpt-6.1-sol'), 'GPT-6.1 Sol');
  assert.equal(cleanModelName('', 'gpt-5.6-terra'), 'GPT-5.6 Terra');
  assert.equal(cleanModelName('Gemini 2.5 Flash', 'gemini-2.5-flash'), 'Gemini 2.5 Flash');
  assert.equal(cleanModelName('', 'claude-sonnet-4'), 'Claude Sonnet 4');
});

const accounts = [
  { id: 'a1', provider: 'chatgpt', kind: 'chatgpt', label: 'ChatGPT Khalgmail', identity: 'k@example.com', model: 'gpt-6.1-sol', connected: true, models: [{ id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', isDefault: true }, { id: 'gpt-6-astra', displayName: 'GPT-6-Astra' }] },
  { id: 'a2', provider: 'gemini', kind: 'gemini', label: 'gemini · original', model: 'gemini-2.5-flash', connected: true, models: [{ id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }] },
  { id: 'a3', provider: 'groq', kind: 'custom', label: 'Groq', model: 'x', connected: false, models: [] },
];

test('level 1 lists provider · account only; level 2 has clean models with default tag', () => {
  const ps = pickerProviders(accounts, null);
  assert.deepEqual(ps.map((p) => `${p.name} · ${p.account}`), ['ChatGPT · Khalgmail', 'Gemini · original']);
  assert.deepEqual(ps[0].models.map((m) => [m.name, m.isDefault]), [['GPT-6.1 Sol', true], ['GPT-6 Astra', false]]);
  assert.equal(ps[1].models[0].isDefault, true);
  assert.equal(accountShortName({ provider: 'chatgpt', label: 'ChatGPT', identity: 'k@example.com' }), 'k@example.com');
});

test('selection follows the bot account; usage maps by account id', () => {
  const ps = pickerProviders(accounts, null);
  assert.equal(pickerSelection({ llmAccountId: 'a2', llmProvider: 'gemini', llmModel: 'gemini-2.5-flash' }, ps)!.key, 'acct:a2');
  assert.equal(pickerSelection({ llmAccountId: '', llmProvider: '', llmModel: '' }, ps), null);
  const report = { accounts: { a1: { remainingPercent: 96, estimated: false, source: 'codex', windows: [] } }, chatgpt: null };
  assert.equal(usageFor(ps[0], report)!.remainingPercent, 96);
  assert.equal(usageFor(ps[1], report), null);
});

test('legacy connections are grouped by provider when no accounts exist', () => {
  const status = { chatgpt: { connected: true, model: null, models: [{ id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol' }] }, claude: { connected: false, model: null, models: [] }, gemini: { connected: true, model: null, models: [{ id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }] }, defaultProvider: 'chatgpt', defaultModel: null };
  const ps = pickerProviders([], status);
  assert.deepEqual(ps.map((p) => p.provider), ['chatgpt', 'gemini']);
  assert.deepEqual(ps[0].models.map((m) => m.name), ['Account default', 'GPT-6.1 Sol']);
});

test('usage tone and tooltip are honest about unknown values and show usage refreshes with expiry dates', () => {
  assert.equal(usageTone(96), 'good'); assert.equal(usageTone(30), 'warn'); assert.equal(usageTone(5), 'low'); assert.equal(usageTone(null), 'unknown');
  const tip = usageTooltip({ remainingPercent: 90, estimated: false, source: 'codex', windows: [{ label: '5-hour', usedPercent: 10, resetsAt: Date.parse('2026-11-16T10:30:00Z') }] }, Date.parse('2026-11-16T08:00:00Z'));
  assert.equal(tip, '5-hour: 90% left · resets 11:30');
  assert.match(usageTooltip({ remainingPercent: null, estimated: false, source: 'none', windows: [] }), /unknown/);

  const adaTip = usageRefreshTooltip({
    remainingPercent: 98,
    estimated: false,
    source: 'codex',
    windows: [{ label: 'Monthly', usedPercent: 2, resetsAt: 1_798_214_408_000 }],
    resetCredits: {
      availableCount: 3,
      credits: [
        { id: 'c1', title: 'Full reset (Monthly)', expiresAt: 1_796_153_316_000 },
        { id: 'c2', title: 'Full reset (Monthly)', expiresAt: 1_797_101_853_000 },
        { id: 'c3', title: 'Full reset (Monthly)', expiresAt: 1_798_256_363_000 },
      ],
    },
  }, Date.parse('2026-11-29T21:00:00Z'));
  assert.match(adaTip, /Monthly: 98% left · resets/);
  assert.match(adaTip, /Usage refreshes available: 3/);
  assert.match(adaTip, /Refresh #1: Full reset \(Monthly\) · expires Tue,? 1 Dec, 20:28/);
  assert.match(adaTip, /Refresh #2: Full reset \(Monthly\) · expires Sat,? 12 Dec, 19:57/);
  assert.match(adaTip, /Refresh #3: Full reset \(Monthly\) · expires Sat,? 26 Dec, 04:39/);
  assert.match(adaTip, /3 usage refreshes available to reset quota/);
});

const { isNoFreeTierError, GEMINI_NO_FREE_TIER } = await import('../../server/src/providers/gemini.js');
const { reconnectUsage } = await import('../../server/src/providers/usage.js');

test('Code Assist licence / unsupported-client refusals are recognised as "no free tier"', () => {
  assert.ok(isNoFreeTierError('You do not have a valid license of this product. (#3501)'));
  assert.ok(isNoFreeTierError('{"reason":"SUBSCRIPTION_REQUIRED"}'));
  assert.ok(isNoFreeTierError('This client is no longer supported for Gemini Code Assist for individuals.'));
  assert.ok(!isNoFreeTierError('Resource exhausted'));
  assert.match(GEMINI_NO_FREE_TIER, /Use API key/);
});

test('broken connections show Reconnect instead of a usage ring, and stay visible when the chat uses them', () => {
  const broken = [...accounts, { id: 'a4', provider: 'gemini', kind: 'gemini', label: 'Gemini khaki', model: 'gemini-2.5-flash', connected: false, state: 'error', error: 'Google no longer offers a free Gemini tier', models: [{ id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }] }];
  const ps = pickerProviders(broken, null, { provider: 'gemini', model: 'gemini-2.5-flash', accountId: 'a4' });
  const khaki = ps.find((p) => p.accountId === 'a4')!;
  assert.equal(khaki.account, 'khaki');
  assert.equal(needsReconnect(khaki, null), true);
  assert.match(reconnectNote(khaki, null), /free Gemini tier/);
  const ok = ps.find((p) => p.accountId === 'a2')!;
  assert.equal(needsReconnect(ok, { remainingPercent: 100, estimated: true, source: 'local', windows: [] }), false);
  const u = reconnectUsage('Google sign-in expired or was revoked.');
  assert.equal(needsReconnect(ok, u), true);
  assert.equal(reconnectNote(ok, u), 'Google sign-in expired or was revoked.');
  assert.equal(u.remainingPercent, null);
});

const { isModelUnavailableError, MODEL_UNAVAILABLE } = await import('../../server/src/providers/gemini.js');
const { accountModels } = await import('../../server/src/providers/accounts.js');

test('"no longer available to new users" maps to a pick-another message', () => {
  assert.ok(isModelUnavailableError('This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use models/gemini-3.8-flash'));
  assert.ok(!isModelUnavailableError('Resource exhausted'));
  assert.equal(MODEL_UNAVAILABLE, 'This model isn’t available for your account — pick another.');
});

test('models the provider refused stay listed but are marked unavailable', () => {
  const row = { models_json: JSON.stringify([{ id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }, { id: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite' }]), unavailable_models: '["gemini-2.5-flash"]' } as any;
  const models = accountModels(row);
  assert.deepEqual(models.map((m: any) => [m.id, m.available, m.hint]), [['gemini-2.5-flash', false, 'Not on your plan'], ['gemini-3.5-flash-lite', true, undefined]]);
  assert.equal(accountModels({ ...row, unavailable_models: 'oops' }).length, 2);
});

test('level 2 marks models not on the plan as unavailable with a hint', () => {
  const ps = pickerProviders([{
    id: 'a1', provider: 'gemini', kind: 'gemini', label: 'Gemini khaki', model: 'gemini-3.5-flash-lite', connected: true,
    models: [
      { id: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite', isDefault: true, available: true },
      { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', available: false, hint: 'Not on your plan' },
    ],
  }], null);
  assert.equal(ps[0].models[0].available, true);
  assert.equal(ps[0].models[1].available, false);
  assert.equal(ps[0].models[1].hint, 'Not on your plan');
  assert.equal(ps[0].models[0].isDefault, true);
  assert.equal(ps[0].models[1].isDefault, false);
});
