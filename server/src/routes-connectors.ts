import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { agendaForUser, connectorStatus, readRecentEmail, removeConnector, saveConnector, setConnectorEnabled, testCalendarConnection, testEmailConfig, testEmailConnection, testGitHubConnection, testWebSearchConnection, type ConnectorKind, type EmailConfig, type WebSearchConfig, type WebSearchProvider } from './connectors.js';
import { githubTestToken } from './github.js';

const VALID_KINDS = new Set<ConnectorKind>(['calendar', 'email', 'web_search', 'github']);
const VALID_SEARCH_PROVIDERS = new Set<WebSearchProvider>(['tavily', 'serper', 'brave', 'searxng']);

export const connectorsApi = new Hono<AuthVars>();
connectorsApi.use('/*', requireUser);
connectorsApi.get('/', (c) => c.json(connectorStatus(c.get('user').id)));
connectorsApi.put('/calendar', async (c) => {
  const { url, enabled = true } = await c.req.json();
  try { const parsed = new URL(String(url)); if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error(); }
  catch { return c.json({ error: 'Use a private HTTPS ICS URL.' }, 400); }
  return c.json(saveConnector(c.get('user').id, 'calendar', { url: String(url) }, !!enabled));
});
connectorsApi.put('/email', async (c) => {
  const p = await c.req.json<Partial<EmailConfig> & { enabled?: boolean; verify?: boolean }>();
  const port = (value: unknown, fallback: number) => Number.isInteger(Number(value)) && Number(value) > 0 && Number(value) <= 65535 ? Number(value) : fallback;
  if (![p.email, p.imapHost, p.smtpHost, p.username, p.password].every((v) => typeof v === 'string' && v.trim())) return c.json({ error: 'All email fields are required.' }, 400);
  const config: EmailConfig = { email: p.email!.trim(), imapHost: p.imapHost!.trim(), imapPort: port(p.imapPort, 993), imapSecure: p.imapSecure !== false, smtpHost: p.smtpHost!.trim(), smtpPort: port(p.smtpPort, 465), smtpSecure: p.smtpSecure !== false, username: p.username!.trim(), password: p.password! };
  if (p.verify) {
    try { await testEmailConfig(config); }
    catch (error) { return c.json({ error: (error as Error).message || 'Could not verify IMAP login.' }, 400); }
  }
  return c.json(saveConnector(c.get('user').id, 'email', config, !!p.enabled));
});
connectorsApi.put('/web_search', async (c) => {
  const p = await c.req.json<Partial<WebSearchConfig> & { enabled?: boolean }>();
  const provider = String(p.provider ?? '').trim() as WebSearchProvider;
  if (!VALID_SEARCH_PROVIDERS.has(provider)) return c.json({ error: 'Choose Tavily, Serper, Brave, or SearXNG.' }, 400);
  if (provider === 'searxng') {
    const baseUrl = String(p.baseUrl ?? '').trim().replace(/\/+$/, '');
    try { const u = new URL(baseUrl); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); }
    catch { return c.json({ error: 'Enter a valid HTTP/HTTPS SearXNG URL.' }, 400); }
    return c.json(saveConnector(c.get('user').id, 'web_search', { provider, baseUrl }, p.enabled !== false));
  }
  const apiKey = String(p.apiKey ?? '').trim();
  if (!apiKey || apiKey.length < 8) return c.json({ error: 'Paste a valid API key.' }, 400);
  return c.json(saveConnector(c.get('user').id, 'web_search', { provider, apiKey }, p.enabled !== false));
});
connectorsApi.put('/github', async (c) => {
  const p = await c.req.json<{ token?: unknown; enabled?: boolean; verify?: boolean }>();
  const token = String(p.token ?? '').trim();
  if (!token || token.length < 10) return c.json({ error: 'Paste a valid GitHub Personal Access Token.' }, 400);
  let login: string | undefined;
  if (p.verify !== false) {
    try {
      const info = await githubTestToken(token);
      login = info.login || undefined;
    } catch (error) {
      return c.json({ error: (error as Error).message || 'Could not verify GitHub token.' }, 400);
    }
  }
  return c.json(saveConnector(c.get('user').id, 'github', { token, login }, p.enabled !== false));
});
connectorsApi.patch('/:kind', async (c) => {
  const kind = c.req.param('kind') as ConnectorKind;
  if (!VALID_KINDS.has(kind)) return c.json({ error: 'Connecteur inconnu.' }, 404);
  try { return c.json(setConnectorEnabled(c.get('user').id, kind, !!(await c.req.json()).enabled)); } catch (error) { return c.json({ error: (error as Error).message }, 409); }
});
connectorsApi.delete('/:kind', (c) => {
  const kind = c.req.param('kind') as ConnectorKind;
  if (!VALID_KINDS.has(kind)) return c.json({ error: 'Connecteur inconnu.' }, 404);
  removeConnector(c.get('user').id, kind);
  return c.json({ ok: true });
});
connectorsApi.get('/calendar/agenda', async (c) => { try { return c.json({ events: await agendaForUser(c.get('user').id, Number(c.req.query('days') ?? 7)) }); } catch { return c.json({ error: 'Couldn’t read this calendar.' }, 502); } });
connectorsApi.get('/email/recent', async (c) => { try { return c.json({ messages: await readRecentEmail(c.get('user').id, Number(c.req.query('limit') ?? 10)) }); } catch { return c.json({ error: 'Couldn’t connect to IMAP. Check the host and the app password.' }, 502); } });
connectorsApi.post('/calendar/test', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { url?: unknown };
  try { return c.json(await testCalendarConnection(c.get('user').id, typeof body.url === 'string' ? body.url : undefined)); }
  catch (error) { return c.json({ error: (error as Error).message || 'Couldn’t read this calendar.' }, 502); }
});
connectorsApi.post('/email/test', async (c) => {
  try { return c.json(await testEmailConnection(c.get('user').id)); }
  catch (error) { return c.json({ error: (error as Error).message || 'Couldn’t connect to IMAP. Check the host and the app password.' }, 502); }
});
connectorsApi.post('/web_search/test', async (c) => {
  const body = await c.req.json().catch(() => ({})) as Partial<WebSearchConfig>;
  const provider = body.provider && VALID_SEARCH_PROVIDERS.has(body.provider) ? body.provider : undefined;
  try { return c.json(await testWebSearchConnection(c.get('user').id, { provider, apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined, baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined })); }
  catch (error) { return c.json({ error: (error as Error).message || 'Web search test failed.' }, 502); }
});
connectorsApi.post('/github/test', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { token?: unknown };
  try { return c.json(await testGitHubConnection(c.get('user').id, typeof body.token === 'string' ? body.token : undefined)); }
  catch (error) { return c.json({ error: (error as Error).message || 'GitHub test failed.' }, 502); }
});
