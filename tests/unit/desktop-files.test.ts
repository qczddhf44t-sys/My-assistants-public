import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-files-test-'));
const token = 'test-desktop-token-0123456789abcdef';
const received: Array<{ auth?: string; body: any }> = [];

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    received.push({ auth: req.headers.authorization, body });
    const screen = String(body.screen ?? 'default');
    const name = String(body.args?.name ?? '');
    const bytes = Buffer.from(String(body.args?.base64 ?? ''), 'base64');
    const out = JSON.stringify({
      ok: true,
      path: `/data/${screen}/${name}`,
      relative_path: name,
      size: bytes.length,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(out);
  });
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address() as { port: number };

process.env.DB_PATH = path.join(temp, 'test.db');
process.env.FILES_PATH = path.join(temp, 'files');
process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef';
process.env.COMPUTER_PROVIDER = 'self-hosted';
process.env.DESKTOP_URL = `http://127.0.0.1:${port}`;
process.env.DESKTOP_TOKEN = token;

const { normalizeDesktopDestination, stageFileToDesktop } = await import('../../server/src/desktop-files.js');
const { saveArtifact } = await import('../../server/src/artifacts.js');
const { toolMap, policyFor } = await import('../../server/src/agent/tools.js');
const { classifyTool } = await import('../../server/src/action-gate.js');
const { db, now } = await import('../../server/src/db.js');

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(temp, { recursive: true, force: true });
});

test('normalizeDesktopDestination validates relative paths and defaults under library/', () => {
  assert.equal(normalizeDesktopDestination('portrait.png'), 'library/portrait.png');
  assert.equal(normalizeDesktopDestination('portrait.png', 'uploads/sara.png'), 'uploads/sara.png');
  assert.throws(() => normalizeDesktopDestination('portrait.png', '/etc/passwd'));
  assert.throws(() => normalizeDesktopDestination('portrait.png', '../escape.png'));
  assert.throws(() => normalizeDesktopDestination('portrait.png', '.hidden.png'));
});

test('stageFileToDesktop sends stage_file to desktop bridge and returns desktop_path', async () => {
  received.length = 0;
  const payload = Buffer.from('fake-png-bytes');
  const res = await stageFileToDesktop('bot_creator1', 'sara.png', payload);
  assert.equal(res.ok, true);
  assert.equal(res.filename, 'sara.png');
  assert.equal(res.desktop_path, '/data/bot_creator1/library/sara.png');
  assert.equal(res.relative_path, 'library/sara.png');
  assert.equal(res.size, payload.length);
  assert.equal(received.length, 1);
  assert.equal(received[0].auth, `Bearer ${token}`);
  assert.equal(received[0].body.screen, 'bot_creator1');
  assert.equal(received[0].body.action, 'stage_file');
  assert.equal(received[0].body.args.name, 'library/sara.png');
  assert.equal(Buffer.from(received[0].body.args.base64, 'base64').toString(), 'fake-png-bytes');
});

test('copy_file_to_desktop tool stages a Library file and is allowed by policy and action gate', async () => {
  received.length = 0;
  const userId = 'usr_desktop_test';
  const botId = 'bot_desktop_test';
  const ts = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 't@example.com', 'Tester', ts);
  db.prepare("INSERT OR IGNORE INTO bots(id,user_id,name,label,avatar_color,is_primary,created_at) VALUES (?,?,?,?,?,1,?)").run(botId, userId, 'Content Creator', '', 'black', ts);

  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const saved = saveArtifact(botId, 'portrait.png', png);

  assert.equal(classifyTool('copy_file_to_desktop', { filename: saved.name }).action, false);
  assert.equal(policyFor(userId, 'copy_file_to_desktop', { filename: saved.name }, botId).decision, 'allow');

  const tool = toolMap.get('copy_file_to_desktop');
  assert.ok(tool, 'copy_file_to_desktop tool should be registered');
  const result = await tool.impl({ filename: saved.name }, {
    userId,
    botId,
    jobId: 'job_test',
    depth: 0,
    enqueueBotMessage: () => {},
  });
  const parsed = JSON.parse(String(result.output));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.desktop_path, `/data/${botId}/library/${saved.name}`);
  assert.match(parsed.tip, /Ctrl\+L/);
  assert.equal(received.length, 1);
  assert.deepEqual(Buffer.from(received[0].body.args.base64, 'base64'), png);
});
