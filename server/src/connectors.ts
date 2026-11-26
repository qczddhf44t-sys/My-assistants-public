import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import path from 'node:path';
import { db, now } from './db.js';
import { decryptConnector, encryptConnector } from './connector-crypto.js';
import { fetchCalendar, type CalendarEvent } from './calendar.js';
import { localAgendaForUser } from './calendar-local.js';
import { newId } from './lib/ids.js';
import { buildRawEmail, gmailCreateDraft, gmailRecent, gmailSearch, gmailSend, gmailSendDraft, googleAgenda, googleStatus, isGoogleConnected, type EmailAttachment } from './google.js';
import { envSearchProvider, searchWeb, type SearchProviderId } from './read-web.js';
import { readVisibleFile } from './bot-resources.js';
import { githubTestToken } from './github.js';

export type WebSearchProvider = Exclude<SearchProviderId, 'duckduckgo'>;
export interface CalendarConfig { url: string }
export interface EmailConfig { email: string; imapHost: string; imapPort: number; imapSecure: boolean; smtpHost: string; smtpPort: number; smtpSecure: boolean; username: string; password: string }
export interface WebSearchConfig { provider: WebSearchProvider; apiKey?: string; baseUrl?: string }
export interface GitHubConfig { token: string; login?: string }
export type ConnectorKind = 'calendar' | 'email' | 'web_search' | 'github';

db.exec(`
CREATE TABLE IF NOT EXISTS private_connectors (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  encrypted_config TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id,kind)
);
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
}

function row(userId: string, kind: ConnectorKind) { return db.prepare('SELECT * FROM private_connectors WHERE user_id=? AND kind=?').get(userId, kind) as any; }
export function connectorStatus(userId: string) {
  const calendar = row(userId, 'calendar');
  const email = row(userId, 'email');
  const ws = row(userId, 'web_search');
  const gh = row(userId, 'github');
  const emailConfig = email ? decryptConnector<EmailConfig>(email.encrypted_config) : null;
  const wsConfig = ws ? decryptConnector<WebSearchConfig>(ws.encrypted_config) : null;
  const ghConfig = gh ? decryptConnector<GitHubConfig>(gh.encrypted_config) : null;
  const envWs = envSearchProvider();
  return {
    calendar: { configured: !!calendar, enabled: !!calendar?.enabled },
    email: { configured: !!email, enabled: !!email?.enabled, address: emailConfig?.email ?? null },
    webSearch: {
      configured: !!(ws || envWs),
      enabled: ws ? !!ws.enabled : !!envWs,
      provider: wsConfig?.provider ?? envWs?.provider ?? null,
      source: ws ? ('ui' as const) : envWs ? ('env' as const) : null,
    },
    github: { configured: !!gh, enabled: !!gh?.enabled, login: ghConfig?.login ?? null },
    google: (({ connected, email: address, gmail, calendar }) => ({ connected, email: address, gmail, calendar }))(googleStatus(userId)),
  };
}
export function saveConnector(userId: string, kind: ConnectorKind, config: CalendarConfig | EmailConfig | WebSearchConfig | GitHubConfig, enabled: boolean) {
  db.prepare(`INSERT INTO private_connectors(user_id,kind,enabled,encrypted_config,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id,kind) DO UPDATE SET enabled=excluded.enabled,encrypted_config=excluded.encrypted_config,updated_at=excluded.updated_at`)
    .run(userId, kind, enabled ? 1 : 0, encryptConnector(config), now());
  return connectorStatus(userId);
}
export function githubTokenForUser(userId: string): string {
  const gh = row(userId, 'github');
  if (!gh?.enabled) throw new Error('GitHub is not connected yet. Add a Personal Access Token in Settings → Connections → GitHub.');
  const cfg = decryptConnector<GitHubConfig>(gh.encrypted_config);
  if (!cfg.token) throw new Error('GitHub token is missing. Reconnect in Settings → Connections → GitHub.');
  return cfg.token;
}
export async function testGitHubConnection(userId: string, overrideToken?: string) {
  const token = overrideToken?.trim() || githubTokenForUser(userId);
  return githubTestToken(token);
}
export function setConnectorEnabled(userId: string, kind: ConnectorKind, enabled: boolean) {
  const result = db.prepare('UPDATE private_connectors SET enabled=?,updated_at=? WHERE user_id=? AND kind=?').run(enabled ? 1 : 0, now(), userId, kind);
  if (!result.changes) throw new Error('Set up this connector before turning it on.');
  return connectorStatus(userId);
}
export function removeConnector(userId: string, kind: ConnectorKind) { db.prepare('DELETE FROM private_connectors WHERE user_id=? AND kind=?').run(userId, kind); }

export async function webSearchForUser(userId: string, query: string, signal?: AbortSignal, days?: number) {
  const ws = row(userId, 'web_search');
  if (ws?.enabled) {
    const cfg = decryptConnector<WebSearchConfig>(ws.encrypted_config);
    return searchWeb(query, signal, { provider: cfg.provider, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, days });
  }
  return searchWeb(query, signal, { days });
}

export async function testWebSearchConnection(userId: string, override?: Partial<WebSearchConfig>) {
  let provider = override?.provider;
  let apiKey = override?.apiKey?.trim();
  let baseUrl = override?.baseUrl?.trim();
  if (!provider || (provider !== 'searxng' && !apiKey) || (provider === 'searxng' && !baseUrl)) {
    const ws = row(userId, 'web_search');
    if (ws) {
      const cfg = decryptConnector<WebSearchConfig>(ws.encrypted_config);
      provider = provider ?? cfg.provider;
      apiKey = apiKey || cfg.apiKey;
      baseUrl = baseUrl || cfg.baseUrl;
    } else {
      const envWs = envSearchProvider();
      if (envWs) {
        provider = provider ?? envWs.provider;
        apiKey = apiKey || envWs.apiKey;
        baseUrl = baseUrl || envWs.baseUrl;
      }
    }
  }
  if (!provider) throw new Error('Select a search provider and paste an API key first.');
  const res = await searchWeb('Aix-en-Provence', undefined, { provider, apiKey, baseUrl });
  return { ok: true as const, provider: res.provider, results: res.results.length, sample: res.results.slice(0, 3).map((r) => ({ title: r.title, url: r.url })) };
}

export async function agendaForUser(userId: string, days = 7): Promise<CalendarEvent[]> {
  const from = Date.now() - 86_400_000;
  const to = Date.now() + Math.max(1, Math.min(days, 31)) * 86_400_000;
  let events: CalendarEvent[] = [];
  const config = row(userId, 'calendar');
  const useGoogle = isGoogleConnected(userId, 'calendar');
  let fromGoogle = false;
  if (useGoogle) {
    try { events = await googleAgenda(userId, from, to); fromGoogle = true; }
    catch (error) { if (!config?.enabled) throw error; } // fall back to the ICS subscription
  }
  if (!fromGoogle && config?.enabled) {
    events = await fetchCalendar(decryptConnector<CalendarConfig>(config.encrypted_config).url, from, to);
  }
  const local = localAgendaForUser(userId, from, to);
  return [...events, ...local].sort((a, b) => a.start - b.start).slice(0, 100);
}

export async function testCalendarConnection(userId: string, url?: string) {
  const raw = String(url ?? '').trim();
  let target = raw;
  if (!target) {
    const config = row(userId, 'calendar');
    if (!config) throw new Error('Save a private HTTPS ICS URL first, or paste one to test.');
    target = decryptConnector<CalendarConfig>(config.encrypted_config).url;
  }
  const events = await fetchCalendar(target, Date.now() - 86_400_000, Date.now() + 7 * 86_400_000);
  return { ok: true as const, events: events.length, sample: events.slice(0, 3).map((e) => ({ title: e.title, start: e.start })) };
}

export async function testEmailConfig(config: EmailConfig) {
  const client = imapClient(config);
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const total = client.mailbox && typeof client.mailbox !== 'boolean' ? client.mailbox.exists : 0;
      return { ok: true as const, address: config.email, inbox: total };
    } finally { lock.release(); }
  } catch (error) {
    const msg = String((error as Error)?.message ?? '');
    if (/AUTHENTICATIONFAILED|Invalid credentials|Application-specific password/i.test(msg)) {
      throw new Error('Google rejected the sign-in. Make sure 2-Step Verification is on and you pasted a 16-letter Gmail App Password (not your regular Gmail password).', { cause: error });
    }
    throw error;
  } finally { await client.logout().catch(() => undefined); }
}

export async function testEmailConnection(userId: string) {
  return testEmailConfig(emailConfig(userId));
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

export async function searchEmail(userId: string, query: string, limit = 15, mailbox: EmailMailboxScope = 'all') {
  const q = String(query ?? '').trim().slice(0, 200);
  if (!q) throw new Error('Give a search term (subject, sender, or words in the body).');
  if (isGoogleConnected(userId, 'gmail')) {
    const scoped = mailbox === 'sent' && !/\bin:sent\b/i.test(q) ? `in:sent ${q}` : mailbox === 'inbox' && !/\bin:inbox\b/i.test(q) ? `in:inbox ${q}` : q;
    return gmailSearch(userId, scoped, limit);
  }
  const config = emailConfig(userId);
  const client = imapClient(config);
  const messages: any[] = [];
  const cap = Math.min(Math.max(limit, 1), 30);
  try {
    await client.connect();
    const boxes: { path: string; folder: 'inbox' | 'sent' }[] = [];
    if (mailbox === 'inbox' || mailbox === 'all') boxes.push({ path: 'INBOX', folder: 'inbox' });
    if (mailbox === 'sent' || mailbox === 'all') {
      const sentPath = await findSpecialMailbox(client, '\\Sent');
      if (sentPath) boxes.push({ path: sentPath, folder: 'sent' });
    }
    for (const box of boxes) {
      const lock = await client.getMailboxLock(box.path);
      try {
        let uids: number[] = [];
        const asUids = (found: unknown) => (Array.isArray(found) ? found as number[] : []);
        try {
          const found = await client.search({ or: [{ subject: q }, { from: q }, { to: q }, { body: q }] }, { uid: true });
          uids = asUids(found).slice(-cap);
        } catch {
          const found = await client.search({ subject: q }, { uid: true });
          uids = asUids(found).slice(-cap);
        }
        if (!uids.length) continue;
        for await (const message of client.fetch(uids, { envelope: true, flags: true, uid: true })) {
          const date = message.envelope?.date;
          messages.push({
            uid: message.uid,
            folder: box.folder,
            subject: message.envelope?.subject ?? '(no subject)',
            from: message.envelope?.from?.map((x: any) => x.address).filter(Boolean).join(', ') ?? '',
            to: message.envelope?.to?.map((x: any) => x.address).filter(Boolean).join(', ') ?? '',
            date: date ? new Date(date).getTime() : null,
            unread: !message.flags?.has('\\Seen'),
          });
        }
      } finally { lock.release(); }
    }
  } finally { await client.logout().catch(() => undefined); }
  return messages.sort((a, b) => (b.date ?? 0) - (a.date ?? 0)).slice(0, cap);
}

function emailConfig(userId: string): EmailConfig {
  const config = row(userId, 'email');
  if (!config?.enabled) throw new Error('The email connector is turned off.');
  return decryptConnector<EmailConfig>(config.encrypted_config);
}
function imapClient(config: EmailConfig) { return new ImapFlow({ host: config.imapHost, port: config.imapPort, secure: config.imapSecure, auth: { user: config.username, pass: config.password }, logger: false }); }
export async function readRecentEmail(userId: string, limit = 10, mailbox: 'inbox' | 'sent' = 'inbox') {
  if (isGoogleConnected(userId, 'gmail')) {
    return mailbox === 'sent' ? gmailSearch(userId, 'in:sent', limit) : gmailRecent(userId, limit);
  }
  const config = emailConfig(userId); const client = imapClient(config); const messages: any[] = [];
  const cap = Math.min(Math.max(limit, 1), 30);
  try {
    await client.connect();
    const targetPath = mailbox === 'sent' ? (await findSpecialMailbox(client, '\\Sent')) ?? 'INBOX' : 'INBOX';
    const lock = await client.getMailboxLock(targetPath);
    try {
      const total = client.mailbox && typeof client.mailbox !== 'boolean' ? client.mailbox.exists : 0;
      if (total > 0) for await (const message of client.fetch(`${Math.max(1, total - cap + 1)}:*`, { envelope: true, flags: true })) {
        const date = message.envelope?.date;
        messages.push({
          uid: message.uid,
          folder: mailbox,
          subject: message.envelope?.subject ?? '(sans objet)',
          from: message.envelope?.from?.map((x) => x.address).filter(Boolean).join(', ') ?? '',
          to: message.envelope?.to?.map((x) => x.address).filter(Boolean).join(', ') ?? '',
          date: date ? new Date(date).getTime() : null,
          unread: !message.flags?.has('\\Seen'),
        });
      }
    } finally { lock.release(); }
  } finally { await client.logout().catch(() => undefined); }
  return messages.reverse();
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

export async function createEmailDraft(userId: string, botId: string, recipient: string, subject: string, body: string, attachmentFilenames?: string[], localOnly = false) {
  const id = newId('draft');
  const cleanNames = (attachmentFilenames ?? []).map((n) => String(n ?? '').trim()).filter(Boolean).slice(0, 5);
  const attachments = loadDraftAttachments(botId, cleanNames);
  let gmailDraftId: string | null = null;
  let savedIn: string | undefined;
  if (!localOnly && isGoogleConnected(userId, 'gmail')) {
    // Saved as a real Gmail draft too (gmail.compose). Nothing is sent.
    gmailDraftId = await gmailCreateDraft(userId, recipient.slice(0, 320), subject.slice(0, 500), body.slice(0, 100_000), undefined, attachments);
    savedIn = 'Gmail drafts';
  } else if (!localOnly) {
    const config = emailConfig(userId);
    // Best-effort: also save a copy into the IMAP Drafts folder (e.g. [Gmail]/Drafts) with attachments.
    const client = imapClient(config);
    try {
      await client.connect();
      const draftsPath = await findSpecialMailbox(client, '\\Drafts');
      if (draftsPath) {
        const rawB64Url = buildRawEmail({ from: config.email, to: recipient.slice(0, 320), subject: subject.slice(0, 500), body: body.slice(0, 100_000), attachments });
        const rawMime = Buffer.from(rawB64Url, 'base64url');
        await client.append(draftsPath, rawMime, ['\\Draft', '\\Seen']);
        savedIn = `${draftsPath} (IMAP drafts)`;
      }
    } catch { /* local draft still succeeds */ }
    finally { await client.logout().catch(() => undefined); }
  }
  const attachmentsJson = cleanNames.length ? JSON.stringify(cleanNames) : null;
  db.prepare('INSERT INTO email_drafts(id,user_id,bot_id,recipient,subject,body,created_at,gmail_draft_id,attachments_json) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, userId, botId, recipient.slice(0, 320), subject.slice(0, 500), body.slice(0, 100_000), now(), gmailDraftId, attachmentsJson);
  return {
    id, recipient, subject, body, status: 'draft' as const,
    ...(cleanNames.length ? { attachments: cleanNames } : {}),
    ...(savedIn ? { savedIn } : {}),
  };
}
async function alreadySentTo(userId: string, recipient: string): Promise<boolean> {
  if (isGoogleConnected(userId, 'gmail')) return (await gmailSearch(userId, `in:sent to:${recipient}`, 1)).length > 0;
  const client = imapClient(emailConfig(userId));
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

export async function sendEmailDraft(userId: string, draftId: string, checkSent = false) {
  const draft = db.prepare("SELECT * FROM email_drafts WHERE id=? AND user_id=? AND status='draft'").get(draftId, userId) as any;
  if (!draft) throw new Error('Draft not found or already sent.');
  if (checkSent && await alreadySentTo(userId, draft.recipient)) {
    throw new Error('The recipient already appears in Sent. No new message was sent.');
  }
  const attachmentNames: string[] = (() => {
    try { return draft.attachments_json ? JSON.parse(draft.attachments_json) : []; } catch { return []; }
  })();
  const attachments = loadDraftAttachments(draft.bot_id, attachmentNames);
  if (isGoogleConnected(userId, 'gmail')) {
    let messageId: string;
    try {
      messageId = draft.gmail_draft_id ? await gmailSendDraft(userId, draft.gmail_draft_id) : await gmailSend(userId, draft.recipient, draft.subject, draft.body, undefined, attachments);
    } catch (error) {
      // The Gmail draft may have been deleted in Gmail; send the stored copy instead.
      if (!draft.gmail_draft_id) throw error;
      messageId = await gmailSend(userId, draft.recipient, draft.subject, draft.body, undefined, attachments);
    }
    db.prepare("UPDATE email_drafts SET status='sent',sent_at=? WHERE id=? AND status='draft'").run(now(), draft.id);
    return { sent: true, id: draft.id, messageId, via: 'gmail', ...(attachmentNames.length ? { attachments: attachmentNames } : {}) };
  }
  const config = emailConfig(userId);
  const transport = nodemailer.createTransport({ host: config.smtpHost, port: config.smtpPort, secure: config.smtpSecure, auth: { user: config.username, pass: config.password }, logger: false, debug: false });
  const info = await transport.sendMail({
    from: config.email,
    to: draft.recipient,
    subject: draft.subject,
    text: draft.body,
    ...(attachments.length ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType })) } : {}),
  });
  db.prepare("UPDATE email_drafts SET status='sent',sent_at=? WHERE id=? AND status='draft'").run(now(), draft.id);
  return { sent: true, id: draft.id, messageId: info.messageId, ...(attachmentNames.length ? { attachments: attachmentNames } : {}) };
}
