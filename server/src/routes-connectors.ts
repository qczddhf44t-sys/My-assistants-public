import { Hono, type Context } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { connectorRow, ConnectorNotFound } from './connector-accounts.js';
import { decryptConnector } from './connector-crypto.js';
import { agendaForUser, connectorStatus, emailSettings, readRecentEmail, removeConnector, saveConnector, setConnectorAllowedBots, setConnectorEnabled, setConnectorPrimary, tavilyPlanUsage, testCalendarConnection, testEmailConfig, testEmailConnection, testGitHubConnection, testWebSearchConnection, type ConnectorKind, type EmailConfig, type WebSearchProvider } from './connectors.js';
import { githubTestToken } from './github.js';
import { microsoftMailApi } from './routes-microsoft-mail.js';
import { isMeteredSearchProvider, setWebSearchBudget, webSearchBudgets } from './web-search-budgets.js';

const VALID_KINDS = new Set<ConnectorKind>(['calendar', 'email', 'web_search', 'github']);
const VALID_SEARCH_PROVIDERS = new Set<WebSearchProvider>(['tavily', 'serper', 'brave', 'searxng']);
type ConnectorContext = Context<AuthVars>;
type Input = Record<string, unknown>;

function connectorKind(c: ConnectorContext) {
  const kind = c.req.param('kind') as ConnectorKind;
  if (!VALID_KINDS.has(kind)) throw new ConnectorNotFound();
  return kind;
}

function extractPort(value: unknown, fallback: number) {
  if (value === undefined) return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Enter a port between 1 and 65535.');
  return port;
}
const trimmed = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const password = (v: unknown) => typeof v === 'string' ? v : '';

function parseEmail(p: Input): EmailConfig {
  const email = trimmed(p.email);
  const imapHost = trimmed(p.imapHost);
  const smtpHost = trimmed(p.smtpHost);
  const username = trimmed(p.username) || email;
  const secret = password(p.password);
  if (!email || !imapHost || !smtpHost || !secret) throw new Error('Enter your email address, both mail servers, and password.');
  const imapSecure = p.imapSecure !== false;
  const smtpSecure = p.smtpSecure !== false;
  return {
    email, imapHost, smtpHost, username, password: secret,
    imapSecure, imapPort: extractPort(p.imapPort, imapSecure ? 993 : 143),
    smtpSecure, smtpPort: extractPort(p.smtpPort, smtpSecure ? 465 : 587),
    smtpUsername: trimmed(p.smtpUsername) || undefined, smtpPassword: password(p.smtpPassword) || undefined,
  };
}

function routeError(c: ConnectorContext, error: unknown, code: 400 | 409 | 502 = 400) {
  return c.json({ error: error instanceof Error ? error.message : 'Connection failed.' }, error instanceof ConnectorNotFound ? 404 : code);
}

async function save(c: ConnectorContext) {
  try {
    const kind = connectorKind(c);
    const userId = c.get('user').id;
    const create = c.req.method === 'POST';
    const id = c.req.param('id');
    const target = create ? undefined : connectorRow(userId, kind, id);
    if (id !== undefined && !target) throw new ConnectorNotFound();
    const p: Input = await c.req.json();
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('Enter the connection details.');
    if (p.label !== undefined && (typeof p.label !== 'string' || p.label.trim().length > 100)) throw new Error('Use a connection name of up to 100 characters.');
    const options = { create, id: target?.id, label: typeof p.label === 'string' ? p.label.trim() : undefined };
    const enabled = typeof p.enabled === 'boolean' ? p.enabled : target ? !!target.enabled : (create || kind !== 'email');
    switch (kind) {
      case 'calendar': {
        const url = trimmed(p.url);
        try {
          const parsed = new URL(url);
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error();
        } catch { throw new Error('Use a private HTTPS ICS URL.'); }
        return c.json(saveConnector(userId, kind, { url }, enabled, options));
      }
      case 'email': {
        if (target && decryptConnector<EmailConfig>(target.encrypted_config).microsoft) throw new Error('Reconnect this mailbox with Microsoft sign-in.');
        const config = parseEmail(p);
        if (p.verify) await testEmailConfig(config);
        return c.json(saveConnector(userId, kind, config, enabled, options));
      }
      case 'web_search': {
        const provider = trimmed(p.provider) as WebSearchProvider;
        if (!VALID_SEARCH_PROVIDERS.has(provider)) throw new Error('Choose Tavily, Serper, Brave, or SearXNG.');
        if (provider === 'searxng') {
          const baseUrl = trimmed(p.baseUrl).replace(/\/+$/, '');
          try {
            const u = new URL(baseUrl);
            if (!['http:', 'https:'].includes(u.protocol)) throw new Error();
          } catch { throw new Error('Enter a valid HTTP/HTTPS SearXNG URL.'); }
          return c.json(saveConnector(userId, kind, { provider, baseUrl }, enabled, options));
        }
        const apiKey = trimmed(p.apiKey);
        if (apiKey.length < 8) throw new Error('Paste a valid API key.');
        return c.json(saveConnector(userId, kind, { provider, apiKey }, enabled, options));
      }
      case 'github': {
        const token = trimmed(p.token);
        if (token.length < 10) throw new Error('Paste a valid GitHub Personal Access Token.');
        const login = p.verify === false ? undefined : (await githubTestToken(token)).login;
        return c.json(saveConnector(userId, kind, { token, login }, enabled, options));
      }
    }
  } catch (error) { return routeError(c, error); }
}

export const connectorsApi = new Hono<AuthVars>();
connectorsApi.use('/*', requireUser);
connectorsApi.route('/email/microsoft', microsoftMailApi);
connectorsApi.get('/', (c) => c.json(connectorStatus(c.get('user').id)));
connectorsApi.get('/web_search/budgets', (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(webSearchBudgets(c.get('user').id));
});
connectorsApi.put('/web_search/budgets/:provider', async (c) => {
  try {
    const provider = c.req.param('provider');
    if (!isMeteredSearchProvider(provider)) throw new ConnectorNotFound();
    const body = await c.req.json<{ monthlyLimit?: unknown } | null>();
    return c.json(setWebSearchBudget(c.get('user').id, provider, body?.monthlyLimit));
  } catch (error) { return routeError(c, error); }
});
connectorsApi.get('/web_search/tavily-usage', async (c) => {
  c.header('Cache-Control', 'no-store');
  try { return c.json(await tavilyPlanUsage(c.get('user').id, c.req.query('accountId'))); }
  catch (error) {
    if (error instanceof ConnectorNotFound) return routeError(c, error);
    return c.json({ error: 'Tavily account usage is unavailable.' }, 502);
  }
});
connectorsApi.post('/:kind', save);
connectorsApi.put('/:kind', save);
connectorsApi.put('/:kind/:id', save);
connectorsApi.get('/email/:id/settings', (c) => {
  try { return c.json(emailSettings(c.get('user').id, c.req.param('id'))); }
  catch (error) { return routeError(c, error); }
});
connectorsApi.patch('/:kind/:id?', async (c) => {
  try {
    const { enabled } = await c.req.json();
    if (typeof enabled !== 'boolean') return c.json({ error: 'Specify whether to enable this connection.' }, 400);
    return c.json(setConnectorEnabled(c.get('user').id, connectorKind(c), enabled, c.req.param('id')));
  } catch (error) { return routeError(c, error, 409); }
});
connectorsApi.put('/:kind/:id/primary', (c) => {
  try { return c.json(setConnectorPrimary(c.get('user').id, connectorKind(c), c.req.param('id'))); }
  catch (error) { return routeError(c, error, 409); }
});
connectorsApi.put('/:kind/:id/bots', async (c) => {
  try {
    const { allowedBotIds } = await c.req.json<{ allowedBotIds?: unknown }>();
    if (allowedBotIds !== null && (!Array.isArray(allowedBotIds) || !allowedBotIds.every((x) => typeof x === 'string'))) {
      return c.json({ error: 'Provide allowedBotIds as null (all bots) or an array of bot IDs.' }, 400);
    }
    return c.json(setConnectorAllowedBots(c.get('user').id, connectorKind(c), c.req.param('id'), allowedBotIds as string[] | null));
  } catch (error) { return routeError(c, error, 400); }
});
connectorsApi.delete('/:kind/:id?', (c) => {
  try {
    const userId = c.get('user').id;
    removeConnector(userId, connectorKind(c), c.req.param('id'));
    return c.json(c.req.param('id') ? connectorStatus(userId) : { ok: true });
  } catch (error) { return routeError(c, error); }
});
connectorsApi.get('/calendar/agenda', async (c) => { try { return c.json({ events: await agendaForUser(c.get('user').id, Number(c.req.query('days') ?? 7)) }); } catch { return c.json({ error: 'Couldn’t read this calendar.' }, 502); } });
connectorsApi.get('/email/recent', async (c) => { try { return c.json({ messages: await readRecentEmail(c.get('user').id, Number(c.req.query('limit') ?? 10), 'inbox', c.req.query('account')) }); } catch (error) { return routeError(c, error, 502); } });
connectorsApi.post('/:kind/test', async (c) => {
  try {
    const userId = c.get('user').id;
    const body = await c.req.json().catch(() => ({})) as Input;
    const accountId = body.accountId;
    if (accountId !== undefined && (typeof accountId !== 'string' || !accountId)) throw new ConnectorNotFound();
    switch (connectorKind(c)) {
      case 'calendar': return c.json(await testCalendarConnection(userId, trimmed(body.url), accountId));
      case 'email': return c.json(await testEmailConnection(userId, accountId));
      case 'web_search': {
        const provider = trimmed(body.provider) as WebSearchProvider;
        if (body.provider !== undefined && !VALID_SEARCH_PROVIDERS.has(provider)) return c.json({ error: 'Unknown search provider.' }, 400);
        return c.json(await testWebSearchConnection(userId, { provider: provider || undefined, apiKey: trimmed(body.apiKey), baseUrl: trimmed(body.baseUrl) }, accountId));
      }
      case 'github': return c.json(await testGitHubConnection(userId, trimmed(body.token), accountId));
    }
  } catch (error) { return routeError(c, error, 502); }
});
