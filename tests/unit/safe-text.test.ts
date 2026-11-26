import test from 'node:test';
import assert from 'node:assert/strict';

const { safeText } = await import('../../web/src/lib/safeText.js');

test('safeText returns strings and extracts a message from object-shaped provider errors', () => {
  assert.equal(safeText(undefined), '');
  assert.equal(safeText(null, 'fallback'), 'fallback');
  assert.equal(safeText('OpenRouter needs credits for this model'), 'OpenRouter needs credits for this model');
  assert.equal(safeText({ message: 'OpenRouter needs credits for this model, or the free allowance is used up. Pick a free model (names ending in :free).' }), 'OpenRouter needs credits for this model, or the free allowance is used up. Pick a free model (names ending in :free).');
  assert.equal(safeText({ error: { message: 'Payment required' }, code: 'usage_limit' }), 'Payment required');
  assert.equal(safeText({ code: 'usage_limit' }, 'Something went wrong'), 'Something went wrong');
  assert.equal(safeText({ text: 'Not on your plan' }), 'Not on your plan');
});
