import test from 'node:test';
import assert from 'node:assert/strict';

const { activityPhrase, runningStepLabel } = await import('../../web/src/lib/phrases.js');

const live = (over: Record<string, unknown> = {}) => ({ botId: 'b', isRunning: true, activity: { kind: 'working', since: 1000 }, awaiting: null, startedAt: 1000, ...over }) as any;
const tool = (seq: number, label: string, status = 'running', createdAt = 2000) => ({ botId: 'b', generation: 1, seq, updatedSeq: seq, kind: 'tool-call', createdAt, body: { type: 'tool-call', callId: `c${seq}`, name: 'x', label, status } }) as any;
const user = (seq: number, createdAt = 1500) => ({ botId: 'b', generation: 1, seq, updatedSeq: seq, kind: 'message', createdAt, body: { type: 'message', role: 'user', text: 'hi' } }) as any;

test('activity line shows the running step label when there is one', () => {
  assert.equal(activityPhrase(live(), [user(1), tool(2, 'Saving the API key…')], 0), 'Saving the API key');
  assert.equal(runningStepLabel(live(), [user(1), tool(2, 'Reading the inbox', 'done')]), null);
});

test('activity line ignores steps from earlier turns or raw tool ids', () => {
  assert.equal(runningStepLabel(live(), [tool(1, 'Old step', 'running', 10), user(2)]), null);
  assert.equal(runningStepLabel(live(), [user(1), tool(2, 'save_secret')]), null);
  assert.equal(runningStepLabel(live({ isRunning: false }), [user(1), tool(2, 'Saving the API key')]), null);
});

test('without a step, phrases cycle by activity kind', () => {
  const l = live({ activity: { kind: 'thinking', since: 1000 } });
  assert.equal(activityPhrase(l, [], 0), 'Thinking');
  assert.notEqual(activityPhrase(l, [], 1), 'Thinking');
  assert.equal(activityPhrase(live(), [], 0), 'Getting it done');
});

test('activity phrases stay defined when the tick is negative or not a number (server clock ahead of the client)', () => {
  const l = live({ activity: { kind: 'thinking', since: Date.now() + 4000 } });
  assert.equal(activityPhrase(l, [], -1), 'Thinking');
  assert.equal(activityPhrase(l, [], Number.NaN), 'Thinking');
  assert.equal(activityPhrase(l, [], Number.POSITIVE_INFINITY), 'Thinking');
  assert.equal(activityPhrase(live(), [], -7), 'Getting it done');
});
