import test from 'node:test';
import assert from 'node:assert/strict';

const { applyPermissionMode, normalizePermissionMode, READ_ONLY_TOOLS, permissionModePrompt } = await import('../../server/src/permission-mode.js');

test('permission mode defaults to ask_risky for missing or unknown values', () => {
  assert.equal(normalizePermissionMode(undefined), 'ask_risky');
  assert.equal(normalizePermissionMode('yolo'), 'ask_risky');
  for (const m of ['always_ask', 'ask_risky', 'never_ask'] as const) assert.equal(normalizePermissionMode(m), m);
});

test('always_ask asks for any non-read-only action, even ones ask_risky allows', () => {
  assert.deepEqual(applyPermissionMode('always_ask', 'save_file', 'allow'), { decision: 'ask', autoApproved: false });
  assert.deepEqual(applyPermissionMode('always_ask', 'remember', 'allow'), { decision: 'ask', autoApproved: false });
  assert.deepEqual(applyPermissionMode('always_ask', 'GMAIL_SEND_EMAIL', 'allow'), { decision: 'ask', autoApproved: false });
  assert.deepEqual(applyPermissionMode('always_ask', 'send_email', 'ask'), { decision: 'ask', autoApproved: false });
  // Read-only lookups stay smooth.
  for (const t of ['read_file', 'search_web', 'agenda', 'recall', 'ask_user', 'mac_status', 'mac_files_list', 'mac_files_read', 'mac_screenshot']) { assert.ok(READ_ONLY_TOOLS.has(t)); assert.equal(applyPermissionMode('always_ask', t, 'allow').decision, 'allow'); }
  for (const t of ['mac_files_write', 'mac_shell', 'mac_open_app', 'mac_open_browser', 'mac_click', 'mac_type', 'mac_key']) { assert.equal(READ_ONLY_TOOLS.has(t), false); assert.equal(applyPermissionMode('always_ask', t, 'allow').decision, 'ask'); }
  assert.equal(applyPermissionMode('always_ask', 'shell', 'block').decision, 'block');
});

test('ask_risky keeps the global policy decision unchanged', () => {
  for (const d of ['allow', 'ask', 'block'] as const) assert.deepEqual(applyPermissionMode('ask_risky', 'shell', d), { decision: d, autoApproved: false });
  assert.equal(permissionModePrompt('ask_risky'), '');
});

test('never_ask runs anything that would ask, but explicitly blocked tools stay blocked', () => {
  assert.deepEqual(applyPermissionMode('never_ask', 'send_email', 'ask'), { decision: 'allow', autoApproved: true });
  assert.deepEqual(applyPermissionMode('never_ask', 'save_file', 'allow'), { decision: 'allow', autoApproved: false });
  assert.deepEqual(applyPermissionMode('never_ask', 'shell', 'block'), { decision: 'block', autoApproved: false });
  assert.match(permissionModePrompt('never_ask'), /Never ask/);
  assert.match(permissionModePrompt('always_ask'), /Always ask/);
});
