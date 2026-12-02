import test from 'node:test';
import assert from 'node:assert/strict';

const { computerStatusText, screenSize, screensFull, DEFAULT_SCREEN, PRIMARY_SCREEN } = await import('../../web/src/lib/computer.js');

test('computerStatusText maps every known computer state', () => {
  assert.equal(computerStatusText(null), 'Asleep');
  assert.equal(computerStatusText({ status: 'running', orgoId: 'x', error: null, screens: [] }), 'Awake');
  assert.equal(computerStatusText({ status: 'starting', orgoId: null, error: null, screens: [] }), 'Waking up…');
  assert.equal(computerStatusText({ status: 'resuming', orgoId: null, error: null, screens: [] }), 'Waking up…');
  assert.equal(computerStatusText({ status: 'creating', orgoId: null, error: null, screens: [] }), 'Setting up…');
  assert.equal(computerStatusText({ status: 'suspending', orgoId: null, error: null, screens: [] }), 'Going to sleep…');
  assert.equal(computerStatusText({ status: 'error', orgoId: null, error: 'down', screens: [] }), 'Unreachable');
  assert.equal(computerStatusText({ status: 'suspended', orgoId: null, error: null, screens: [] }), 'Asleep');
  assert.equal(computerStatusText({ status: 'stopped', orgoId: null, error: null, screens: [] }), 'Asleep');
  assert.equal(computerStatusText({ status: 'absent', orgoId: null, error: null, screens: [] }), 'Asleep');
});

test('screenSize uses reported pixels, then primary or default fallbacks', () => {
  const reported = { status: 'running' as const, orgoId: 'x', error: null, screens: [{ botId: 'a', screenId: 's', width: 800, height: 600 }] };
  assert.deepEqual(screenSize(reported, 'a'), { width: 800, height: 600 });
  const selfHosted = { ...reported, defaultScreenSize: { width: 1280, height: 800 } };
  assert.deepEqual(screenSize(selfHosted, 'missing', true), { width: 1280, height: 800 });
  assert.deepEqual(screenSize(selfHosted, 'a'), { width: 800, height: 600 });
  assert.deepEqual(screenSize(reported, 'missing', true), PRIMARY_SCREEN);
  assert.deepEqual(screenSize(null, 'a'), DEFAULT_SCREEN);
  assert.deepEqual(screenSize({ status: 'running', orgoId: 'x', error: null, screens: [{ botId: 'a', screenId: 's' }] }, 'a'), DEFAULT_SCREEN);
});

test('screensFull is only true when the cap is hit and this bot has no screen', () => {
  const full = {
    status: 'running' as const,
    orgoId: 'x',
    error: null,
    maxScreens: 2,
    screens: [{ botId: 'a', screenId: '1' }, { botId: 'b', screenId: '2' }],
  };
  assert.equal(screensFull(full, 'c'), true);
  assert.equal(screensFull(full, 'a'), false);
  assert.equal(screensFull({ ...full, maxScreens: undefined }, 'c'), false);
  assert.equal(screensFull(null, 'a'), false);
});

test('screenSize and screensFull tolerate a computer state with no screens array', () => {
  const bare = { status: 'running' as const, orgoId: 'x', error: null } as any;
  assert.deepEqual(screenSize(bare, 'a'), DEFAULT_SCREEN);
  assert.deepEqual(screenSize(bare, 'a', true), PRIMARY_SCREEN);
  assert.equal(screensFull(bare, 'a'), false);
});

test('remote paste validates UTF-8 byte length without changing user text', async () => {
  const { validateRemoteText } = await import('../../web/src/lib/remoteClipboard.js');
  assert.doesNotThrow(() => validateRemoteText('Été — مرحبا — 🧪\n  '));
  assert.doesNotThrow(() => validateRemoteText('🧪'.repeat(16_384)));
  assert.throws(() => validateRemoteText('🧪'.repeat(16_385)), /64 KB/);
  assert.throws(() => validateRemoteText('abc\0def'), /plain text/);
});

test('paste control sessions cannot cross owners or agent desktops and expire when disconnected', async () => {
  const { clipboardScreen, registerClipboardSession } = await import('../../server/src/takeover.js');
  const session = 'a'.repeat(32);
  const close = registerClipboardSession(session, 'owner', 'bot_a', 'desktop-a');
  const duplicate = registerClipboardSession(session, 'owner', 'bot_b', 'desktop-b');
  duplicate();
  assert.equal(clipboardScreen(session, 'owner', 'bot_a'), 'desktop-a');
  assert.equal(clipboardScreen(session, 'owner', 'bot_b'), undefined);
  assert.equal(clipboardScreen(session, 'another-owner', 'bot_a'), undefined);
  close();
  assert.equal(clipboardScreen(session, 'owner', 'bot_a'), undefined);
});
