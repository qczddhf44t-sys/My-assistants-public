import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-connectors-test-'));
Object.assign(process.env, {
  SESSION_SECRET: 'test-session-secret',
  DB_PATH: path.join(temp, 'test.db'),
  FILES_PATH: path.join(temp, 'files'),
  DEV_LOGIN: '1',
  HOST: '127.0.0.1',
  COMPUTER_PROVIDER: 'disabled',
  NODE_ENV: 'test',
});

const { db } = await import('../../server/src/db.js');
const { env } = await import('../../server/src/env.js');
const { api } = await import('../../server/src/routes.js');
const { connectorsApi } = await import('../../server/src/routes-connectors.js');
const { googleApi } = await import('../../server/src/google.js');
const { githubTokenForUser, connectorStatus, createEmailDraft, webSearchForUser } = await import('../../server/src/connectors.js');
const { Hono } = await import('hono');

const app = new Hono()
  .route('/api/google', googleApi)
  .route('/api/connectors', connectorsApi)
  .route('/api', api);

const loginRes = await app.request('/api/auth/dev', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'multi@assistant.local', name: 'Multi Tester' }),
});
assert.equal(loginRes.status, 200);
const cookie = loginRes.headers.get('set-cookie')!.split(';')[0];
const user = db.prepare('SELECT id FROM users LIMIT 1').get() as { id: string };

async function req(url: string, method = 'GET', body?: unknown) {
  return app.request('/api' + url, {
    method,
    headers: { cookie, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

after(() => {
  db.close();
  fs.rmSync(temp, { recursive: true, force: true });
});

test('multiple web search connectors: add, switch primary, toggle, and remove', async () => {
  const r1 = await req('/connectors/web_search', 'POST', {
    provider: 'tavily',
    apiKey: 'tvly-primary-key-123456',
    label: 'Work Search',
    enabled: true,
  });
  assert.equal(r1.status, 200);
  const s1 = await r1.json() as any;
  assert.equal(s1.webSearch.accounts.length, 1);
  assert.equal(s1.webSearch.accounts[0].primary, true);
  assert.equal(s1.webSearch.accounts[0].label, 'Work Search');

  const r2 = await req('/connectors/web_search', 'POST', {
    provider: 'brave',
    apiKey: 'BSA-secondary-key-123456',
    label: 'Personal Brave',
    enabled: true,
  });
  assert.equal(r2.status, 200);
  const s2 = await r2.json() as any;
  assert.equal(s2.webSearch.accounts.length, 2);
  const secondId = s2.webSearch.accounts.find((a: any) => a.label === 'Personal Brave').id;

  const promoted = await (await req(`/connectors/web_search/${secondId}/primary`, 'PUT')).json() as any;
  assert.equal(promoted.webSearch.provider, 'brave');
  assert.equal(promoted.webSearch.accounts[0].id, secondId);
  assert.equal(promoted.webSearch.accounts[0].primary, true);

  const disabled = await (await req(`/connectors/web_search/${secondId}`, 'PATCH', { enabled: false })).json() as any;
  assert.equal(disabled.webSearch.provider, 'tavily');

  const removed = await (await req(`/connectors/web_search/${secondId}`, 'DELETE')).json() as any;
  assert.equal(removed.webSearch.accounts.length, 1);
});

test('assistant search budgets are enforced across connections and reset monthly', async (t) => {
  const root = '/connectors/web_search';
  assert.equal((await app.request('/api' + root + '/budgets')).status, 401);
  const add = async (provider: 'tavily' | 'serper', label: string) => {
    const response = await req(root, 'POST', { provider, label, apiKey: `${label}-key-123456` });
    assert.equal(response.status, 200);
    const status = await response.json() as ReturnType<typeof connectorStatus>;
    const id = status.webSearch.accounts.find(account => account.label === label)!.id;
    t.after(async () => { await req(`${root}/${id}`, 'DELETE'); });
    return id;
  };
  const tavily = await add('tavily', 'Budget Tavily');
  const secondTavily = await add('tavily', 'Budget Tavily 2');
  const serper = await add('serper', 'Budget Serper');
  const setLimit = (provider: string, monthlyLimit: unknown) => req(`${root}/budgets/${provider}`, 'PUT', { monthlyLimit });
  assert.equal((await setLimit('tavily', -1)).status, 400);
  assert.equal((await setLimit('tavily', 1.5)).status, 400);
  assert.equal((await setLimit('tavily', 1)).status, 200);
  assert.equal((await setLimit('serper', 0)).status, 200);

  let searches = 0;
  let rejectSearch = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === 'https://api.tavily.com/usage') {
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer Budget Tavily-key-123456');
      return Response.json({ account: { plan_usage: 724, plan_limit: 1000 }, secret: 'must not be forwarded' });
    }
    searches++;
    if (rejectSearch) return new Response(null, { status: 429 });
    return Response.json(url === 'https://api.tavily.com/search'
      ? { results: [{ url: 'https://example.com/' }] }
      : { organic: [{ link: 'https://example.com/' }] });
  });
  const usage = await req(`${root}/tavily-usage?accountId=${tavily}`);
  assert.deepEqual(await usage.json(), { used: 724, limit: 1000 });
  assert.equal((await req(`${root}/tavily-usage?accountId=${serper}`)).status, 404);
  const search = (id: string) => webSearchForUser(user.id, 'test budget', undefined, undefined, id);
  const concurrent = await Promise.allSettled([search(tavily), search(secondTavily)]);
  assert.equal(concurrent[0].status, 'fulfilled');
  assert.equal(concurrent[1].status, 'rejected');
  if (concurrent[1].status === 'rejected') assert.match(concurrent[1].reason.message, /Tavily monthly assistant limit reached/);
  await assert.rejects(search(serper), /Serper monthly assistant limit reached/);
  assert.equal(searches, 1);

  const previousEnvKey = env.tavilyApiKey;
  const botsRestricted = db.prepare("UPDATE private_connectors SET allowed_bot_ids=? WHERE user_id=? AND kind='web_search'");
  try {
    env.tavilyApiKey = 'fixture-server-tavily-key';
    botsRestricted.run('[]', user.id);
    await assert.rejects(webSearchForUser(user.id, 'test fallback budget', undefined, undefined, undefined, 'bot-test'),
      /Tavily monthly assistant limit reached/);
    assert.equal(searches, 1);
  } finally {
    env.tavilyApiKey = previousEnvKey;
    botsRestricted.run(null, user.id);
  }

  db.prepare("UPDATE web_search_budgets SET month='2000-01' WHERE user_id=? AND provider='tavily'").run(user.id);
  await search(secondTavily);
  const budgets = await (await req(root + '/budgets')).json() as { provider: string; used: number; monthlyLimit: number | null }[];
  assert.deepEqual(budgets.map(({ provider, used, monthlyLimit }) => ({ provider, used, monthlyLimit })), [
    { provider: 'tavily', used: 1, monthlyLimit: 1 },
    { provider: 'serper', used: 0, monthlyLimit: 0 },
  ]);

  assert.equal((await setLimit('serper', 1)).status, 200);
  rejectSearch = true;
  await assert.rejects(search(serper), /Serper search failed \(429\)/);
  rejectSearch = false;
  await search(serper);
  await assert.rejects(search(serper), /Serper monthly assistant limit reached/);
  assert.equal((await setLimit('serper', null)).status, 200);
  await search(serper);
});

test('multiple GitHub accounts: add, resolve by label or ID, switch primary, and disable guard', async () => {
  const r1 = await req('/connectors/github', 'POST', {
    token: 'ghp_personal_token_12345',
    label: 'Personal GH',
    verify: false,
    enabled: true,
  });
  assert.equal(r1.status, 200);
  const r2 = await req('/connectors/github', 'POST', {
    token: 'ghp_work_token_67890',
    label: 'Work GH',
    verify: false,
    enabled: true,
  });
  assert.equal(r2.status, 200);
  const status = await r2.json() as any;
  assert.equal(status.github.accounts.length, 2);
  const work = status.github.accounts.find((a: any) => a.label === 'Work GH');

  assert.equal(githubTokenForUser(user.id), 'ghp_personal_token_12345');
  assert.equal(githubTokenForUser(user.id, 'Work GH'), 'ghp_work_token_67890');
  assert.equal(githubTokenForUser(user.id, work.id), 'ghp_work_token_67890');

  await req(`/connectors/github/${work.id}/primary`, 'PUT');
  assert.equal(githubTokenForUser(user.id), 'ghp_work_token_67890');

  await req(`/connectors/github/${work.id}`, 'PATCH', { enabled: false });
  assert.throws(() => githubTokenForUser(user.id, work.id), /disabled/i);
});

test('multiple calendar ICS subscriptions can be managed independently', async () => {
  const c1 = await req('/connectors/calendar', 'POST', {
    url: 'https://cal.example.test/work.ics',
    label: 'Work Calendar',
    enabled: true,
  });
  assert.equal(c1.status, 200);
  const c2 = await req('/connectors/calendar', 'POST', {
    url: 'https://cal.example.test/family.ics',
    label: 'Family Calendar',
    enabled: true,
  });
  assert.equal(c2.status, 200);
  const status = await c2.json() as any;
  assert.equal(status.calendar.accounts.length, 2);
  assert.deepEqual(
    status.calendar.accounts.map((a: any) => a.label).sort(),
    ['Family Calendar', 'Work Calendar'],
  );
});

test('multiple email accounts store custom IMAP/SMTP settings safely without leaking passwords', async () => {
  const e1 = await req('/connectors/email', 'POST', {
    label: 'Fastmail',
    email: 'me@fastmail.test',
    imapHost: 'imap.fastmail.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.fastmail.com',
    smtpPort: 465,
    smtpSecure: true,
    username: 'me@fastmail.test',
    password: 'super-secret-imap-password',
    enabled: true,
  });
  assert.equal(e1.status, 200);

  const e2 = await req('/connectors/email', 'POST', {
    label: 'Custom Domain',
    email: 'work@company.test',
    imapHost: 'mail.company.test',
    imapPort: 143,
    imapSecure: false,
    smtpHost: 'smtp.company.test',
    smtpPort: 587,
    smtpSecure: false,
    username: 'work-imap',
    password: 'super-secret-company-password',
    smtpUsername: 'work-smtp',
    smtpPassword: 'super-secret-smtp-password',
    enabled: true,
  });
  assert.equal(e2.status, 200);
  const status = await e2.json() as any;
  assert.equal(status.email.accounts.length, 2);

  const company = status.email.accounts.find((a: any) => a.address === 'work@company.test');
  const settingsRes = await req(`/connectors/email/${company.id}/settings`);
  assert.equal(settingsRes.status, 200);
  const settings = await settingsRes.json() as any;
  assert.equal(settings.email, 'work@company.test');
  assert.equal(settings.imapPort, 143);
  assert.equal(settings.imapSecure, false);
  assert.equal(settings.smtpPort, 587);
  assert.equal(settings.smtpSecure, false);
  assert.equal(settings.username, 'work-imap');
  assert.equal(settings.smtpUsername, 'work-smtp');
  assert.equal('password' in settings, false);
  assert.equal('smtpPassword' in settings, false);

  const msStatus = await req('/connectors/email/microsoft');
  assert.equal(msStatus.status, 200);
  assert.deepEqual(await msStatus.json(), { clientConfigured: false });
});

test('multiple Google OAuth clients can be added, switched as default, used for sign-in, and removed', async () => {
  const g1 = await req('/google/client', 'PUT', {
    label: 'Personal Cloud',
    clientId: '111111111111-personal.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-personal-secret-123456',
  });
  assert.equal(g1.status, 200);
  const g2 = await req('/google/client', 'PUT', {
    label: 'Work Cloud',
    clientId: '222222222222-work.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-work-secret-123456',
  });
  assert.equal(g2.status, 200);
  const status = await g2.json() as any;
  assert.equal(status.clients.length, 2);
  const workClient = status.clients.find((c: any) => c.label === 'Work Cloud');
  assert.ok(workClient);

  const startWork = await req('/google/oauth/start', 'POST', { clientId: workClient.id });
  assert.equal(startWork.status, 200);
  const { url } = await startWork.json() as { url: string };
  assert.ok(url.includes('222222222222-work.apps.googleusercontent.com'));

  const setDef = await req(`/google/clients/${workClient.id}/default`, 'PUT');
  assert.equal(setDef.status, 200);
  const defStatus = await setDef.json() as any;
  assert.equal(defStatus.clients[0].id, workClient.id);
  assert.equal(defStatus.clients[0].isDefault, true);

  const delRes = await req(`/google/clients/${workClient.id}`, 'DELETE');
  assert.equal(delRes.status, 200);
  const afterDel = await delRes.json() as any;
  assert.equal(afterDel.clients.length, 1);
  assert.equal(afterDel.clients[0].label, 'Personal Cloud');
});

test('per-bot connector access blocks unauthorized bots and allows only selected bots', async () => {
  const botA = await (await req('/bots', 'POST', { name: 'School Bot' })).json() as { bot: { id: string } };
  const botB = await (await req('/bots', 'POST', { name: 'Other Bot' })).json() as { bot: { id: string } };

  const added = await (await req('/connectors/email', 'POST', {
    label: 'Yahoo School',
    email: 'you@example.com',
    imapHost: 'imap.mail.yahoo.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.mail.yahoo.com',
    smtpPort: 465,
    smtpSecure: true,
    username: 'you@example.com',
    password: 'yahoo-app-password-secret',
    enabled: true,
  })).json() as any;
  const yahoo = added.email.accounts.find((a: any) => a.address === 'you@example.com');
  assert.ok(yahoo);
  assert.equal(yahoo.allowedBotIds, null);

  // Restrict to no bots
  const noneRes = await req(`/connectors/email/${yahoo.id}/bots`, 'PUT', { allowedBotIds: [] });
  assert.equal(noneRes.status, 200);
  assert.equal(connectorStatus(user.id, botA.bot.id).email.accounts.some((a) => a.id === yahoo.id), false);
  assert.equal(connectorStatus(user.id, botB.bot.id).email.accounts.some((a) => a.id === yahoo.id), false);
  await assert.rejects(
    () => createEmailDraft(user.id, botA.bot.id, 'test@example.com', 'Hi', 'Body', undefined, true, 'you@example.com'),
    /does not have access/i,
  );

  // Allow only School Bot
  const allowA = await req(`/connectors/email/${yahoo.id}/bots`, 'PUT', { allowedBotIds: [botA.bot.id] });
  assert.equal(allowA.status, 200);
  assert.equal(connectorStatus(user.id, botA.bot.id).email.accounts.some((a) => a.id === yahoo.id), true);
  assert.equal(connectorStatus(user.id, botB.bot.id).email.accounts.some((a) => a.id === yahoo.id), false);

  const draftA = await createEmailDraft(user.id, botA.bot.id, 'prof@example.edu', 'Question', 'Bonjour', undefined, true, 'you@example.com');
  assert.equal(draftA.from, 'you@example.com');
  await assert.rejects(
    () => createEmailDraft(user.id, botB.bot.id, 'prof@example.edu', 'Question', 'Bonjour', undefined, true, 'you@example.com'),
    /does not have access/i,
  );
});
