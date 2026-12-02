import { Hono } from 'hono';
import { db, now } from './db.js';
import { connectorRow, connectorRows, storeConnector } from './connector-accounts.js';
import { decryptConnector, encryptConnector } from './connector-crypto.js';
import { testEmailConfig, type EmailConfig } from './connectors.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { newId } from './lib/ids.js';
import { microsoftGrant, microsoftMailScopes, microsoftRequest } from './microsoft-mail.js';

db.exec(`CREATE TABLE IF NOT EXISTS microsoft_mail_signins (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  encrypted_state TEXT NOT NULL, expires_at INTEGER NOT NULL, next_poll INTEGER NOT NULL, interval INTEGER NOT NULL
)`);

interface SignIn {
  deviceCode: string;
  clientId: string;
  email: string;
  label?: string;
  accountId?: string;
}

function defaultClientId(userId: string) {
  const configured = process.env.MICROSOFT_MAIL_CLIENT_ID?.trim();
  if (configured) return configured;
  for (const row of connectorRows(userId, 'email')) {
    const account = decryptConnector<EmailConfig>(row.encrypted_config);
    if (account.microsoft) return account.microsoft.clientId;
  }
}

function previousAccount(userId: string, id: string) {
  const row = connectorRow(userId, 'email', id);
  const config = row && decryptConnector<EmailConfig>(row.encrypted_config);
  if (!row || !config?.microsoft) throw new Error('This Microsoft mailbox is no longer connected.');
  return { row, config };
}

export const microsoftMailApi = new Hono<AuthVars>();
microsoftMailApi.use('/*', requireUser);
microsoftMailApi.get('/', (c) => c.json({ clientConfigured: !!defaultClientId(c.get('user').id) }));
microsoftMailApi.post('/start', async (c) => {
  try {
    const userId = c.get('user').id;
    const body = await c.req.json<{ email?: string; label?: string; clientId?: string; accountId?: string }>();
    const previous = body.accountId ? previousAccount(userId, body.accountId) : undefined;
    const email = (previous?.config.email ?? body.email ?? '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) throw new Error('Enter your Microsoft email address.');
    const clientId = (body.clientId || previous?.config.microsoft?.clientId || defaultClientId(userId) || '').trim();
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(clientId)) throw new Error('Enter a valid Microsoft application (client) ID.');
    const data = await microsoftRequest('devicecode', { client_id: clientId, scope: microsoftMailScopes });
    if (!data.device_code || !data.user_code || !data.verification_uri || !data.expires_in) {
      throw new Error(`Microsoft could not start sign-in (${data.error ?? 'invalid response'}). Check the app ID and enable public client flows.`);
    }
    const id = newId('msmail');
    const state: SignIn = { deviceCode: data.device_code, email, clientId, label: body.label?.trim().slice(0, 100), accountId: previous?.row.id };
    const interval = Math.max(1, Number(data.interval || 5));
    db.prepare('DELETE FROM microsoft_mail_signins WHERE expires_at<=?').run(now());
    db.prepare('INSERT INTO microsoft_mail_signins VALUES (?,?,?,?,?,?)').run(id, userId, encryptConnector(state), now() + data.expires_in * 1000, now() + interval * 1000, interval);
    return c.json({ id, code: data.user_code, url: data.verification_uri, interval, expiresIn: data.expires_in });
  } catch (error) { return c.json({ error: (error as Error).message }, 400); }
});

microsoftMailApi.post('/poll', async (c) => {
  try {
    const userId = c.get('user').id;
    const { id } = await c.req.json<{ id: string }>();
    const row = db.prepare('SELECT encrypted_state,interval FROM microsoft_mail_signins WHERE id=? AND user_id=? AND expires_at>?')
      .get(id, userId, now()) as { encrypted_state: string; interval: number } | undefined;
    if (!row) throw new Error('Microsoft sign-in expired or already finished. Start a new sign-in.');
    const claim = db.prepare('UPDATE microsoft_mail_signins SET next_poll=? WHERE id=? AND user_id=? AND next_poll<=?')
      .run(now() + row.interval * 1000, id, userId, now());
    if (!claim.changes) return c.json({ pending: true, interval: row.interval });
    const state = decryptConnector<SignIn>(row.encrypted_state);
    const tokens = await microsoftRequest('token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: state.clientId, device_code: state.deviceCode });
    if (tokens.error === 'authorization_pending' || tokens.error === 'slow_down') {
      const interval = row.interval + (tokens.error === 'slow_down' ? 5 : 0);
      db.prepare('UPDATE microsoft_mail_signins SET interval=?,next_poll=? WHERE id=? AND user_id=?').run(interval, now() + interval * 1000, id, userId);
      return c.json({ pending: true, interval });
    }
    const grant = microsoftGrant(state.clientId, tokens);
    const isConsumer = /@(outlook|hotmail|live|msn)\.[a-z.]+$/i.test(state.email);
    const config: EmailConfig = {
      email: state.email, username: state.email, password: '', microsoft: grant,
      imapHost: 'outlook.office365.com', imapPort: 993, imapSecure: true,
      smtpHost: isConsumer ? 'smtp-mail.outlook.com' : 'smtp.office365.com', smtpPort: 587, smtpSecure: false,
    };
    // Verifies the mailbox entered by the user belongs to this grant, without sending mail.
    await testEmailConfig({ ...config, accessToken: grant.accessToken });
    db.transaction(() => {
      if (!db.prepare('DELETE FROM microsoft_mail_signins WHERE id=? AND user_id=? AND expires_at>?').run(id, userId, now()).changes) throw new Error('This sign-in has expired.');
      const previous = state.accountId ? previousAccount(userId, state.accountId) : undefined;
      storeConnector(userId, 'email', config, previous ? !!previous.row.enabled : true, previous ? { id: previous.row.id, label: previous.row.label } : { create: true, label: state.label });
    })();
    return c.json({ pending: false, address: state.email });
  } catch (error) { return c.json({ error: (error as Error).message }, 400); }
});
