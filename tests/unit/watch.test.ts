import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';

const temp = mkdtempSync(join(tmpdir(), 'assistant-watch-'));
Object.assign(process.env, {
  DB_PATH: join(temp, 'assistant.db'), FILES_PATH: join(temp, 'files'),
  SESSION_SECRET: 'watch-integration-tests-session-key', OWNER_EMAIL: 'owner@assistant.local',
  COMPUTER_PROVIDER: 'disabled', NODE_ENV: 'test',
});
const { db } = await import('../../server/src/db.js');
const { createSession } = await import('../../server/src/lib/auth.js');
const { watchApi } = await import('../../server/src/routes-watch.js');
const { api } = await import('../../server/src/routes.js');
const { initSubagents } = await import('../../server/src/agent/subagents.js');
const { initRooms } = await import('../../server/src/agent/rooms.js');
const { stopWorker } = await import('../../server/src/agent/loop.js');
stopWorker();
initSubagents();
initRooms();
const app = new Hono();
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('owner', 'owner@assistant.local', 'Owner', Date.now());
app.get('/test-session', c => { createSession(c, 'owner'); return c.json({ ok: true }); });
app.route('/api/watch/v1', watchApi);
app.route('/api', api);
after(() => { db.close(); rmSync(temp, { recursive: true, force: true }); });

test('Watch can read and post through the shared app, with independent revocable access and safe retry', async () => {
  const cookie = (await app.request('/test-session')).headers.get('set-cookie')!.split(';')[0];
  const pairing = '/api/watch/v1/pair';
  assert.equal((await app.request(pairing, { method: 'POST' })).status, 401);
  const paired = await app.request(pairing, { method: 'POST', headers: { cookie } });
  assert.equal(paired.status, 200);
  const { token } = await paired.json() as { token: string };
  const authorization = 'Bearer ' + token;
  const { bot } = await (await app.request('/api/bots', {
    method: 'POST', headers: { cookie }, body: JSON.stringify({ name: 'Test assistant' }),
  })).json() as { bot: { id: string } };
  const prefix = '/api/watch/v1';
  const roster = await app.request(prefix + '/bots', { headers: { authorization } });
  assert.equal(roster.status, 200);
  assert.equal((await app.request('/api/bots', { headers: { authorization } })).status, 401);
  assert.equal((await app.request(prefix + '/jobs', { headers: { authorization } })).status, 200);
  const message = {
    method: 'POST', headers: { authorization, 'Idempotency-Key': '281d5b53-5754-42c2-b444-546c3b39b6da' },
    body: JSON.stringify({ text: 'Watch test' }),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await app.request(prefix + '/bots/' + bot.id + '/messages', message)).status, 200);
  }
  const transcript = await app.request('/api/bots/' + bot.id + '/rows', { headers: { cookie } });
  const { rows } = await transcript.json() as { rows: { body: { text?: string } }[] };
  assert.equal(rows.filter(r => r.body.text === 'Watch test').length, 1);

  // Test Watch interactive approval card & question card rendering + resolution
  const { appendRow } = await import('../../server/src/store.js');
  const approvalCard = appendRow(bot.id, 'card', {
    type: 'card',
    card: 'approval',
    approvalId: 'apr_watch_1',
    title: 'Allow Test assistant to write a file?',
    detail: 'filename: watch-notes.md',
    tool: 'save_file',
    status: 'pending',
  });
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)').run(
    'apr_watch_1',
    bot.id,
    approvalCard.seq,
    'call_watch_1',
    'save_file',
    'pending',
    Date.now(),
  );
  appendRow(bot.id, 'card', {
    type: 'card',
    card: 'question',
    question: 'Which format do you prefer?',
    options: ['Markdown', 'PDF'],
    status: 'pending',
  });

  const watchRowsRes = await app.request(prefix + '/bots/' + bot.id + '/rows', { headers: { authorization } });
  assert.equal(watchRowsRes.status, 200);
  const watchRows = ((await watchRowsRes.json()) as { rows: any[] }).rows;
  const watchApproval = watchRows.find(r => r.approvalId === 'apr_watch_1');
  assert.ok(watchApproval, 'Watch receives structured pending approval card');
  assert.equal(watchApproval.cardType, 'approval');
  const watchQuestion = watchRows.find(r => r.cardType === 'question');
  assert.ok(watchQuestion, 'Watch receives structured pending question card');
  assert.deepEqual(watchQuestion.options, ['Markdown', 'PDF']);

  // Approve directly from Watch
  const approveRes = await app.request(`${prefix}/bots/${bot.id}/approvals/apr_watch_1`, {
    method: 'POST',
    headers: { authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'allow' }),
  });
  assert.equal(approveRes.status, 200);
  const updatedApproval = db.prepare('SELECT status FROM approvals WHERE id = ?').get('apr_watch_1') as { status: string };
  assert.equal(updatedApproval.status, 'allowed');

  // Test automatic Watch reinstall notification endpoint when user action is required
  const notifyRes = await app.request(prefix + '/reinstall-notify', {
    method: 'POST',
    headers: { authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'action_required',
      message: 'Unlock your iPhone and Apple Watch to finish automatic renewal.',
    }),
  });
  assert.equal(notifyRes.status, 200);
  const afterNotifyRows = ((await (await app.request('/api/bots/' + bot.id + '/rows', { headers: { cookie } })).json()) as { rows: any[] }).rows;
  assert.ok(afterNotifyRows.some(r => r.body.type === 'notice' && String(r.body.text).includes('Apple Watch Reinstall Needs You')));

  assert.equal((await app.request(pairing, { method: 'DELETE', headers: { cookie } })).status, 200);
  assert.equal((await app.request(prefix + '/bots', { headers: { authorization } })).status, 401);
});
