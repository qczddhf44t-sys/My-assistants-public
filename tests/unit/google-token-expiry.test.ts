import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TESTING_MODE_TTL_MS,
  RECONNECT_SOON_MS,
  googleRefreshTokenExpiry,
  googleExpiryLabel,
} from '../../server/src/google-token-expiry.js';

const DAY = 86_400_000;
const issued = Date.UTC(2026, 10, 6, 12, 0, 0); // 6 Nov 2026 12:00 UTC

test('fresh sign-in has a 7-day window and does not need a reconnect', () => {
  const expiry = googleRefreshTokenExpiry(issued, issued);
  assert.equal(expiry.tokenIssuedAt, issued);
  assert.equal(expiry.expiresAt, issued + TESTING_MODE_TTL_MS);
  assert.equal(expiry.daysRemaining, 7);
  assert.equal(expiry.needsReconnect, false);
  assert.equal(expiry.reconnectReason, null);
  assert.equal(googleExpiryLabel(expiry), 'Testing-mode token expires in 7 days');
});

test('daysRemaining uses ceil so a partial day still counts as a day left', () => {
  const almostOne = googleRefreshTokenExpiry(issued, issued + TESTING_MODE_TTL_MS - 1);
  assert.equal(almostOne.daysRemaining, 1);
  assert.equal(almostOne.needsReconnect, true);
  assert.equal(almostOne.reconnectReason, 'expiring_soon');
  assert.equal(googleExpiryLabel(almostOne), 'Testing-mode token expires in 1 day');
});

test('needsReconnect is true at or inside the 2-day warning window', () => {
  const atTwoDays = googleRefreshTokenExpiry(issued, issued + TESTING_MODE_TTL_MS - RECONNECT_SOON_MS);
  assert.equal(atTwoDays.daysRemaining, 2);
  assert.equal(atTwoDays.needsReconnect, true);
  assert.equal(atTwoDays.reconnectReason, 'expiring_soon');
  assert.equal(googleExpiryLabel(atTwoDays), 'Testing-mode token expires in 2 days');

  const justOutside = googleRefreshTokenExpiry(issued, issued + TESTING_MODE_TTL_MS - RECONNECT_SOON_MS - 1);
  assert.equal(justOutside.daysRemaining, 3);
  assert.equal(justOutside.needsReconnect, false);
  assert.equal(justOutside.reconnectReason, null);
});

test('an expired or just-expired token needs a reconnect and reports 0 days', () => {
  const atExpiry = googleRefreshTokenExpiry(issued, issued + TESTING_MODE_TTL_MS);
  assert.equal(atExpiry.daysRemaining, 0);
  assert.equal(atExpiry.needsReconnect, true);
  assert.equal(atExpiry.reconnectReason, 'expired');
  assert.equal(googleExpiryLabel(atExpiry), 'Testing-mode token expired');

  const after = googleRefreshTokenExpiry(issued, issued + TESTING_MODE_TTL_MS + 3 * DAY);
  assert.equal(after.daysRemaining, 0);
  assert.equal(after.needsReconnect, true);
  assert.equal(after.reconnectReason, 'expired');
});

test('missing or invalid connectedAt cannot compute a countdown', () => {
  for (const value of [null, undefined, 0, -1, Number.NaN]) {
    const expiry = googleRefreshTokenExpiry(value as number | null | undefined, issued);
    assert.deepEqual(expiry, {
      tokenIssuedAt: null,
      expiresAt: null,
      daysRemaining: null,
      needsReconnect: false,
      reconnectReason: null,
    });
    assert.equal(googleExpiryLabel(expiry), null);
  }
});
