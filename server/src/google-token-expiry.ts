/**
 * Google Cloud OAuth apps in “Testing” mode expire issued refresh tokens after 7 days.
 * Access-token refreshes do not reset that window — only a fresh “Sign in with Google”
 * (which stores a new connected_at) does.
 */
export const TESTING_MODE_TTL_MS = 7 * 86_400_000;
export const RECONNECT_SOON_MS = 2 * 86_400_000;

export type GoogleReconnectReason = 'expired' | 'expiring_soon';

export interface GoogleTokenExpiry {
  tokenIssuedAt: number | null;
  expiresAt: number | null;
  daysRemaining: number | null;
  needsReconnect: boolean;
  reconnectReason: GoogleReconnectReason | null;
}

export function googleRefreshTokenExpiry(connectedAt: number | null | undefined, at: number = Date.now()): GoogleTokenExpiry {
  const issued = typeof connectedAt === 'number' && Number.isFinite(connectedAt) && connectedAt > 0 ? Math.trunc(connectedAt) : null;
  if (issued == null) {
    return { tokenIssuedAt: null, expiresAt: null, daysRemaining: null, needsReconnect: false, reconnectReason: null };
  }
  const expiresAt = issued + TESTING_MODE_TTL_MS;
  const remaining = expiresAt - at;
  const daysRemaining = Math.max(0, Math.ceil(remaining / 86_400_000));
  if (remaining <= 0) {
    return { tokenIssuedAt: issued, expiresAt, daysRemaining: 0, needsReconnect: true, reconnectReason: 'expired' };
  }
  if (remaining <= RECONNECT_SOON_MS) {
    return { tokenIssuedAt: issued, expiresAt, daysRemaining, needsReconnect: true, reconnectReason: 'expiring_soon' };
  }
  return { tokenIssuedAt: issued, expiresAt, daysRemaining, needsReconnect: false, reconnectReason: null };
}

export function googleExpiryLabel(expiry: Pick<GoogleTokenExpiry, 'expiresAt' | 'daysRemaining' | 'reconnectReason'>): string | null {
  if (expiry.expiresAt == null || expiry.daysRemaining == null) return null;
  if (expiry.reconnectReason === 'expired') return 'Testing-mode token expired';
  const unit = expiry.daysRemaining === 1 ? 'day' : 'days';
  return `Testing-mode token expires in ${expiry.daysRemaining} ${unit}`;
}
