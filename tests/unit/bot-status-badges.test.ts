import test from 'node:test';
import assert from 'node:assert/strict';

const { shortModelName, sidebarPermissionBadge, sidebarModelBadge, sidebarBotBadges, sidebarRowTitle } = await import('../../web/src/lib/botStatusBadges.js');

function bot(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'agent',
    llmProvider: '',
    llmModel: '',
    permissionMode: 'ask_risky',
    resolvedLlm: { provider: 'chatgpt', model: 'gpt-6.1-sol', label: 'ChatGPT', didFallback: false, inherited: true },
    ...overrides,
  };
}

test('permission badges call out Never ask and Always ask, and omit the default', () => {
  assert.equal(sidebarPermissionBadge('ask_risky'), null);
  assert.equal(sidebarPermissionBadge(undefined), null);
  assert.equal(sidebarPermissionBadge(null), null);
  const never = sidebarPermissionBadge('never_ask');
  assert.equal(never?.label, 'Never ask');
  assert.equal(never?.tone, 'warn');
  assert.match(never?.title ?? '', /without approval cards/);
  const always = sidebarPermissionBadge('always_ask');
  assert.equal(always?.label, 'Always ask');
  assert.equal(always?.tone, 'ask');
  assert.match(always?.title ?? '', /Asks before every action/);
});

test('model badge shows the resolved short model name for all chats', () => {
  const inherited = sidebarModelBadge(bot());
  assert.equal(inherited?.label, 'gpt-6.1-sol');
  assert.equal(inherited?.tone, 'muted');
  assert.match(inherited?.title ?? '', /This chat uses ChatGPT · gpt-6.1-sol/);

  const override = sidebarModelBadge(bot({
    llmProvider: 'gemini',
    llmModel: 'gemini-2.5-flash',
    resolvedLlm: { provider: 'gemini', model: 'gemini-2.5-flash', label: 'Gemini (free tier)', didFallback: false, inherited: false },
  }));
  assert.equal(override?.label, 'gemini-2.5-flash');
  assert.match(override?.title ?? '', /This chat uses Gemini · gemini-2.5-flash/);

  const chatgptOnly = sidebarModelBadge(bot({
    llmProvider: 'chatgpt',
    llmModel: '',
    resolvedLlm: { provider: 'chatgpt', model: 'gpt-6.1-sol', label: 'ChatGPT', didFallback: false, inherited: false },
  }));
  assert.equal(chatgptOnly?.label, 'gpt-6.1-sol');

  const noResolved = sidebarModelBadge({ kind: 'agent', llmProvider: 'chatgpt', llmModel: '', permissionMode: 'ask_risky' });
  assert.equal(noResolved?.label, 'ChatGPT');

  const fallback = sidebarModelBadge(bot({
    llmProvider: 'claude',
    llmModel: 'claude-sonnet-4-5',
    resolvedLlm: { provider: 'chatgpt', model: 'gpt-6.1-sol', label: 'ChatGPT', didFallback: true, inherited: false },
  }));
  assert.equal(fallback?.label, 'claude-sonnet-4-5');
  assert.match(fallback?.title ?? '', /falling back to ChatGPT · gpt-6.1-sol/);
});

test('shortModelName keeps compact ids and trims long custom paths', () => {
  assert.equal(shortModelName('gpt-6.1-sol'), 'gpt-6.1-sol');
  assert.equal(shortModelName('gemini-2.5-flash'), 'gemini-2.5-flash');
  assert.equal(shortModelName('gemini-2.5-flash-lite'), 'gemini-2.5-flash-lite');
  assert.equal(shortModelName('accounts/org/models/llama-3.3-70b-versatile'), 'llama-3.3-70b-versat…');
  const long = 'a-very-long-custom-model-identifier-v2';
  assert.equal(shortModelName(long), `${long.slice(0, 20)}…`);
  assert.equal(shortModelName(''), '');
  assert.equal(shortModelName(undefined), '');
});

test('group chats have no sidebar badges; bot rows combine permission then model', () => {
  assert.deepEqual(sidebarBotBadges(bot({ kind: 'room', permissionMode: 'never_ask', llmProvider: 'gemini', llmModel: 'gemini-2.5-flash' })), []);
  assert.equal(sidebarModelBadge(bot({ kind: 'room' })), null);

  const badges = sidebarBotBadges(bot({
    permissionMode: 'never_ask',
    llmProvider: 'chatgpt',
    llmModel: 'gpt-6-astra',
    resolvedLlm: { provider: 'chatgpt', model: 'gpt-6-astra', label: 'ChatGPT', didFallback: false, inherited: false },
  }));
  assert.deepEqual(badges.map((b) => [b.kind, b.label, b.tone]), [['permission', 'Never ask', 'warn'], ['model', 'gpt-6-astra', 'muted']]);
  assert.equal(sidebarRowTitle('Research', badges[0] ? bot({
    permissionMode: 'never_ask',
    llmProvider: 'chatgpt',
    llmModel: 'gpt-6-astra',
    resolvedLlm: { provider: 'chatgpt', model: 'gpt-6-astra', label: 'ChatGPT', didFallback: false, inherited: false },
  }) : bot()), 'Research · Never ask · gpt-6-astra');
  assert.equal(sidebarRowTitle('Inbox', bot()), 'Inbox · gpt-6.1-sol');
  assert.equal(sidebarRowTitle('Team', bot({ kind: 'room' })), 'Team');
});
