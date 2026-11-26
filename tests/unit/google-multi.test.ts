import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-google-multi-'));
Object.assign(process.env, {
  SESSION_SECRET: 'test-session-secret-google-multi-1234',
  HOST: '127.0.0.1',
  DEV_LOGIN: '1',
  NODE_ENV: 'test',
  APP_URL: 'http://localhost:5173',
  DB_PATH: path.join(temp, 'test.db'),
  FILES_PATH: path.join(temp, 'files'),
});

const { db, now } = await import('../../server/src/db.js');
const {
  extractGoogleClientJson,
  saveGoogleClient,
  startGoogleOAuth,
  completeGoogleOAuth,
  googleStatus,
  setPrimaryGoogleAccount,
  disconnectGoogleAccount,
  gmailRecent,
  googleAgenda,
} = await import('../../server/src/google.js');

const userId = 'u-google-multi';
db.prepare('INSERT INTO users(id, email, name, created_at) VALUES (?, ?, ?, ?)')
  .run(userId, 'owner@example.com', 'Owner', now());

test('extractGoogleClientJson parses web and installed Google Cloud JSON formats', () => {
  const webJson = JSON.stringify({
    web: {
      client_id: '111-web.apps.googleusercontent.com',
      client_secret: 'GOCSPX-web-secret-12345',
    },
  });
  assert.deepEqual(extractGoogleClientJson(webJson), {
    clientId: '111-web.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-web-secret-12345',
  });

  const installedJson = JSON.stringify({
    installed: {
      client_id: '222-inst.apps.googleusercontent.com',
      client_secret: 'GOCSPX-inst-secret-12345',
    },
  });
  assert.deepEqual(extractGoogleClientJson(installedJson), {
    clientId: '222-inst.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-inst-secret-12345',
  });

  assert.throws(() => extractGoogleClientJson('not-json'), /Invalid JSON/);
  assert.throws(() => extractGoogleClientJson('{}'), /client_id/);
});

test('multi-account Gmail & Calendar OAuth, primary switching, merged reads, and per-account disconnect', async () => {
  saveGoogleClient(userId, '1234-multi.apps.googleusercontent.com', 'GOCSPX-multi-secret-9999');

  const s1 = startGoogleOAuth(userId);
  const u1 = new URL(s1.url);
  assert.equal(u1.searchParams.get('prompt'), 'select_account consent');
  assert.equal(u1.searchParams.get('login_hint'), null);

  const sHint = startGoogleOAuth(userId, { loginHint: 'work@gmail.com' });
  assert.equal(new URL(sHint.url).searchParams.get('login_hint'), 'work@gmail.com');

  const origFetch = globalThis.fetch;
  let tokenTurn = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href = String(input);
    if (href === 'https://oauth2.googleapis.com/token') {
      tokenTurn += 1;
      const tag = tokenTurn === 1 ? 'ONE' : 'TWO';
      return new Response(JSON.stringify({
        access_token: `ya29.${tag}`,
        refresh_token: `1//refresh-${tag}`,
        expires_in: 3600,
        scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar.events',
      }), { status: 200 });
    }
    if (href === 'https://openidconnect.googleapis.com/v1/userinfo') {
      const email = tokenTurn === 1 ? 'personal@gmail.com' : 'work@gmail.com';
      return new Response(JSON.stringify({ email }), { status: 200 });
    }
    if (href.includes('/gmail/v1/users/me/messages?')) {
      return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), { status: 200 });
    }
    if (href.includes('/gmail/v1/users/me/messages/m1')) {
      return new Response(JSON.stringify({
        id: 'm1',
        internalDate: String(Date.now()),
        labelIds: ['INBOX', 'UNREAD'],
        snippet: 'Hello world',
        payload: { headers: [{ name: 'Subject', value: 'Hi' }, { name: 'From', value: 'alice@example.com' }] },
      }), { status: 200 });
    }
    if (href.includes('/calendar/v3/calendars/primary/events?')) {
      const startIso = new Date(Date.now() + 3600_000).toISOString();
      const endIso = new Date(Date.now() + 7200_000).toISOString();
      return new Response(JSON.stringify({
        items: [{ id: 'ev1', summary: 'Standup', start: { dateTime: startIso }, end: { dateTime: endIso } }],
      }), { status: 200 });
    }
    if (href.startsWith('https://oauth2.googleapis.com/revoke')) {
      return new Response('{}', { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${href}`);
  }) as typeof fetch;

  try {
    await completeGoogleOAuth(s1.state, 'code-1');
    await completeGoogleOAuth(sHint.state, 'code-2');

    const st = googleStatus(userId);
    assert.equal(st.connected, true);
    assert.equal(st.accounts.length, 2);
    assert.equal(st.accounts[0].email, 'personal@gmail.com');
    assert.equal(st.accounts[0].isPrimary, true);
    assert.equal(st.accounts[1].email, 'work@gmail.com');
    assert.equal(st.accounts[1].isPrimary, false);

    // Merged Gmail & Calendar reads return items from both accounts.
    const msgs = await gmailRecent(userId, 10);
    assert.equal(msgs.length, 2);
    assert.deepEqual(msgs.map((m) => m.account).sort(), ['personal@gmail.com', 'work@gmail.com']);

    const events = await googleAgenda(userId, Date.now(), Date.now() + 86_400_000);
    assert.equal(events.length, 2);

    // Switch primary to work@gmail.com
    const afterPrimary = setPrimaryGoogleAccount(userId, st.accounts[1].id);
    assert.equal(afterPrimary.email, 'work@gmail.com');
    assert.equal(afterPrimary.accounts[0].email, 'work@gmail.com');
    assert.equal(afterPrimary.accounts[0].isPrimary, true);

    // Disconnect primary; remaining account is promoted to primary automatically.
    const afterDisconnect = await disconnectGoogleAccount(userId, afterPrimary.accounts[0].id);
    assert.equal(afterDisconnect.accounts.length, 1);
    assert.equal(afterDisconnect.email, 'personal@gmail.com');
    assert.equal(afterDisconnect.accounts[0].isPrimary, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});
