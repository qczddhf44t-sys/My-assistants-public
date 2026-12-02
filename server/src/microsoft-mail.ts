import { db, now } from './db.js';
import { decryptConnector, encryptConnector } from './connector-crypto.js';
import type { ConnectorRow } from './connector-accounts.js';
import type { EmailConfig } from './connectors.js';

const authority = 'https://login.microsoftonline.com/common/oauth2/v2.0';
export const microsoftMailScopes = 'offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send';
export interface MicrosoftMailGrant {
  clientId: string;
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number;
}
export type AuthenticatedEmailConfig = EmailConfig & { accessToken?: string };

export async function microsoftRequest(endpoint: 'devicecode' | 'token', params: Record<string, string>) {
  const response = await fetch(`${authority}/${endpoint}`, {
    method: 'POST', body: new URLSearchParams(params), signal: AbortSignal.timeout(20_000),
  });
  const data = await response.json() as {
    error?: string; error_description?: string; device_code?: string; verification_uri?: string; user_code?: string;
    interval?: number; expires_in?: number; access_token?: string; refresh_token?: string;
  };
  if (!response.ok && !data.error) throw new Error(`Microsoft sign-in is unavailable (HTTP ${response.status}).`);
  return data;
}

export function microsoftGrant(clientId: string, data: Awaited<ReturnType<typeof microsoftRequest>>, refreshToken?: string): MicrosoftMailGrant {
  if (data.error || !data.access_token || !(data.refresh_token || refreshToken)) {
    throw new Error(`Microsoft could not authorize this mailbox (${data.error ?? 'missing token'}). Reconnect it in Settings → Connections.`);
  }
  return { clientId, refreshToken: data.refresh_token || refreshToken!, accessToken: data.access_token, expiresAt: now() + Number(data.expires_in ?? 3600) * 1000 };
}

export async function authenticatedEmailConfig(userId: string, row: ConnectorRow): Promise<AuthenticatedEmailConfig> {
  const config = decryptConnector<EmailConfig>(row.encrypted_config);
  const grant: MicrosoftMailGrant | undefined = config.microsoft;
  if (!grant) return config;
  if (grant.accessToken && (grant.expiresAt ?? 0) > now() + 60_000) return { ...config, accessToken: grant.accessToken };
  const response = await microsoftRequest('token', {
    grant_type: 'refresh_token', client_id: grant.clientId, refresh_token: grant.refreshToken, scope: microsoftMailScopes,
  });
  const refreshed = microsoftGrant(grant.clientId, response, grant.refreshToken);
  config.microsoft = refreshed;
  const updated = db.prepare("UPDATE private_connectors SET encrypted_config=? WHERE user_id=? AND kind='email' AND id=? AND encrypted_config=?")
    .run(encryptConnector(config), userId, row.id, row.encrypted_config);
  if (!updated.changes) {
    const current = db.prepare("SELECT * FROM private_connectors WHERE user_id=? AND kind='email' AND id=?").get(userId, row.id) as ConnectorRow | undefined;
    if (!current || !current.enabled) throw new Error('This email connection has changed. Try again.');
    const newer = decryptConnector<EmailConfig>(current.encrypted_config);
    const latest: MicrosoftMailGrant | undefined = newer.microsoft;
    if (newer.email !== config.email || !latest?.accessToken || (latest.expiresAt ?? 0) <= now()) throw new Error('This email connection has changed. Try again.');
    return { ...newer, accessToken: latest.accessToken };
  }
  return { ...config, accessToken: refreshed.accessToken };
}
