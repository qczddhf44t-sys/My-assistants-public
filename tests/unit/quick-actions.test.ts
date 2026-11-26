import test from 'node:test';
import assert from 'node:assert/strict';

const {
  SUGGESTED_PROMPTS_KEY,
  quickActionTemplates,
  readSuggestedPromptsEnabled,
  suggestedPromptCatalog,
  suggestedPromptsForBot,
  transcriptHasMessages,
} = await import('../../web/src/lib/quickActions.js');

test('link and week templates are complete, ready-to-edit prompts', () => {
  assert.equal(quickActionTemplates.summarizeLink, 'Summarize this link: ');
  assert.equal(suggestedPromptCatalog.summarizeLink.prompt, quickActionTemplates.summarizeLink);
  assert.match(quickActionTemplates.planWeek, /Google Calendar/i);
  assert.match(quickActionTemplates.planWeek, /priorities/);
  assert.equal(suggestedPromptCatalog.reviewCode.prompt.endsWith(': '), true);
  assert.equal(suggestedPromptCatalog.debugError.prompt.endsWith(': '), true);
  assert.equal(suggestedPromptCatalog.findOnMac.prompt.endsWith(': '), true);
});

test('a general assistant gets at most three everyday prompts', () => {
  const chips = suggestedPromptsForBot({ name: 'My Assistant', description: 'A personal assistant' });
  assert.equal(chips.length, 3);
  assert.deepEqual(chips.map((c) => c.id), ['summarizeLink', 'planWeek', 'catchMeUp']);
  assert.equal(chips[0].label, 'Summarize this link');
  assert.equal(chips[1].label, 'Plan my week');
});

test('a Frip Livry or dev bot gets development prompts', () => {
  const frip = suggestedPromptsForBot({ name: 'frippy', description: 'Polish the Frip Livry app in Freebuff' });
  assert.equal(frip.length, 3);
  assert.deepEqual(frip.map((c) => c.id), ['reviewCode', 'debugError', 'planChange']);

  const byCode = suggestedPromptsForBot({ name: 'Engineer', instructions: 'Help debug TypeScript and React' });
  assert.deepEqual(byCode.map((c) => c.id), ['reviewCode', 'debugError', 'planChange']);

  const byTools = suggestedPromptsForBot({ name: 'Helper', tools: ['shell', 'github'] });
  assert.equal(byTools[0].id, 'reviewCode');
});

test('a Mac access bot gets Mac prompts and fills remaining slots with general ones', () => {
  const byFlag = suggestedPromptsForBot({ name: 'Helper', macAccess: true });
  assert.equal(byFlag.length, 3);
  assert.deepEqual(byFlag.map((c) => c.id), ['macStatus', 'findOnMac', 'summarizeLink']);

  const byName = suggestedPromptsForBot({ name: 'Mac companion', description: 'Control this macOS desktop' });
  assert.equal(byName[0].id, 'macStatus');
  assert.equal(byName[1].id, 'findOnMac');
});

test('dev plus Mac access still prefers the three dev prompts and stays at max 3', () => {
  const chips = suggestedPromptsForBot({ name: 'Frip Livry', description: 'dev work on the app', macAccess: true });
  assert.equal(chips.length, 3);
  assert.deepEqual(chips.map((c) => c.id), ['reviewCode', 'debugError', 'planChange']);
});

test('mail and calendar wording surface the matching prompts', () => {
  const mail = suggestedPromptsForBot({ name: 'Inbox helper', description: 'Triage my Gmail inbox', skills: [{ name: 'Draft replies' }] });
  assert.equal(mail.some((c) => c.id === 'draftEmail'), true);
  assert.ok(mail.length <= 3);

  const cal = suggestedPromptsForBot({ name: 'Planner', tools: 'agenda calendar' });
  assert.equal(cal[0].id, 'planWeek');
});

test('transcriptHasMessages is true only once the chat has a message row', () => {
  assert.equal(transcriptHasMessages([]), false);
  assert.equal(transcriptHasMessages([{ kind: 'event', body: { type: 'event' } }]), false);
  assert.equal(transcriptHasMessages([null, { kind: 'notice' }]), false);
  assert.equal(transcriptHasMessages([{ kind: 'message', body: { type: 'message' } }]), true);
  assert.equal(transcriptHasMessages([{ kind: 'tool-call', body: { type: 'message' } }]), true);
});

test('suggested prompts default on and turn off only for an explicit stored false', () => {
  const mem = new Map<string, string>();
  const storage = { getItem: (key: string) => mem.get(key) ?? null, setItem: (key: string, value: string) => { mem.set(key, value); } };
  assert.equal(readSuggestedPromptsEnabled(null), true);
  assert.equal(readSuggestedPromptsEnabled(storage), true);
  storage.setItem(SUGGESTED_PROMPTS_KEY, '1');
  assert.equal(readSuggestedPromptsEnabled(storage), true);
  storage.setItem(SUGGESTED_PROMPTS_KEY, '0');
  assert.equal(readSuggestedPromptsEnabled(storage), false);
  storage.setItem(SUGGESTED_PROMPTS_KEY, 'false');
  assert.equal(readSuggestedPromptsEnabled(storage), false);
});
