import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import path from 'node:path';
import { db, now } from './db.js';
import { decryptConnector } from './connector-crypto.js';
import { connectorRow as row, connectorRows, ConnectorNotFound, deleteStoredConnector, isConnectorAllowedForBot, parseAllowedBotIds, selectStoredConnector, setStoredConnectorBots, storeConnector, toggleStoredConnector, type ConnectorKind, type ConnectorRow, type SaveConnectorOptions } from './connector-accounts.js';
export type { ConnectorKind } from './connector-accounts.js';
import { fetchCalendar, type CalendarEvent } from './calendar.js';
import { localAgendaForUser } from './calendar-local.js';
import { newId } from './lib/ids.js';
import { buildRawEmail, gmailCreateDraft, gmailGetMessage, gmailRecent, gmailSearch, gmailSend, gmailSendDraft, googleAccountFor, googleAgenda, googleStatus, isGoogleConnected, type EmailAttachment } from './google.js';
import { authenticatedEmailConfig, type AuthenticatedEmailConfig } from './microsoft-mail.js';
import { envSearchProvider, searchWeb, type SearchProviderId } from './read-web.js';
import { readVisibleFile } from './bot-resources.js';
import { githubTestToken } from './github.js';

export type WebSearchProvider = Exclude<SearchProviderId, 'duckduckgo'>;
export interface CalendarConfig { url: string }
export interface EmailConfig { email: string; imapHost: string; imapPort: number; imapSecure: boolean; smtpHost: string; smtpPort: number; smtpSecure: boolean; username: string; password: string; smtpUsername?: string; smtpPassword?: string; microsoft?: { clientId: string; refreshToken: string } }
export interface WebSearchConfig { provider: WebSearchProvider; apiKey?: string; baseUrl?: string }
export interface GitHubConfig { token: string; login?: string }

db.exec(`
CREATE TABLE IF NOT EXISTS email_drafts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
`);

{
  const cols = db.prepare('PRAGMA table_info(email_drafts)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'gmail_draft_id')) db.exec('ALTER TABLE email_drafts ADD COLUMN gmail_draft_id TEXT');
  if (!cols.some((c) => c.name === 'attachments_json')) db.exec('ALTER TABLE email_drafts ADD COLUMN attachments_json TEXT');
  if (!cols.some((c) => c.name === 'account_id')) db.exec('ALTER TABLE email_drafts ADD COLUMN account_id TEXT');
  if (!cols.some((c) => c.name === 'account_source')) db.exec('ALTER TABLE email_drafts ADD COLUMN account_source TEXT');
}

const searchNames: Record<WebSearchProvider, string> = { tavily: 'Tavily', serper: 'Serper', brave: 'Brave Search', searxng: 'SearXNG' };

function summary(account: ConnectorRow, fallbackLabel: string) {
  return { id: account.id, label: account.label || fallbackLabel, enabled: !!account.enabled, primary: !!account.is_primary, allowedBotIds: parseAllowedBotIds(account.allowed_bot_ids) };
}

function githubSummary(account: ConnectorRow) {
  const { login } = decryptConnector<GitHubConfig>(account.encrypted_config);
  return { ...summary(account, login ? `@${login}` : 'GitHub'), login: login ?? null };
}

function searchSummary(account: ConnectorRow) {
  const { provider } = decryptConnector<WebSearchConfig>(account.encrypted_config);
  return { ...summary(account, searchNames[provider]), provider };
}

export function connectorStatus(userId: string, botId?: string) {
  const allowed = (rows: ConnectorRow[]) => rows.filter((a) => isConnectorAllowedForBot(a, botId));
  const calendar = allowed(connectorRows(userId, 'calendar')).map((account) => {
    const { url } = decryptConnector<CalendarConfig>(account.encrypted_config);
    return summary(account, new URL(url).hostname);
  });
  const email = allowed(connectorRows(userId, 'email')).map((account) => {
    const config = decryptConnector<EmailConfig>(account.encrypted_config);
    return { ...summary(account, config.email), address: config.email, authType: config.microsoft ? 'microsoft' as const : 'password' as const };
  });
  const web = allowed(connectorRows(userId, 'web_search')).map(searchSummary);
  const github = allowed(connectorRows(userId, 'github')).map(githubSummary);
  const envProvider = envSearchProvider()?.provider ?? null;
  const webSource = web[0]?.enabled || (web.length && !envProvider) ? 'ui' : envProvider ? 'env' : null;
  return {
    calendar: { configured: !!calendar.length, enabled: !!calendar[0]?.enabled, accounts: calendar },
    email: { configured: !!email.length, enabled: !!email[0]?.enabled, address: email[0]?.address ?? null, accounts: email },
    webSearch: {
      configured: !!(web.length || envProvider),
      enabled: !!(web[0]?.enabled || envProvider),
      provider: webSource === 'ui' ? web[0].provider : envProvider,
      source: webSource, accounts: web, envProvider,
    },
    github: { configured: !!github.length, enabled: !!github[0]?.enabled, login: github[0]?.login ?? null, accounts: github },
    google: (({ connected, email: address, gmail, calendar }) => ({ connected, email: address, gmail, calendar }))(googleStatus(userId)),
  };
}

export function saveConnector(userId: string, kind: ConnectorKind, config: CalendarConfig | EmailConfig | WebSearchConfig | GitHubConfig, enabled: boolean, options: SaveConnectorOptions = {}) {
  storeConnector(userId, kind, config, enabled, options);
  return connectorStatus(userId);
}

export function setConnectorAllowedBots(userId: string, kind: ConnectorKind, accountId: string, allowedBotIds: string[] | null) {
  if (allowedBotIds !== null) {
    const owned = new Set((db.prepare('SELECT id FROM bots WHERE user_id=?').all(userId) as { id: string }[]).map((b) => b.id));
    for (const id of allowedBotIds) {
      if (!owned.has(id)) throw new Error('One or more selected bots were not found.');
    }
  }
  setStoredConnectorBots(userId, kind, accountId, allowedBotIds);
  return connectorStatus(userId);
}

function resolveConnector(userId: string, kind: 'github' | 'web_search', selector?: string, botId?: string): ConnectorRow | undefined {
  const allAccounts = connectorRows(userId, kind);
  const accounts = allAccounts.filter((a) => isConnectorAllowedForBot(a, botId));
  if (selector === undefined) return accounts[0];
  let match = accounts.find((a) => a.id === selector);
  if (!match) {
    const wanted = selector.trim().toLowerCase();
    const matches = accounts.filter((a) => {
      const names = kind === 'github' ? githubSummary(a) : searchSummary(a);
      return [names.label, 'login' in names ? names.login : names.provider].some((v) => v && v.toLowerCase() === wanted);
    });
    if (matches.length > 1) throw new Error('Several connections match. Select a connection by ID.');
    match = matches[0];
  }
  if (!match) {
    const restricted = allAccounts.some((a) => {
      const names = kind === 'github' ? githubSummary(a) : searchSummary(a);
      return a.id === selector || [names.label, 'login' in names ? names.login : names.provider].some((v) => v && v.toLowerCase() === selector.trim().toLowerCase());
    });
    if (restricted) throw new Error('This assistant does not have access to that connection. Update Bot access in Settings → Connections.');
    throw new ConnectorNotFound();
  }
  if (!match.enabled) throw new Error('The selected connection is disabled.');
  return match;
}

export function githubTokenForUser(userId: string, account?: string, botId?: string): string {
  const gh = resolveConnector(userId, 'github', account, botId);
  if (!gh?.enabled) throw new Error('GitHub is not connected yet. Add a Personal Access Token in Settings → Connections → GitHub.');
  const cfg = decryptConnector<GitHubConfig>(gh.encrypted_config);
  if (!cfg.token) throw new Error('GitHub token is missing. Reconnect in Settings → Connections → GitHub.');
  return cfg.token;
}

function storedConfig<T>(userId: string, kind: ConnectorKind, accountId?: string) {
  const account = row(userId, kind, accountId);
  if (!account) throw new ConnectorNotFound();
  return decryptConnector<T>(account.encrypted_config);
}

export function emailSettings(userId: string, accountId: string) {
  const { email, imapHost, imapPort, imapSecure, smtpHost, smtpPort, smtpSecure, username, smtpUsername } = storedConfig<EmailConfig>(userId, 'email', accountId);
  return { email, imapHost, imapPort, imapSecure, smtpHost, smtpPort, smtpSecure, username, smtpUsername };
}

export async function testGitHubConnection(userId: string, overrideToken?: string, accountId?: string) {
  const token = accountId === undefined ? overrideToken?.trim() || githubTokenForUser(userId) : storedConfig<GitHubConfig>(userId, 'github', accountId).token;
  return githubTestToken(token);
}
export function setConnectorEnabled(userId: string, kind: ConnectorKind, enabled: boolean, accountId?: string) {
  toggleStoredConnector(userId, kind, enabled, accountId);
  return connectorStatus(userId);
}
export function setConnectorPrimary(userId: string, kind: ConnectorKind, accountId: string) {
  selectStoredConnector(userId, kind, accountId);
  return connectorStatus(userId);
}
export const removeConnector = deleteStoredConnector;

export async function webSearchForUser(userId: string, query: string, signal?: AbortSignal, days?: number, account?: string, botId?: string) {
  const ws = resolveConnector(userId, 'web_search', account, botId);
  if (ws?.enabled) {
    const cfg = decryptConnector<WebSearchConfig>(ws.encrypted_config);
    return searchWeb(query, signal, { ...cfg, days, budgetUserId: userId });
  }
  return searchWeb(query, signal, { days, budgetUserId: userId });
}

export async function tavilyPlanUsage(userId: string, accountId?: string) {
  const config = accountId === undefined ? envSearchProvider() : storedConfig<WebSearchConfig>(userId, 'web_search', accountId);
  if (config?.provider !== 'tavily' || !config.apiKey) throw new ConnectorNotFound();
  const response = await fetch('https://api.tavily.com/usage', {
    headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(8_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Tavily account usage is unavailable.');
  const data = await response.json() as { account?: { plan_usage?: number; plan_limit?: number } } | null;
  const used = data?.account?.plan_usage;
  const limit = data?.account?.plan_limit;
  if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0 ||
      typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error('Tavily account usage is unavailable.');
  }
  return { used, limit };
}

export async function testWebSearchConnection(userId: string, override?: Partial<WebSearchConfig>, accountId?: string) {
  const saved = accountId !== undefined ? storedConfig<WebSearchConfig>(userId, 'web_search', accountId)
    : override?.provider ? override
    : row(userId, 'web_search') ? storedConfig<WebSearchConfig>(userId, 'web_search') : envSearchProvider();
  if (!saved?.provider) throw new Error('Select a search provider and enter its API key or URL.');
  const res = await searchWeb('Aix-en-Provence', undefined, saved);
  return { ok: true as const, provider: res.provider, results: res.results.length, sample: res.results.slice(0, 3).map((r) => ({ title: r.title, url: r.url })) };
}

export async function agendaForUser(userId: string, days = 7, botId?: string): Promise<CalendarEvent[]> {
  const from = Date.now() - 86_400_000;
  const to = Date.now() + Math.max(1, Math.min(days, 31)) * 86_400_000;
  const sources: Promise<CalendarEvent[]>[] = [];
  if (isGoogleConnected(userId, 'calendar')) {
    sources.push(googleAgenda(userId, from, to));
  }
  for (const sub of connectorRows(userId, 'calendar').filter((c) => c.enabled && isConnectorAllowedForBot(c, botId))) {
    const { url } = decryptConnector<CalendarConfig>(sub.encrypted_config);
    const accountLabel = sub.label || new URL(url).hostname;
    sources.push(
      fetchCalendar(url, from, to).then((list) =>
        list.map((e) => ({ ...e, id: `ics:${sub.id}:${e.id}`, account: accountLabel })),
      ),
    );
  }
  let events: CalendarEvent[] = [];
  if (sources.length) {
    const settled = await Promise.allSettled(sources);
    events = settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    if (!events.length && settled.every((r) => r.status === 'rejected')) {
      throw (settled[0] as PromiseRejectedResult).reason;
    }
  }
  const local = localAgendaForUser(userId, from, to);
  return [...events, ...local].sort((a, b) => a.start - b.start).slice(0, 100);
}

export async function testCalendarConnection(userId: string, url?: string, accountId?: string) {
  const target = accountId === undefined && url?.trim() ? url.trim() : storedConfig<CalendarConfig>(userId, 'calendar', accountId).url;
  const events = await fetchCalendar(target, Date.now() - 86_400_000, Date.now() + 7 * 86_400_000);
  return { ok: true as const, events: events.length, sample: events.slice(0, 3).map((e) => ({ title: e.title, start: e.start })) };
}

function imapClient(config: AuthenticatedEmailConfig) {
  const auth = config.accessToken
    ? { user: config.username, accessToken: config.accessToken }
    : { user: config.username, pass: config.password };
  return new ImapFlow({
    host: config.imapHost,
    port: config.imapPort,
    secure: config.imapSecure,
    doSTARTTLS: !config.imapSecure,
    auth,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    logger: false,
  });
}

function smtpTransport(config: AuthenticatedEmailConfig) {
  const user = config.smtpUsername || config.username;
  const auth = config.accessToken
    ? { type: 'OAuth2' as const, user, accessToken: config.accessToken }
    : { user, pass: config.smtpPassword || config.password };
  return nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    requireTLS: !config.smtpSecure,
    auth,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    logger: false,
    debug: false,
  });
}

export async function testEmailConfig(config: AuthenticatedEmailConfig) {
  const client = imapClient(config);
  let inbox = 0;
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      inbox = client.mailbox && typeof client.mailbox !== 'boolean' ? client.mailbox.exists : 0;
    } finally { lock.release(); }
  } catch (error) {
    throw new Error('Could not open the IMAP inbox. Check the incoming server, encryption, username, and password or app password.', { cause: error });
  } finally { await client.logout().catch(() => undefined); }
  const transport = smtpTransport(config);
  try {
    await transport.verify();
  } catch (error) {
    throw new Error('Could not sign in to SMTP. Check the outgoing server, encryption, and sign-in details.', { cause: error });
  } finally { transport.close(); }
  return { ok: true as const, address: config.email, inbox };
}

export async function testEmailConnection(userId: string, accountId?: string) {
  const account = row(userId, 'email', accountId);
  if (!account) throw new ConnectorNotFound();
  return testEmailConfig(await authenticatedEmailConfig(userId, account));
}

async function findSpecialMailbox(client: ImapFlow, specialUse: '\\Sent' | '\\Drafts'): Promise<string | null> {
  try {
    const boxes = await client.list();
    const exact = boxes.find((b) => b.specialUse === specialUse);
    if (exact) return exact.path;
    const regex = specialUse === '\\Sent' ? /sent|envoy/i : /draft|brouillon/i;
    const fallback = boxes.find((b) => regex.test(b.path));
    return fallback?.path ?? null;
  } catch {
    return null;
  }
}

export type EmailMailboxScope = 'inbox' | 'sent' | 'all';

type ResolvedEmailTarget =
  | { kind: 'google'; accountId: string; email: string }
  | { kind: 'imap'; row: ConnectorRow; email: string };

function resolveEmailTarget(userId: string, selector?: string, botId?: string): ResolvedEmailTarget {
  const allImapRows = connectorRows(userId, 'email');
  const imapRows = allImapRows.filter((r) => isConnectorAllowedForBot(r, botId));
  if (selector !== undefined && selector.trim() !== '') {
    const wanted = selector.trim();
    const lower = wanted.toLowerCase();
    const exactImap = imapRows.find((r) => r.id === wanted);
    if (exactImap) {
      if (!exactImap.enabled) throw new Error('The selected email account is disabled.');
      return { kind: 'imap', row: exactImap, email: decryptConnector<EmailConfig>(exactImap.encrypted_config).email };
    }
    const gAccount = googleAccountFor(userId, 'gmail', wanted);
    if (gAccount && gAccount.id === wanted) return { kind: 'google', accountId: gAccount.id, email: gAccount.email };
    const matchingImap = imapRows.filter((r) => {
      const email = decryptConnector<EmailConfig>(r.encrypted_config).email;
      return email.toLowerCase() === lower || r.label.toLowerCase() === lower;
    });
    const enabledImap = matchingImap.filter((r) => r.enabled);
    if (gAccount) return { kind: 'google', accountId: gAccount.id, email: gAccount.email };
    if (enabledImap.length > 1) throw new Error('Several email accounts match. Select an account by ID or email address.');
    if (enabledImap.length === 1) {
      return { kind: 'imap', row: enabledImap[0], email: decryptConnector<EmailConfig>(enabledImap[0].encrypted_config).email };
    }
    if (matchingImap.length) throw new Error('The selected email account is disabled.');
    const restricted = allImapRows.some((r) => {
      const email = decryptConnector<EmailConfig>(r.encrypted_config).email;
      return r.id === wanted || email.toLowerCase() === lower || r.label.toLowerCase() === lower;
    });
    if (restricted) throw new Error('This assistant does not have access to that email account. Enable access in Settings → Connections.');
    throw new ConnectorNotFound();
  }
  const primaryGoogle = googleAccountFor(userId, 'gmail');
  if (primaryGoogle) return { kind: 'google', accountId: primaryGoogle.id, email: primaryGoogle.email };
  const primaryImap = imapRows[0];
  if (primaryImap?.enabled) {
    return { kind: 'imap', row: primaryImap, email: decryptConnector<EmailConfig>(primaryImap.encrypted_config).email };
  }
  throw new Error('The email connector is turned off.');
}

function formatImapAddresses(list: any[] | undefined): string {
  if (!Array.isArray(list) || !list.length) return '';
  return list
    .map((x: any) => {
      const addr = typeof x?.address === 'string' ? x.address.trim() : '';
      const name = typeof x?.name === 'string' ? x.name.trim() : '';
      if (!addr) return name;
      return name && name.toLowerCase() !== addr.toLowerCase() ? `${name} <${addr}>` : addr;
    })
    .filter(Boolean)
    .join(', ');
}

function formatImapEnvelopeRow(message: any, accountRow: ConnectorRow, accountEmail: string, folder: 'inbox' | 'sent') {
  const env = message.envelope;
  const date = env?.date;
  const from = formatImapAddresses(env?.from);
  const to = formatImapAddresses(env?.to);
  const cc = formatImapAddresses(env?.cc);
  const replyTo = formatImapAddresses(env?.replyTo);
  return {
    uid: message.uid,
    accountId: accountRow.id,
    account: accountEmail,
    source: 'imap' as const,
    folder,
    subject: env?.subject ?? '(no subject)',
    from,
    to,
    ...(cc ? { cc } : {}),
    ...(replyTo && replyTo !== from ? { replyTo } : {}),
    ...(env?.messageId ? { messageId: String(env.messageId) } : {}),
    ...(env?.inReplyTo ? { inReplyTo: String(env.inReplyTo) } : {}),
    date: date ? new Date(date).getTime() : null,
    unread: !message.flags?.has('\\Seen'),
  };
}

function buildImapSearchQuery(rawQuery: string) {
  const cleaned = rawQuery
    .replace(/\bin:(inbox|sent|anywhere|all)\b/gi, ' ')
    .replace(/\b(from|to|cc|bcc|subject):/gi, ' ')
    .replace(/[{}()"]/g, ' ')
    .trim();
  const orParts = cleaned.split(/\s+\bOR\b\s+/i).map((s) => s.trim()).filter(Boolean);
  const termQuery = (term: string) => ({ or: [{ subject: term }, { from: term }, { to: term }, { cc: term }, { body: term }] });
  const phraseQuery = (phrase: string) => {
    const words = phrase.split(/\s+/).map((w) => w.trim()).filter(Boolean);
    if (words.length <= 1) return termQuery(words[0] || rawQuery);
    return { and: words.map(termQuery) };
  };
  if (orParts.length > 1) return { or: orParts.map(phraseQuery) };
  return phraseQuery(cleaned || rawQuery);
}

async function searchImapBoxUids(client: ImapFlow, q: string, cap: number): Promise<number[]> {
  const asUids = (found: unknown) => (Array.isArray(found) ? (found as number[]) : []);
  if (client.capabilities?.has('X-GM-EXT-1')) {
    try {
      const gmQuery = q.replace(/\bin:(inbox|sent)\b/gi, '').trim() || q;
      const found = asUids(await client.search({ gmraw: gmQuery } as any, { uid: true }));
      if (found.length) return found.slice(-cap);
    } catch { /* fall back to standard IMAP search */ }
  }
  try {
    const found = asUids(await client.search(buildImapSearchQuery(q) as any, { uid: true }));
    if (found.length) return found.slice(-cap);
  } catch { /* fall back to simple search */ }
  try {
    const found = asUids(await client.search({ or: [{ subject: q }, { from: q }, { to: q }, { body: q }] }, { uid: true }));
    if (found.length) return found.slice(-cap);
  } catch {
    try {
      const found = asUids(await client.search({ subject: q }, { uid: true }));
      if (found.length) return found.slice(-cap);
    } catch { /* ignore */ }
  }
  return [];
}

async function searchImapAccount(userId: string, accountRow: ConnectorRow, q: string, cap: number, mailbox: EmailMailboxScope) {
  const config = await authenticatedEmailConfig(userId, accountRow);
  const client = imapClient(config);
  const messages: any[] = [];
  const effectiveScope: EmailMailboxScope = mailbox !== 'all'
    ? mailbox
    : /\bin:sent\b/i.test(q) && !/\bin:inbox\b/i.test(q)
      ? 'sent'
      : /\bin:inbox\b/i.test(q) && !/\bin:sent\b/i.test(q)
        ? 'inbox'
        : 'all';
  try {
    await client.connect();
    const boxes: { path: string; folder: 'inbox' | 'sent' }[] = [];
    if (effectiveScope === 'inbox' || effectiveScope === 'all') boxes.push({ path: 'INBOX', folder: 'inbox' });
    if (effectiveScope === 'sent' || effectiveScope === 'all') {
      const sentPath = await findSpecialMailbox(client, '\\Sent');
      if (sentPath) boxes.push({ path: sentPath, folder: 'sent' });
    }
    for (const box of boxes) {
      const lock = await client.getMailboxLock(box.path);
      try {
        const uids = await searchImapBoxUids(client, q, cap);
        if (!uids.length) continue;
        for await (const message of client.fetch(uids, { envelope: true, flags: true, uid: true }, { uid: true })) {
          messages.push(formatImapEnvelopeRow(message, accountRow, config.email, box.folder));
        }
      } finally { lock.release(); }
    }
  } finally { await client.logout().catch(() => undefined); }
  return messages;
}

export async function searchEmail(userId: string, query: string, limit = 15, mailbox: EmailMailboxScope = 'all', account?: string, botId?: string) {
  const q = String(query ?? '').trim().slice(0, 200);
  if (!q) throw new Error('Give a search term (subject, sender, or words in the body).');
  const cap = Math.min(Math.max(limit, 1), 30);
  const scoped = mailbox === 'sent' && !/\bin:sent\b/i.test(q) ? `in:sent ${q}` : mailbox === 'inbox' && !/\bin:inbox\b/i.test(q) ? `in:inbox ${q}` : q;
  if (account !== undefined && account.trim() !== '') {
    const target = resolveEmailTarget(userId, account, botId);
    if (target.kind === 'google') return gmailSearch(userId, scoped, cap, target.accountId);
    return (await searchImapAccount(userId, target.row, q, cap, mailbox)).sort((a, b) => (b.date ?? 0) - (a.date ?? 0)).slice(0, cap);
  }
  const tasks: Promise<any[]>[] = [];
  if (isGoogleConnected(userId, 'gmail')) tasks.push(gmailSearch(userId, scoped, cap));
  for (const r of connectorRows(userId, 'email').filter((c) => c.enabled && isConnectorAllowedForBot(c, botId))) {
    tasks.push(searchImapAccount(userId, r, q, cap, mailbox));
  }
  if (!tasks.length) throw new Error('The email connector is turned off.');
  const settled = await Promise.allSettled(tasks);
  const merged = settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  if (!merged.length && settled.every((r) => r.status === 'rejected')) {
    throw (settled[0] as PromiseRejectedResult).reason;
  }
  return merged.sort((a, b) => (b.date ?? 0) - (a.date ?? 0)).slice(0, cap);
}

async function readImapRecent(userId: string, accountRow: ConnectorRow, cap: number, mailbox: 'inbox' | 'sent') {
  const config = await authenticatedEmailConfig(userId, accountRow);
  const client = imapClient(config);
  const messages: any[] = [];
  try {
    await client.connect();
    const targetPath = mailbox === 'sent' ? (await findSpecialMailbox(client, '\\Sent')) ?? 'INBOX' : 'INBOX';
    const lock = await client.getMailboxLock(targetPath);
    try {
      const total = client.mailbox && typeof client.mailbox !== 'boolean' ? client.mailbox.exists : 0;
      if (total > 0) for await (const message of client.fetch(`${Math.max(1, total - cap + 1)}:*`, { envelope: true, flags: true, uid: true })) {
        messages.push(formatImapEnvelopeRow(message, accountRow, config.email, mailbox));
      }
    } finally { lock.release(); }
  } finally { await client.logout().catch(() => undefined); }
  return messages.reverse();
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function inspectImapBodyStructure(structure: any): { plainParts: string[]; htmlParts: string[]; attachments: string[] } {
  const plainParts: string[] = [];
  const htmlParts: string[] = [];
  const attachments: string[] = [];
  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return;
    const filename = node.dispositionParameters?.filename || node.parameters?.name;
    const isAttachment = String(node.disposition ?? '').toLowerCase() === 'attachment' || !!filename;
    if (filename) attachments.push(String(filename));
    const type = String(node.type ?? '').toLowerCase();
    const partId = node.part ? String(node.part) : '1';
    if (!Array.isArray(node.childNodes) || !node.childNodes.length) {
      if (!isAttachment) {
        if (type === 'text/plain') plainParts.push(partId);
        else if (type === 'text/html') htmlParts.push(partId);
      }
      return;
    }
    for (const child of node.childNodes) visit(child);
  };
  visit(structure);
  return { plainParts, htmlParts, attachments };
}

async function downloadImapPartText(client: ImapFlow, uid: number, part: string): Promise<string> {
  const dl = await client.download(String(uid), part, { uid: true });
  if (!dl?.content) return '';
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of dl.content) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buf);
    total += buf.length;
    if (total > 200_000) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readImapMessage(userId: string, accountRow: ConnectorRow, uid: number, mailbox: EmailMailboxScope = 'all') {
  const config = await authenticatedEmailConfig(userId, accountRow);
  const client = imapClient(config);
  try {
    await client.connect();
    const boxes: { path: string; folder: 'inbox' | 'sent' }[] = [];
    if (mailbox === 'inbox' || mailbox === 'all') boxes.push({ path: 'INBOX', folder: 'inbox' });
    if (mailbox === 'sent' || mailbox === 'all') {
      const sentPath = await findSpecialMailbox(client, '\\Sent');
      if (sentPath) boxes.push({ path: sentPath, folder: 'sent' });
    }
    for (const box of boxes) {
      const lock = await client.getMailboxLock(box.path, { readOnly: true });
      try {
        let matched: any = null;
        for await (const message of client.fetch([uid], { envelope: true, flags: true, uid: true, bodyStructure: true }, { uid: true })) {
          if (message.uid === uid) matched = message;
        }
        if (!matched) continue;
        const headerInfo = formatImapEnvelopeRow(matched, accountRow, config.email, box.folder);
        const { plainParts, htmlParts, attachments } = inspectImapBodyStructure(matched.bodyStructure);
        const texts: string[] = [];
        for (const p of plainParts.slice(0, 3)) {
          const t = (await downloadImapPartText(client, uid, p).catch(() => '')).trim();
          if (t) texts.push(t);
        }
        if (!texts.length) {
          for (const p of htmlParts.slice(0, 2)) {
            const h = await downloadImapPartText(client, uid, p).catch(() => '');
            const stripped = stripHtml(h);
            if (stripped) texts.push(stripped);
          }
        }
        const body = texts.join('\n\n').slice(0, 20_000);
        return {
          ...headerInfo,
          body,
          ...(attachments.length ? { attachments } : {}),
        };
      } finally { lock.release(); }
    }
  } finally { await client.logout().catch(() => undefined); }
  return null;
}

export async function readEmailMessage(userId: string, messageIdOrUid: string | number, mailbox: EmailMailboxScope = 'all', account?: string, botId?: string) {
  const rawId = String(messageIdOrUid ?? '').trim();
  if (!rawId) throw new Error('Pass the email `uid` (for IMAP) or `id` (for Gmail) returned by search_email or read_email.');
  const numericUid = /^\d+$/.test(rawId) ? Number(rawId) : null;
  if (account !== undefined && account.trim() !== '') {
    const target = resolveEmailTarget(userId, account, botId);
    if (target.kind === 'google') return gmailGetMessage(userId, rawId, target.accountId);
    if (!numericUid) throw new Error('IMAP messages must be requested by their numeric `uid`.');
    const found = await readImapMessage(userId, target.row, numericUid, mailbox);
    if (!found) throw new Error(`Email UID ${numericUid} was not found in ${mailbox === 'all' ? 'Inbox or Sent' : mailbox}.`);
    return found;
  }
  const imapAccounts = connectorRows(userId, 'email').filter((c) => c.enabled && isConnectorAllowedForBot(c, botId));
  if (numericUid !== null && imapAccounts.length) {
    for (const r of imapAccounts) {
      const found = await readImapMessage(userId, r, numericUid, mailbox);
      if (found) return found;
    }
  }
  if (isGoogleConnected(userId, 'gmail')) {
    return gmailGetMessage(userId, rawId);
  }
  if (!imapAccounts.length) throw new Error('The email connector is turned off.');
  throw new Error(`Email message ${rawId} was not found.`);
}

export async function readRecentEmail(userId: string, limit = 10, mailbox: 'inbox' | 'sent' = 'inbox', account?: string, botId?: string) {
  const cap = Math.min(Math.max(limit, 1), 30);
  if (account !== undefined && account.trim() !== '') {
    const target = resolveEmailTarget(userId, account, botId);
    if (target.kind === 'google') {
      return mailbox === 'sent' ? gmailSearch(userId, 'in:sent', cap, target.accountId) : gmailRecent(userId, cap, target.accountId);
    }
    return readImapRecent(userId, target.row, cap, mailbox);
  }
  const tasks: Promise<any[]>[] = [];
  if (isGoogleConnected(userId, 'gmail')) {
    tasks.push(mailbox === 'sent' ? gmailSearch(userId, 'in:sent', cap) : gmailRecent(userId, cap));
  }
  for (const r of connectorRows(userId, 'email').filter((c) => c.enabled && isConnectorAllowedForBot(c, botId))) {
    tasks.push(readImapRecent(userId, r, cap, mailbox));
  }
  if (!tasks.length) throw new Error('The email connector is turned off.');
  const settled = await Promise.allSettled(tasks);
  const merged = settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  if (!merged.length && settled.every((r) => r.status === 'rejected')) {
    throw (settled[0] as PromiseRejectedResult).reason;
  }
  return merged.sort((a, b) => (b.date ?? 0) - (a.date ?? 0)).slice(0, cap);
}
function mimeForFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.txt' || ext === '.md') return 'text/plain; charset="UTF-8"';
  if (ext === '.csv') return 'text/csv; charset="UTF-8"';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (ext === '.doc') return 'application/msword';
  return 'application/octet-stream';
}

function loadDraftAttachments(botId: string, filenames?: string[]): EmailAttachment[] {
  const names = (filenames ?? []).map((n) => String(n ?? '').trim()).filter(Boolean).slice(0, 5);
  if (!names.length) return [];
  const out: EmailAttachment[] = [];
  let totalBytes = 0;
  for (const name of names) {
    const file = readVisibleFile(botId, name);
    totalBytes += file.content.length;
    if (totalBytes > 10 * 1024 * 1024) throw new Error('Email attachments exceed the 10 MB total limit.');
    out.push({ filename: path.basename(name), contentType: mimeForFilename(name), content: file.content });
  }
  return out;
}

export async function createEmailDraft(userId: string, botId: string, recipient: string, subject: string, body: string, attachmentFilenames?: string[], localOnly = false, account?: string) {
  const id = newId('draft');
  const cleanNames = (attachmentFilenames ?? []).map((n) => String(n ?? '').trim()).filter(Boolean).slice(0, 5);
  const attachments = loadDraftAttachments(botId, cleanNames);
  let gmailDraftId: string | null = null;
  let savedIn: string | undefined;
  let target: ResolvedEmailTarget | null = null;
  if (!localOnly || (account !== undefined && account.trim() !== '')) {
    target = resolveEmailTarget(userId, account, botId);
  }
  if (!localOnly && target?.kind === 'google') {
    // Saved as a real Gmail draft too (gmail.compose). Nothing is sent.
    gmailDraftId = await gmailCreateDraft(userId, recipient.slice(0, 320), subject.slice(0, 500), body.slice(0, 100_000), target.accountId, attachments);
    savedIn = 'Gmail drafts';
  } else if (!localOnly && target?.kind === 'imap') {
    const config = await authenticatedEmailConfig(userId, target.row);
    // Best-effort: also save a copy into the IMAP Drafts folder (e.g. [Gmail]/Drafts) with attachments.
    const client = imapClient(config);
    try {
      await client.connect();
      const draftsPath = await findSpecialMailbox(client, '\\Drafts');
      if (draftsPath) {
        const rawB64Url = buildRawEmail({ from: config.email, to: recipient.slice(0, 320), subject: subject.slice(0, 500), body: body.slice(0, 100_000), attachments });
        const rawMime = Buffer.from(rawB64Url, 'base64url');
        await client.append(draftsPath, rawMime, ['\\Draft', '\\Seen']);
        savedIn = `${draftsPath} (${config.email})`;
      }
    } catch { /* local draft still succeeds */ }
    finally { await client.logout().catch(() => undefined); }
  }
  const attachmentsJson = cleanNames.length ? JSON.stringify(cleanNames) : null;
  const accountId = target ? (target.kind === 'google' ? target.accountId : target.row.id) : null;
  const accountSource = target ? target.kind : null;
  db.prepare('INSERT INTO email_drafts(id,user_id,bot_id,recipient,subject,body,created_at,gmail_draft_id,attachments_json,account_id,account_source) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, botId, recipient.slice(0, 320), subject.slice(0, 500), body.slice(0, 100_000), now(), gmailDraftId, attachmentsJson, accountId, accountSource);
  return {
    id, recipient, subject, body, status: 'draft' as const,
    ...(target ? { from: target.email } : {}),
    ...(cleanNames.length ? { attachments: cleanNames } : {}),
    ...(savedIn ? { savedIn } : {}),
  };
}

async function alreadySentTo(userId: string, recipient: string, target: ResolvedEmailTarget): Promise<boolean> {
  if (target.kind === 'google') return (await gmailSearch(userId, `in:sent to:${recipient}`, 1, target.accountId)).length > 0;
  const client = imapClient(await authenticatedEmailConfig(userId, target.row));
  try {
    await client.connect();
    const sentPath = await findSpecialMailbox(client, '\\Sent');
    if (!sentPath) throw new Error('Could not verify the Sent folder for automatic delivery.');
    const lock = await client.getMailboxLock(sentPath, { readOnly: true });
    try {
      const matching = await client.search({ to: recipient }, { uid: true });
      if (!Array.isArray(matching)) throw new Error('Could not verify prior delivery in Sent.');
      return matching.length > 0;
    } finally { lock.release(); }
  } finally { await client.logout().catch(() => undefined); }
}

function targetForDraft(userId: string, draft: { bot_id?: string; account_id?: string | null; account_source?: string | null }, botId?: string): ResolvedEmailTarget {
  const effectiveBotId = botId ?? draft.bot_id;
  if (draft.account_source === 'google' && draft.account_id) {
    const g = googleAccountFor(userId, 'gmail', draft.account_id);
    if (!g) throw new Error('The Google account for this draft is no longer connected.');
    return { kind: 'google', accountId: g.id, email: g.email };
  }
  if (draft.account_source === 'imap' && draft.account_id) {
    const r = row(userId, 'email', draft.account_id);
    if (!r) throw new Error('The email account for this draft is no longer connected.');
    if (!r.enabled) throw new Error('The email account for this draft is disabled.');
    if (!isConnectorAllowedForBot(r, effectiveBotId)) throw new Error('This assistant does not have access to that email account. Enable access in Settings → Connections.');
    return { kind: 'imap', row: r, email: decryptConnector<EmailConfig>(r.encrypted_config).email };
  }
  return resolveEmailTarget(userId, undefined, effectiveBotId);
}

export async function sendEmailDraft(userId: string, draftId: string, checkSent = false, botId?: string) {
  const draft = db.prepare("SELECT * FROM email_drafts WHERE id=? AND user_id=? AND status='draft'").get(draftId, userId) as any;
  if (!draft) throw new Error('Draft not found or already sent.');
  const target = targetForDraft(userId, draft, botId);
  if (checkSent && await alreadySentTo(userId, draft.recipient, target)) {
    throw new Error('The recipient already appears in Sent. No new message was sent.');
  }
  const attachmentNames: string[] = (() => {
    try { return draft.attachments_json ? JSON.parse(draft.attachments_json) : []; } catch { return []; }
  })();
  const attachments = loadDraftAttachments(draft.bot_id, attachmentNames);
  if (target.kind === 'google') {
    let messageId: string;
    try {
      messageId = draft.gmail_draft_id
        ? await gmailSendDraft(userId, draft.gmail_draft_id, target.accountId)
        : await gmailSend(userId, draft.recipient, draft.subject, draft.body, target.accountId, attachments);
    } catch (error) {
      // The Gmail draft may have been deleted in Gmail; send the stored copy instead.
      if (!draft.gmail_draft_id) throw error;
      messageId = await gmailSend(userId, draft.recipient, draft.subject, draft.body, target.accountId, attachments);
    }
    db.prepare("UPDATE email_drafts SET status='sent',sent_at=? WHERE id=? AND status='draft'").run(now(), draft.id);
    return { sent: true, id: draft.id, messageId, from: target.email, via: 'gmail', ...(attachmentNames.length ? { attachments: attachmentNames } : {}) };
  }
  const config = await authenticatedEmailConfig(userId, target.row);
  const transport = smtpTransport(config);
  try {
    const info = await transport.sendMail({
      from: config.email,
      to: draft.recipient,
      subject: draft.subject,
      text: draft.body,
      ...(attachments.length ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType })) } : {}),
    });
    db.prepare("UPDATE email_drafts SET status='sent',sent_at=? WHERE id=? AND status='draft'").run(now(), draft.id);
    return { sent: true, id: draft.id, messageId: info.messageId, from: config.email, ...(attachmentNames.length ? { attachments: attachmentNames } : {}) };
  } finally {
    transport.close();
  }
}
