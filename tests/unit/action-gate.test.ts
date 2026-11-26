import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-gate-'));
Object.assign(process.env, { SESSION_SECRET: 'test-session-secret', DB_PATH: path.join(temp, 'test.db'), FILES_PATH: path.join(temp, 'files'), ASSISTANT_CODEX_HOME: path.join(temp, 'codex'), DEV_LOGIN: '1', HOST: '127.0.0.1', COMPUTER_PROVIDER: 'disabled', MODEL_PROVIDER: 'codex', JOB_TIMEOUT_MS: '3000', NODE_ENV: 'test' });
const { db } = await import('../../server/src/db.js');
const { initSubagents } = await import('../../server/src/agent/subagents.js'); initSubagents();
const { initRooms } = await import('../../server/src/agent/rooms.js'); initRooms();
const { setTestModel } = await import('../../server/src/providers/model.js');
const { enqueue, startWorker, stopWorker } = await import('../../server/src/agent/loop.js');
const { jobById } = await import('../../server/src/jobs.js');
const { listRows } = await import('../../server/src/store.js');
const { toolMap, policyFor } = await import('../../server/src/agent/tools.js');
const { classifyTool, explicitlyRequested, isConfirmation, gateOn } = await import('../../server/src/action-gate.js');
const { api } = await import('../../server/src/routes.js');
const { Hono } = await import('hono');
const app = new Hono().route('/api', api);
const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@assistant.local', name: 'Tester' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const user = db.prepare('SELECT * FROM users').get() as any;
const request = (url: string, method = 'GET', body?: unknown) => app.request('/api' + url, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const bot = async (name: string) => ((await (await request('/bots', 'POST', { name })).json()) as any).bot;
const output = (text: string, calls: any[] = []) => ({ type: 'response.completed', response: { output: [...(text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] : []), ...calls], usage: { input_tokens: 1, output_tokens: 1 } } });
const call = (name: string, args: any) => ({ type: 'function_call', call_id: randomUUID(), name, arguments: JSON.stringify(args) });
let handler: (req: any) => AsyncGenerator<any> = async function* () { yield output('ok'); };
setTestModel({ name: 'gate-test', stream(req: any) { return handler(req); } });
startWorker();
async function until(fn: () => unknown, limit = 7000) { const end = Date.now() + limit; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timed out'); }
const finished = async (id: string) => { await until(() => ['completed', 'waiting_input', 'waiting_approval', 'paused', 'cancelled', 'failed'].includes(jobById(id)!.state)); return jobById(id)!; };
after(() => { stopWorker(); setTestModel(undefined); db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

/** Replace save_file with a counter so nothing touches disk. */
function countSaves() {
  const original = toolMap.get('save_file')!;
  const state = { n: 0, restore: () => toolMap.set('save_file', original) };
  toolMap.set('save_file', { ...original, impl: async () => { state.n++; return { output: 'saved', summary: 'Saved the file' }; } });
  return state;
}

test('classification: side effects are actions, lookups are not, unknown tools are gated', () => {
  for (const t of ['shell', 'mac_shell', 'save_file', 'open_browser', 'computer_click', 'send_email', 'draft_email', 'send_to_bot', 'post_to_group', 'create_calendar_event', 'create_routine', 'remember', 'GMAIL_SEND_EMAIL', 'SLACK_SEND_MESSAGE', 'SOME_NEW_TOOL', 'COMPOSIO_REMOTE_BASH_TOOL']) assert.equal(classifyTool(t, {}).action, true, t);
  for (const t of ['read_email', 'search_web', 'read_web', 'agenda', 'recall', 'list_files', 'ask_user', 'GMAIL_FETCH_EMAILS', 'GOOGLECALENDAR_LIST_EVENTS', 'COMPOSIO_SEARCH_TOOLS']) assert.equal(classifyTool(t, {}).action, false, t);
  assert.equal(classifyTool('GMAIL_SEND_EMAIL', {}).kind, 'mail');
  assert.equal(classifyTool('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }, { tool_slug: 'SLACK_SEND_MESSAGE' }] }).kind, 'message');
});

test('intent check is conservative: explicit verb + target passes, vague, negated or past questions do not', () => {
  assert.equal(explicitlyRequested('Send the email to Sam', 'mail'), true);
  assert.equal(explicitlyRequested('open the browser on lemonde.fr', 'browser'), true);
  assert.equal(explicitlyRequested('run the tests with npm', 'shell'), true);
  assert.equal(explicitlyRequested('save the file as notes.md', 'file'), true);
  assert.equal(explicitlyRequested('Envoie le mail à Sam', 'mail'), true);
  assert.equal(explicitlyRequested('remember that I like tea', 'memory'), true);
  assert.equal(explicitlyRequested('open Spotify', 'computer', { app: 'Spotify' }), true);
  assert.equal(explicitlyRequested('fix the bug in report.md', 'file'), true);
  assert.equal(explicitlyRequested('schedule a call tomorrow at 3pm', 'calendar'), true);
  assert.equal(explicitlyRequested('click on Sign In', 'computer'), true);
  assert.equal(explicitlyRequested('typecheck the repo', 'shell'), true);
  assert.equal(explicitlyRequested('can you handle this?', 'mail'), false);
  assert.equal(explicitlyRequested('look into my emails', 'mail'), false);
  assert.equal(explicitlyRequested("don't send the email yet", 'mail'), false);
  assert.equal(explicitlyRequested('did you send the email?', 'mail'), false);
  assert.equal(explicitlyRequested('send the email', 'shell'), false);
  assert.equal(isConfirmation('do it'), true); assert.equal(isConfirmation('Yes!'), true); assert.equal(isConfirmation('yes but change the title'), false);
});

test('gate is on by default and overrides "Never ask"', async () => {
  const b = await bot('Defaults');
  assert.equal(gateOn(b.id), true);
  assert.equal(b.actionGate, true);
  db.prepare("UPDATE bots SET permission_mode='never_ask' WHERE id=?").run(b.id);
  assert.equal(policyFor(user.id, 'send_email', {}, b.id).decision, 'ask');
  assert.equal(policyFor(user.id, 'send_email', {}, b.id).autoApproved, false);
});

test('blocked background action: a routine turn cannot act and leaves a proposal card', async () => {
  const b = await bot('Background'); const saves = countSaves();
  let n = 0; handler = async function* () { yield ++n === 1 ? output('', [call('save_file', { filename: 'digest.md', content: 'x' })]) : output('I proposed saving the digest.'); };
  const id = enqueue(b.id, { type: 'routine', routineId: 'r1', name: 'Digest', prompt: 'Save the digest file' })!;
  assert.equal((await finished(id)).state, 'completed');
  assert.equal(saves.n, 0);
  const card = listRows(b.id).find((r) => r.body.type === 'card' && (r.body as any).gate);
  assert.ok(card, 'gate card shown');
  assert.match((card!.body as any).title, /^Blocked: wants to write a file\. Say or type 'do it' to allow\.$/);
  assert.ok(db.prepare("SELECT 1 FROM tool_audit WHERE bot_id=? AND summary LIKE 'Blocked%'").get(b.id), 'blocked action is logged');
  // Bot-to-bot handoff is background too.
  n = 0; const id2 = enqueue(b.id, { type: 'bot', fromBotId: 'x', fromName: 'Other', text: 'save the file now', depth: 1 })!;
  assert.equal((await finished(id2)).state, 'completed'); assert.equal(saves.n, 0);
  // Typing "do it" approves only that one pending proposal, which then runs exactly once.
  const r = await request(`/bots/${b.id}/messages`, 'POST', { text: 'do it' }); assert.equal(r.status, 200);
  await until(() => saves.n === 1);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(saves.n, 1);
  saves.restore();
});

test('allowed explicit request: the user asked for exactly that action', async () => {
  const b = await bot('Explicit'); const saves = countSaves();
  let n = 0; handler = async function* () { yield ++n === 1 ? output('', [call('save_file', { filename: 'notes.md', content: 'x' })]) : output('Saved.'); };
  const id = enqueue(b.id, { type: 'user', text: 'Save the file notes.md with my notes' })!;
  assert.equal((await finished(id)).state, 'completed');
  assert.equal(saves.n, 1);
  assert.equal(listRows(b.id).some((r) => r.body.type === 'card' && (r.body as any).gate), false);
  saves.restore();
});

test('blocked vague request, then confirm-card approval runs just that action', async () => {
  const b = await bot('Vague'); const saves = countSaves();
  let n = 0; handler = async function* () { yield ++n === 1 ? output('', [call('save_file', { filename: 'plan.md', content: 'x' })]) : output('Done.'); };
  const id = enqueue(b.id, { type: 'user', text: 'Can you sort out my week?' })!;
  assert.equal((await finished(id)).state, 'waiting_approval');
  assert.equal(saves.n, 0);
  const card = listRows(b.id).find((r) => r.body.type === 'card' && (r.body as any).gate)!;
  assert.equal((card.body as any).status, 'pending');
  // The Yes button on the confirm card approves this one action.
  const r = await request(`/approvals/${(card.body as any).approvalId}`, 'POST', { decision: 'allow' }); assert.equal(r.status, 200);
  assert.equal((await finished(id)).state, 'completed');
  assert.equal(saves.n, 1);
  saves.restore();
});

test('settings: global and per-bot switches; routines are paused while the gate is on', async () => {
  assert.deepEqual(await (await request('/settings/action-gate')).json(), { enabled: true });
  const b = await bot('Switch');
  const p = await request(`/bots/${b.id}`, 'PATCH', { actionGate: false }); assert.equal(((await p.json()) as any).bot.actionGate, false);
  assert.equal(gateOn(b.id), false);
  await request(`/bots/${b.id}`, 'PATCH', { actionGate: true });
  const { runRoutine, initRoutines } = await import('../../server/src/routines.js'); initRoutines(enqueue);
  db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES ('rt_gate',?,'Daily','do things','0 9 * * *','Europe/Paris',1,0)").run(b.id);
  const before = (db.prepare('SELECT COUNT(*) n FROM jobs WHERE bot_id=?').get(b.id) as any).n;
  runRoutine('rt_gate');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM jobs WHERE bot_id=?').get(b.id) as any).n, before, 'paused routine did not start a job');
  assert.ok(db.prepare("SELECT 1 FROM routines WHERE id='rt_gate' AND enabled=1").get(), 'routine data kept');
  const off = await request('/settings/action-gate', 'PUT', { enabled: false }); assert.deepEqual(await off.json(), { enabled: false });
  assert.equal(gateOn(b.id), false);
  await request('/settings/action-gate', 'PUT', { enabled: true });
});
