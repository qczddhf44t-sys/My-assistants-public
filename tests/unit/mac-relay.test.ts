import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Hono } from 'hono';

const tempDir = fs.mkdtempSync(path.join('/tmp', 'mac-relay-tests-'));
const appOrigin = 'http://localhost:5173';

Object.assign(process.env, {
  SESSION_SECRET: 'test-mac-relay-session-secret-123456',
  DB_PATH: path.join(tempDir, 'test.db'),
  FILES_PATH: path.join(tempDir, 'files'),
  ASSISTANT_CODEX_HOME: path.join(tempDir, 'codex'),
  DEV_LOGIN: '1',
  HOST: '127.0.0.1',
  APP_URL: appOrigin,
  OWNER_EMAIL: 'owner@assistant.local',
  COMPUTER_PROVIDER: 'disabled',
  MODEL_PROVIDER: 'codex',
  NODE_ENV: 'test',
});

const { db, now } = await import('../../server/src/db.js');
const { createSession } = await import('../../server/src/lib/auth.js');
const {
  attachMacRelay,
  macRelayApi,
  macRelayStatus,
  requestMacAction,
  startMacPairing,
  exchangeMacPairingCode,
  updateMacPermissions,
  revokeMacDevice,
  resolveApprovedMacPath,
  atomicWriteApprovedFile,
  getRelayMetrics,
} = await import('../../server/src/mac-relay.js');
const { macCompanionCall } = await import('../../server/src/providers/computer.js');

const app = new Hono();
app.route('/api/mac-relay', macRelayApi);
app.route('/api/mac-companion', macRelayApi);

const httpServer = new EventEmitter() as unknown as http.Server;
attachMacRelay(httpServer);
const allSockets = new Set<Duplex>();

/**
 * Create an in-memory linked Duplex socket pair that supports Node's http.IncomingMessage
 * and `ws` WebSocketServer.handleUpgrade without requiring kernel TCP sockets.
 */
function createSocketPair(): [Duplex, Duplex] {
  class MemSocket extends Duplex {
    peer!: MemSocket;
    remoteAddress = '127.0.0.1';
    remotePort = 54321;
    constructor() {
      super({ allowHalfOpen: false });
    }
    override _read() {}
    override _write(chunk: any, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      if (this.peer && !this.peer.destroyed) {
        this.peer.push(Buffer.from(chunk));
      }
      callback();
    }
    override _final(callback: (error?: Error | null) => void) {
      if (this.peer && !this.peer.destroyed) {
        this.peer.push(null);
      }
      callback();
      setImmediate(() => {
        if (!this.destroyed) this.destroy();
        if (this.peer && !this.peer.destroyed) this.peer.destroy();
      });
    }
    override _destroy(err: Error | null, callback: (error: Error | null) => void) {
      const peer = this.peer;
      if (peer && !peer.destroyed) {
        setImmediate(() => {
          if (!peer.destroyed) {
            peer.push(null);
            peer.destroy();
          }
        });
      }
      callback(err);
    }
    setTimeout() { return this; }
    setNoDelay() { return this; }
    setKeepAlive() { return this; }
  }

  const sideA = new MemSocket();
  const sideB = new MemSocket();
  sideA.peer = sideB;
  sideB.peer = sideA;
  allSockets.add(sideA);
  allSockets.add(sideB);
  return [sideA, sideB];
}

function connectWsUpgrade(
  pathSuffix = '/api/mac-relay',
  headers: Record<string, string> = {},
  protocols?: string | string[],
): Promise<{ ok: true; ws: WebSocket } | { ok: false; statusCode: number }> {
  return new Promise((resolve) => {
    let pair: [Duplex, Duplex] | null = null;
    const ws = new WebSocket(`ws://127.0.0.1:8787${pathSuffix}`, protocols, {
      headers,
      closeTimeout: 50,
      createConnection: () => {
        pair = createSocketPair();
        const [clientSocket, serverSocket] = pair;
        let reqBuf = Buffer.alloc(0);
        const onHandshake = (chunk: Buffer) => {
          reqBuf = Buffer.concat([reqBuf, chunk]);
          const idx = reqBuf.indexOf('\r\n\r\n');
          if (idx === -1) return;
          serverSocket.off('data', onHandshake);
          const headerBlock = reqBuf.subarray(0, idx).toString('utf8');
          const rest = reqBuf.subarray(idx + 4);
          const lines = headerBlock.split('\r\n');
          const [method, reqUrl] = (lines.shift() ?? 'GET / HTTP/1.1').split(' ');
          const parsedHeaders: Record<string, string> = {};
          for (const line of lines) {
            const colon = line.indexOf(':');
            if (colon > 0) {
              parsedHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
            }
          }
          const req = new http.IncomingMessage(serverSocket as any);
          req.method = method;
          req.url = reqUrl;
          req.headers = parsedHeaders;
          httpServer.emit('upgrade', req, serverSocket, rest);
        };
        serverSocket.on('data', onHandshake);
        setImmediate(() => clientSocket.emit('connect'));
        return clientSocket as any;
      },
    });
    ws.on('close', () => {
      if (pair) {
        pair[0].destroy();
        pair[1].destroy();
      }
    });
    let settled = false;
    ws.on('open', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, ws });
    });
    ws.on('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      ws.terminate();
      resolve({ ok: false, statusCode: res.statusCode ?? 0 });
    });
    ws.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, statusCode: 0 });
    });
  });
}

const ownerUser = { id: 'usr_owner_test', email: 'owner@assistant.local' };
db.prepare('INSERT INTO users(id, email, name, created_at) VALUES (?, ?, ?, ?)').run(
  ownerUser.id,
  ownerUser.email,
  'Owner',
  now(),
);
const nonOwnerId = 'usr_non_owner_test';
db.prepare('INSERT INTO users(id, email, name, created_at) VALUES (?, ?, ?, ?)').run(
  nonOwnerId,
  'intruder@example.com',
  'Intruder',
  now(),
);
const sessionHelperApp = new Hono();
sessionHelperApp.get('/session/:uid', (c) => {
  createSession(c, c.req.param('uid'));
  return c.json({ ok: true });
});
const ownerCookie = (await sessionHelperApp.request(`/session/${ownerUser.id}`)).headers.get('set-cookie')!.split(';')[0];
const nonOwnerCookie = (await sessionHelperApp.request(`/session/${nonOwnerId}`)).headers.get('set-cookie')!.split(';')[0];

function controlFetch(
  endpoint: string,
  opts: {
    method?: string;
    cookie?: string;
    origin?: string | null;
    contentType?: string | null;
    secFetchSite?: string;
    body?: unknown;
  } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.cookie !== undefined) {
    if (opts.cookie) headers.cookie = opts.cookie;
  } else {
    headers.cookie = ownerCookie;
  }
  if (opts.origin !== null) {
    headers.Origin = opts.origin ?? appOrigin;
  }
  if (opts.contentType !== null) {
    headers['Content-Type'] = opts.contentType ?? 'application/json';
  }
  if (opts.secFetchSite) {
    headers['Sec-Fetch-Site'] = opts.secFetchSite;
  }
  return app.request(`/api/mac-relay${endpoint}`, {
    method: opts.method ?? 'POST',
    headers,
    body:
      opts.body === undefined
        ? opts.method === 'GET'
          ? undefined
          : JSON.stringify({})
        : typeof opts.body === 'string'
          ? opts.body
          : JSON.stringify(opts.body),
  });
}

after(() => {
  revokeMacDevice();
  for (const s of allSockets) {
    try { s.destroy(); } catch {}
  }
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
  for (const h of (process as any)._getActiveHandles?.() ?? []) {
    if (h?.unref) h.unref();
  }
});

test('1. Unauthorized WebSocket relay connection rejection & pairing token lifecycle', async () => {
  // Missing Authorization header -> 401
  const noAuth = await connectWsUpgrade('/api/mac-relay');
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.statusCode, 401);

  // Forged Bearer credential -> 401
  const badAuth = await connectWsUpgrade('/api/mac-relay', {
    Authorization: 'Bearer macd_forged_invalid_token_1234567890',
  });
  assert.equal(badAuth.ok, false);
  assert.equal(badAuth.statusCode, 401);

  // Start pairing and exchange code for a real credential
  const { pairingCode } = startMacPairing(ownerUser.id, 'Test MacBook');
  const exchanged = exchangeMacPairingCode(pairingCode, 'Test MacBook');
  assert.ok(exchanged.credential.startsWith('macd_'));
  assert.equal(exchanged.enabled, false);

  // Single-use pairing code cannot be reused!
  assert.throws(
    () => exchangeMacPairingCode(pairingCode, 'Replay Attempt'),
    /Invalid or expired pairing code/,
  );

  // Credential in URL query string -> rejected 401 even if valid credential!
  const urlTokenAttempt = await connectWsUpgrade(`/api/mac-relay?token=${encodeURIComponent(exchanged.credential)}`, {
    Authorization: `Bearer ${exchanged.credential}`,
  });
  assert.equal(urlTokenAttempt.ok, false);
  assert.equal(urlTokenAttempt.statusCode, 401);

  // Browser Origin header on /api/mac-relay -> rejected 403 even with valid credential!
  const browserOriginAttempt = await connectWsUpgrade('/api/mac-relay', {
    Authorization: `Bearer ${exchanged.credential}`,
    Origin: 'https://evil.example',
  });
  assert.equal(browserOriginAttempt.ok, false);
  assert.equal(browserOriginAttempt.statusCode, 403);

  // Legacy token-in-subprotocol -> rejected 401
  const subprotoAttempt = await connectWsUpgrade(
    '/api/mac-relay',
    { Authorization: `Bearer ${exchanged.credential}` },
    exchanged.credential,
  );
  assert.equal(subprotoAttempt.ok, false);
  assert.equal(subprotoAttempt.statusCode, 401);

  // Valid connection with Authorization: Bearer <credential> and mac-relay.v1 subprotocol succeeds
  const validConn = await connectWsUpgrade(
    '/api/mac-relay',
    { Authorization: `Bearer ${exchanged.credential}` },
    'mac-relay.v1',
  );
  assert.equal(validConn.ok, true);
  assert.equal(macRelayStatus().connected, true);

  // Single-active-connection replacement: connecting a second socket cleanly closes the first with 4001
  const closedPromise = new Promise<number>((resolve) => {
    validConn.ws.on('close', (code) => resolve(code));
  });
  const secondConn = await connectWsUpgrade(
    '/api/mac-relay',
    { Authorization: `Bearer ${exchanged.credential}` },
    'mac-relay.v1',
  );
  assert.equal(secondConn.ok, true);
  const replacedCode = await closedPromise;
  assert.equal(replacedCode, 4001);
  secondConn.ws.close();
  await new Promise((r) => setTimeout(r, 20));

  // Revoking credential prevents subsequent connection
  revokeMacDevice(ownerUser.id);
  const afterRevoke = await connectWsUpgrade('/api/mac-relay', {
    Authorization: `Bearer ${exchanged.credential}`,
  });
  assert.equal(afterRevoke.ok, false);
  assert.equal(afterRevoke.statusCode, 401);
});

test('2. Unauthorized, non-owner, and missing-CSRF browser control rejection', async () => {
  const endpoints = ['/status', '/permissions', '/control', '/pair/start', '/emergency-stop', '/revoke'];

  for (const ep of endpoints) {
    // Unauthenticated (no session cookie) -> 401
    const unauth = await controlFetch(ep, { cookie: '' });
    assert.equal(unauth.status, 401, `Expected 401 for unauthenticated ${ep}`);

    // Authenticated non-owner -> 403
    const nonOwner = await controlFetch(ep, { cookie: nonOwnerCookie });
    assert.equal(nonOwner.status, 403, `Expected 403 for non-owner ${ep}`);

    // Missing Origin header on POST -> 403 (CSRF protection)
    const missingOrigin = await controlFetch(ep, { origin: null });
    assert.equal(missingOrigin.status, 403, `Expected 403 for missing Origin on ${ep}`);

    // Disallowed cross-origin Origin header -> 403
    const wrongOrigin = await controlFetch(ep, { origin: 'https://attacker.example' });
    assert.equal(wrongOrigin.status, 403, `Expected 403 for untrusted Origin on ${ep}`);

    // Sec-Fetch-Site: cross-site -> 403
    const crossSite = await controlFetch(ep, { secFetchSite: 'cross-site' });
    assert.equal(crossSite.status, 403, `Expected 403 for cross-site Sec-Fetch-Site on ${ep}`);

    // Form Content-Type (text/plain) -> 403
    const badContentType = await controlFetch(ep, { contentType: 'text/plain', body: '{}' });
    assert.equal(badContentType.status, 403, `Expected 403 for text/plain Content-Type on ${ep}`);
  }

  // Tool execution with non-owner userId is also rejected
  await assert.rejects(
    () => macCompanionCall('status', {}, { userId: nonOwnerId }),
    /Unauthorized: Mac companion actions are restricted to the owner/,
  );
});

test('3. Unsupported action, malformed payload, and replay/unknown request ID rejection', async () => {
  const pairStartRes = await controlFetch('/pair/start', { body: { deviceName: 'Spec Mac' } });
  assert.equal(pairStartRes.status, 200);
  const { pairingCode } = (await pairStartRes.json()) as { pairingCode: string };

  const exchangeRes = await app.request('/api/mac-relay/pair/exchange', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pairingCode, deviceName: 'Spec Mac', roots: [tempDir] }),
  });
  assert.equal(exchangeRes.status, 200);
  const { credential } = (await exchangeRes.json()) as { credential: string };

  const conn = await connectWsUpgrade('/api/mac-relay', { Authorization: `Bearer ${credential}` });
  assert.equal(conn.ok, true);
  conn.ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'request' && msg.action === 'control') {
        conn.ws.send(JSON.stringify({ type: 'result', id: msg.id, status: 200, body: msg.body }));
      }
    } catch {}
  });

  await updateMacPermissions({
    enabled: true,
    roots: [tempDir],
    permissions: {
      fileRead: true,
      fileWrite: true,
      shell: true,
      apps: true,
      browser: true,
      screenshot: true,
      input: true,
    },
  });

  // Unsupported action names
  for (const invalidAction of ['files.delete/rm', 'eval', '../status', 'system/shutdown', '']) {
    await assert.rejects(
      () => requestMacAction(invalidAction, {}),
      /Unsupported Mac action/,
    );
  }

  // Malformed payloads
  await assert.rejects(() => requestMacAction('files.read/read', { path: '' }), /valid file path is required/);
  await assert.rejects(() => requestMacAction('files.read/read', { path: 'relative/../escape' }), /Path traversal/);
  await assert.rejects(() => requestMacAction('files.write/write', { path: '/tmp/a.txt', content: 123 }), /File content must be a string/);
  await assert.rejects(() => requestMacAction('shell/run', { command: '' }), /valid shell command/);
  await assert.rejects(() => requestMacAction('shell/run', { command: 'ls', timeoutMs: 999999 }), /timeoutMs must be between/);
  await assert.rejects(() => requestMacAction('apps/open', { path: '/usr/bin/vim' }), /Only \.app bundles/);
  await assert.rejects(() => requestMacAction('apps/open', { path: '/tmp/Fake.app' }), /Only installed applications/);
  await assert.rejects(() => requestMacAction('apps/open', { path: '/Applications/../tmp/Fake.app' }), /must not contain \.\./);
  await assert.rejects(() => requestMacAction('browser/open', { url: 'javascript:alert(1)' }), /Only http: and https: URLs/);
  await assert.rejects(() => requestMacAction('browser/open', { url: 'file:///etc/passwd' }), /Only http: and https: URLs/);
  await assert.rejects(() => requestMacAction('browser/open', { url: 'https://user:secret@example.com/' }), /embedded credentials/);
  await assert.rejects(() => requestMacAction('computer/click', { x: '10', y: 20 }), /Integer screen coordinates/);
  await assert.rejects(() => requestMacAction('computer/type', { text: '' }), /Text is missing/);
  await assert.rejects(() => requestMacAction('computer/key', { key: 200 }), /Virtual key code/);

  // Malformed / unknown permission capability on /permissions endpoint
  const badPermRes = await controlFetch('/permissions', {
    body: { permissions: { rootkit: true } },
  });
  assert.equal(badPermRes.status, 400);

  // Unknown and replayed result IDs sent by companion are rejected/ignored
  const beforeMetric = getRelayMetrics().rejectedUnknownOrReplayCount;
  conn.ws.send(JSON.stringify({ type: 'result', id: 'req-nonexistent-999', status: 200, body: { ok: true } }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(getRelayMetrics().rejectedUnknownOrReplayCount, beforeMetric + 1);

  // Invalid frame schema closes socket with 4002
  const closeCodePromise = new Promise<number>((resolve) => {
    conn.ws.on('close', (code) => resolve(code));
  });
  conn.ws.send('not-valid-json{{{');
  assert.equal(await closeCodePromise, 4002);
  revokeMacDevice(ownerUser.id);
});

test('4. Offline / disconnected Mac handling', async () => {
  const { pairingCode } = startMacPairing(ownerUser.id, 'Offline Mac');
  exchangeMacPairingCode(pairingCode, 'Offline Mac', [tempDir]);
  await updateMacPermissions({
    enabled: true,
    roots: [tempDir],
    permissions: { fileRead: true, shell: true },
  });

  // Status succeeds and accurately reports connected: false, paired: true
  const statusRes = await controlFetch('/status');
  assert.equal(statusRes.status, 200);
  const statusJson = (await statusRes.json()) as any;
  assert.equal(statusJson.connected, false);
  assert.equal(statusJson.paired, true);
  assert.equal(statusJson.enabled, true);

  // Tool actions fail cleanly with "Paired Mac is offline"
  await assert.rejects(
    () => requestMacAction('shell/run', { command: 'echo hello' }),
    /Paired Mac is offline/,
  );

  revokeMacDevice(ownerUser.id);
});

test('5 & 6. Default-off disabled companion rejection and per-capability permission gates', async () => {
  const { pairingCode } = startMacPairing(ownerUser.id, 'Gate Test Mac');
  const { credential } = exchangeMacPairingCode(pairingCode, 'Gate Test Mac', [tempDir]);

  const conn = await connectWsUpgrade('/api/mac-relay', { Authorization: `Bearer ${credential}` });
  assert.equal(conn.ok, true);
  conn.ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'request' && msg.action === 'control') {
        conn.ws.send(JSON.stringify({ type: 'result', id: msg.id, status: 200, body: msg.body }));
      }
    } catch {}
  });
  conn.ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'request') {
      conn.ws.send(JSON.stringify({ type: 'result', id: msg.id, status: 200, body: { reached: msg.action } }));
    }
  });

  // 6. Right after pairing, companion is disabled by default -> all actions fail with 423
  assert.equal(macRelayStatus().enabled, false);
  await assert.rejects(
    () => requestMacAction('files.read/list', { path: tempDir }),
    /Mac companion is disabled/,
  );

  // Even if all permissions are toggled true while enabled=false, actions stay blocked
  await updateMacPermissions({
    enabled: false,
    roots: [tempDir],
    permissions: {
      fileRead: true,
      fileWrite: true,
      shell: true,
      apps: true,
      browser: true,
      screenshot: true,
      input: true,
    },
  });
  for (const [act, payload] of [
    ['files.read/list', { path: tempDir }],
    ['files.read/read', { path: path.join(tempDir, 'a.txt') }],
    ['files.write/write', { path: path.join(tempDir, 'a.txt'), content: 'hi' }],
    ['shell/run', { command: 'pwd' }],
    ['apps/open', { path: '/System/Applications/Calculator.app' }],
    ['browser/open', { url: 'https://example.com' }],
    ['computer/screenshot', {}],
    ['computer/click', { x: 10, y: 10 }],
    ['computer/type', { text: 'hello' }],
    ['computer/key', { key: 36 }],
    ['computer/background/click', { pid: 1, window_id: 2, x: 10, y: 10 }],
  ] as const) {
    await assert.rejects(
      () => requestMacAction(act, payload),
      /Mac companion is disabled/,
      `Expected ${act} to be rejected when companion is disabled`,
    );
  }

  // 5. Enable companion with all capabilities false -> every capability is denied
  await updateMacPermissions({
    enabled: true,
    roots: [tempDir],
    permissions: {
      fileRead: false,
      fileWrite: false,
      shell: false,
      apps: false,
      browser: false,
      screenshot: false,
      input: false,
    },
  });

  const capabilityMatrix: Array<{
    key: string;
    action: string;
    payload: Record<string, any>;
  }> = [
    { key: 'fileRead', action: 'files.read/list', payload: { path: tempDir } },
    { key: 'fileWrite', action: 'files.write/write', payload: { path: path.join(tempDir, 'a.txt'), content: 'x' } },
    { key: 'shell', action: 'shell/run', payload: { command: 'echo ok' } },
    { key: 'apps', action: 'apps/open', payload: { path: '/System/Applications/Calculator.app' } },
    { key: 'browser', action: 'browser/open', payload: { url: 'https://example.com' } },
    { key: 'screenshot', action: 'computer/screenshot', payload: {} },
    { key: 'input', action: 'computer/click', payload: { x: 50, y: 50 } },
  ];

  for (const item of capabilityMatrix) {
    await assert.rejects(
      () => requestMacAction(item.action, item.payload),
      /Permission is disabled/,
    );

    await updateMacPermissions({
      enabled: true,
      permissions: {
        fileRead: false,
        fileWrite: false,
        shell: false,
        apps: false,
        browser: false,
        screenshot: false,
        input: false,
        [item.key]: true,
      },
    });
    const allowedResult = await requestMacAction(item.action, item.payload);
    assert.equal(allowedResult.reached, item.action);

    for (const other of capabilityMatrix) {
      if (other.key === item.key) continue;
      await assert.rejects(
        () => requestMacAction(other.action, other.payload),
        /Permission is disabled/,
      );
    }
  }

  // Individual mouse vs keyboard gating
  await updateMacPermissions({
    enabled: true,
    permissions: { mouse: true, keyboard: false },
  });
  assert.equal((await requestMacAction('computer/click', { x: 1, y: 2 })).reached, 'computer/click');
  await assert.rejects(() => requestMacAction('computer/type', { text: 'abc' }), /Permission is disabled: keyboard/);
  await assert.rejects(() => requestMacAction('computer/key', { key: 12 }), /Permission is disabled: keyboard/);

  const target = { pid: 1, window_id: 2 };
  await updateMacPermissions({ permissions: { screenshot: false } });
  await assert.rejects(() => requestMacAction('computer/background/state', target), /Permission is disabled: screenshot/);
  await updateMacPermissions({ permissions: { screenshot: true, input: true, mouse: false, keyboard: true } });
  assert.equal((await requestMacAction('computer/background/windows', { app: 'TextEdit' })).reached, 'computer/background/windows');
  await assert.rejects(() => requestMacAction('computer/background/launch', { app: 'TextEdit' }), /Enable app launching/);
  await assert.rejects(() => requestMacAction('computer/background/quit', { app: 'TextEdit' }), /Enable app launching/);
  await updateMacPermissions({ permissions: { apps: true } });
  assert.equal((await requestMacAction('computer/background/launch', { app: 'com.apple.TextEdit' })).reached, 'computer/background/launch');
  assert.equal((await requestMacAction('computer/background/quit', { app: 'com.apple.TextEdit' })).reached, 'computer/background/quit');
  await assert.rejects(
    () => requestMacAction('computer/background/launch', { app: '/tmp/Unexpected.app' }),
    /installed Mac app name or bundle ID/,
  );
  await assert.rejects(
    () => requestMacAction('computer/background/quit', { app: '/tmp/Unexpected.app' }),
    /installed Mac app name or bundle ID/,
  );
  await assert.rejects(
    () => requestMacAction('computer/background/type', { ...target, x: 10, y: 10, text: 'draft' }),
    /required mouse or keyboard input/,
  );
  assert.equal((await requestMacAction('computer/background/type', {
    ...target, element_token: 's00000001:2', text: 'draft',
  })).reached, 'computer/background/type');
  await assert.rejects(
    () => requestMacAction('computer/background/click', { pid: 1, x: 10, y: 10 }),
    /exact Mac process and window ID/,
  );
  await assert.rejects(
    () => requestMacAction('computer/background/click', { ...target, element_token: 's00000001:2', x: 10, y: 10 }),
    /either an element token or both screenshot coordinates/,
  );

  conn.ws.close();
  await new Promise((r) => setTimeout(r, 20));
  revokeMacDevice(ownerUser.id);
});

test('7. Canonical path & symlink escape rejection on file read and write', () => {
  const sandboxRoot = fs.mkdtempSync(path.join(tempDir, 'approved-root-'));
  const outsideRoot = fs.mkdtempSync(path.join(tempDir, 'outside-root-'));

  const insideFile = path.join(sandboxRoot, 'notes.txt');
  const outsideFile = path.join(outsideRoot, 'secret.txt');
  fs.writeFileSync(insideFile, 'approved content', 'utf8');
  fs.writeFileSync(outsideFile, 'top secret', 'utf8');

  const symlinkFile = path.join(sandboxRoot, 'escape-file.txt');
  const symlinkDir = path.join(sandboxRoot, 'escape-dir');
  fs.symlinkSync(outsideFile, symlinkFile);
  fs.symlinkSync(outsideRoot, symlinkDir);

  const validRead = resolveApprovedMacPath(insideFile, [sandboxRoot], 'read');
  assert.equal(validRead.ok, true);

  const outsideRead = resolveApprovedMacPath(outsideFile, [sandboxRoot], 'read');
  assert.equal(outsideRead.ok, false);
  assert.equal(outsideRead.status, 403);

  const traversalRead = resolveApprovedMacPath(path.join(sandboxRoot, '..', path.basename(outsideRoot), 'secret.txt'), [sandboxRoot], 'read');
  assert.equal(traversalRead.ok, false);
  assert.equal(traversalRead.status, 403);

  const symRead = resolveApprovedMacPath(symlinkFile, [sandboxRoot], 'read');
  assert.equal(symRead.ok, false);
  assert.equal(symRead.status, 403);

  const symDirRead = resolveApprovedMacPath(path.join(symlinkDir, 'secret.txt'), [sandboxRoot], 'read');
  assert.equal(symDirRead.ok, false);
  assert.equal(symDirRead.status, 403);

  const symWrite = resolveApprovedMacPath(symlinkFile, [sandboxRoot], 'write');
  assert.equal(symWrite.ok, false);
  assert.equal(symWrite.status, 403);

  const symDirWrite = resolveApprovedMacPath(path.join(symlinkDir, 'pwned.txt'), [sandboxRoot], 'write');
  assert.equal(symDirWrite.ok, false);
  assert.equal(symDirWrite.status, 403);

  const newFileTarget = path.join(sandboxRoot, 'created.txt');
  const validWrite = resolveApprovedMacPath(newFileTarget, [sandboxRoot], 'write');
  assert.equal(validWrite.ok, true);
  if (validWrite.ok) {
    atomicWriteApprovedFile(validWrite.canonicalPath, 'safe atomic write');
    assert.equal(fs.readFileSync(validWrite.canonicalPath, 'utf8'), 'safe atomic write');
  }
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'top secret');
});

test('8 & 9. Bounded shell timeout, output cap, relay disconnect cleanup, and emergency stop immediate cancellation of in-flight shell command', async () => {
  const { pairingCode } = startMacPairing(ownerUser.id, 'Shell & Stop Mac');
  const { credential } = exchangeMacPairingCode(pairingCode, 'Shell & Stop Mac', [tempDir]);

  const conn = await connectWsUpgrade('/api/mac-relay', { Authorization: `Bearer ${credential}` });
  assert.equal(conn.ok, true);
  conn.ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'request' && msg.action === 'control') {
        conn.ws.send(JSON.stringify({ type: 'result', id: msg.id, status: 200, body: msg.body }));
      }
    } catch {}
  });

  // Track real child processes spawned by the companion handler
  const activeProcs = new Map<string, ChildProcess>();

  const killProcGroup = (proc: ChildProcess) => {
    try {
      if (proc.pid) process.kill(-proc.pid, 'SIGKILL');
    } catch {}
    try {
      proc.kill('SIGKILL');
    } catch {}
    proc.stdout?.destroy();
    proc.stderr?.destroy();
  };

  const killAllActiveProcs = () => {
    for (const [id, proc] of activeProcs) {
      activeProcs.delete(id);
      killProcGroup(proc);
    }
  };

  conn.ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'emergency_stop') {
      killAllActiveProcs();
      return;
    }
    if (msg.type === 'cancel' && typeof msg.id === 'string') {
      const p = activeProcs.get(msg.id);
      if (p) {
        activeProcs.delete(msg.id);
        killProcGroup(p);
      }
      return;
    }
    if (msg.type === 'request') {
      if (msg.action === 'control') {
        conn.ws.send(JSON.stringify({ type: 'result', id: msg.id, status: 200, body: msg.body }));
        return;
      }
      if (msg.action === 'shell/run') {
        const timeoutMs = msg.body.timeoutMs ?? 15_000;
        const maxOutputBytes = msg.body.maxOutputBytes ?? 20_000;
        const child = spawn('/bin/zsh', ['-lc', msg.body.command], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        activeProcs.set(msg.id, child);
        let collected = Buffer.alloc(0);
        let truncated = false;
        let done = false;

        const onChunk = (chunk: Buffer) => {
          if (collected.length < maxOutputBytes) {
            const rem = maxOutputBytes - collected.length;
            if (chunk.length <= rem) collected = Buffer.concat([collected, chunk]);
            else {
              collected = Buffer.concat([collected, chunk.subarray(0, rem)]);
              truncated = true;
            }
          } else {
            truncated = true;
          }
        };
        child.stdout.on('data', onChunk);
        child.stderr.on('data', onChunk);

        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          activeProcs.delete(msg.id);
          killProcGroup(child);
          conn.ws.send(
            JSON.stringify({
              type: 'result',
              id: msg.id,
              status: 408,
              body: { error: `Command timed out after ${timeoutMs} ms`, timedOut: true, truncated },
            }),
          );
        }, timeoutMs);

        child.on('close', (code, signal) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          activeProcs.delete(msg.id);
          if (signal === 'SIGKILL' || signal === 'SIGTERM') {
            conn.ws.send(
              JSON.stringify({
                type: 'result',
                id: msg.id,
                status: 499,
                body: { error: 'Emergency stop: command terminated', cancelled: true },
              }),
            );
            return;
          }
          conn.ws.send(
            JSON.stringify({
              type: 'result',
              id: msg.id,
              status: 200,
              body: { exitCode: code ?? 0, output: collected.toString('utf8'), truncated },
            }),
          );
        });
      }
    }
  });

  await updateMacPermissions({
    enabled: true,
    roots: [tempDir],
    permissions: { shell: true },
  });

  // 8a. Output size cap enforcement
  const capRes = await requestMacAction('shell/run', {
    command: "python3 -c 'import sys; sys.stdout.write(\"X\" * 12000)'",
    maxOutputBytes: 512,
    timeoutMs: 5000,
  });
  assert.equal(capRes.exitCode, 0);
  assert.equal(capRes.output.length, 512);
  assert.equal(capRes.truncated, true);

  // 8b. Shell timeout enforcement
  const t0 = Date.now();
  await assert.rejects(
    () =>
      requestMacAction('shell/run', {
        command: 'sleep 10',
        timeoutMs: 250,
      }),
    /Command timed out/,
  );
  assert.ok(Date.now() - t0 < 2000, 'Timed out command should terminate promptly');

  // 9a. Emergency stop immediate cancellation of an in-flight shell command
  const markerPath = path.join(tempDir, 'emergency-stop-marker.txt');
  const inflightPromise = requestMacAction('shell/run', {
    command: `sleep 20 && touch "${markerPath}"`,
    timeoutMs: 25_000,
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(activeProcs.size, 1, 'Shell command should be actively running');

  const stopT0 = Date.now();
  const stopRes = await controlFetch('/emergency-stop', { body: { reason: 'Owner clicked emergency stop' } });
  assert.equal(stopRes.status, 200);

  await assert.rejects(inflightPromise, /Owner clicked emergency stop|Emergency stop/);
  assert.ok(Date.now() - stopT0 < 500, 'Emergency stop must reject in-flight action immediately');
  assert.equal(activeProcs.size, 0, 'Active shell process must be terminated on emergency stop');
  assert.equal(macRelayStatus().enabled, false, 'Emergency stop must disable companion access');
  assert.equal(fs.existsSync(markerPath), false);

  // 9b. Relay disconnect cleanup of in-flight command
  await updateMacPermissions({
    enabled: true,
    roots: [tempDir],
    permissions: { shell: true },
  });
  const disconnectPromise = requestMacAction('shell/run', {
    command: 'sleep 20',
    timeoutMs: 25_000,
  });
  await new Promise((r) => setTimeout(r, 100));
  conn.ws.close();
  await assert.rejects(disconnectPromise, /Paired Mac disconnected/);
  killAllActiveProcs();
  revokeMacDevice(ownerUser.id);
});

test('10. Real compiled Swift CompanionService end-to-end relay smoke test (pairing, permissions, symlink blocking, TCC checks, shell timeout/cap, and emergency stop)', async () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const binaryPath = path.join(repoRoot, 'desktop/macos/build/My Assistants.app/Contents/MacOS/MyAssistant');
  assert.ok(fs.existsSync(binaryPath), `Expected compiled Swift binary at ${binaryPath}`);

  const companionSupportDir = fs.mkdtempSync(path.join(tempDir, 'swift-companion-support-'));
  const approvedFolder = fs.mkdtempSync(path.join(tempDir, 'swift-approved-'));
  const unapprovedFolder = fs.mkdtempSync(path.join(tempDir, 'swift-unapproved-'));
  const outsideSecretPath = path.join(unapprovedFolder, 'outside-secret.txt');
  fs.writeFileSync(outsideSecretPath, 'DO_NOT_READ_OR_OVERWRITE', 'utf8');
  fs.symlinkSync(outsideSecretPath, path.join(approvedFolder, 'symlink-escape.txt'));
  fs.symlinkSync(unapprovedFolder, path.join(approvedFolder, 'symlink-dir'));

  // Step 1: Owner requests pairing code and exchanges it for a device credential
  const pairStart = await controlFetch('/pair/start', { body: { deviceName: 'Compiled Swift Mac' } });
  assert.equal(pairStart.status, 200);
  const { pairingCode } = (await pairStart.json()) as { pairingCode: string };

  const exchangeRes = await app.request('/api/mac-relay/pair/exchange', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pairingCode, deviceName: 'Compiled Swift Mac', roots: [approvedFolder] }),
  });
  assert.equal(exchangeRes.status, 200);
  const { credential } = (await exchangeRes.json()) as { credential: string };

  // Step 2: Spawn the real compiled Swift CompanionService and bridge it to the server's WebSocket relay
  const swiftProc = spawn(binaryPath, ['--stdio-rpc'], {
    env: {
      ...process.env,
      MAC_COMPANION_SUPPORT_DIR: companionSupportDir,
      MAC_COMPANION_DRY_RUN_OPEN: '1',
      MAC_COMPANION_TEST_TCC: 'deny',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });

  const conn = await connectWsUpgrade('/api/mac-relay', { Authorization: `Bearer ${credential}` }, 'mac-relay.v1');
  assert.equal(conn.ok, true);

  let stdoutBuffer = '';
  swiftProc.stdout.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString('utf8');
    let newlineIdx: number;
    while ((newlineIdx = stdoutBuffer.indexOf('\n')) !== -1) {
      const line = stdoutBuffer.slice(0, newlineIdx).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'ready') {
          conn.ws.send(JSON.stringify({ type: 'register', roots: [approvedFolder] }));
        } else if (msg.type === 'result' && conn.ws.readyState === WebSocket.OPEN) {
          conn.ws.send(JSON.stringify(msg));
        }
      } catch {}
    }
  });

  conn.ws.on('message', (raw) => {
    swiftProc.stdin.write(raw.toString('utf8') + '\n');
  });

  try {
    // Wait for Swift companion to register
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(macRelayStatus().connected, true);
    assert.equal(macRelayStatus().enabled, false);

    // Enable permissions on server + Swift companion
    await updateMacPermissions({
      enabled: true,
      roots: [approvedFolder],
      permissions: {
        fileRead: true,
        fileWrite: true,
        shell: true,
        apps: true,
        browser: true,
        screenshot: true,
        input: true,
      },
    });

    // Verify file write, read, and list on the Swift companion
    const goodFile = path.join(approvedFolder, 'hello-swift.txt');
    const writeRes = await requestMacAction('files.write/write', {
      path: goodFile,
      content: 'Verified by real Swift CompanionService!',
    });
    assert.ok(writeRes.saved.endsWith('/hello-swift.txt'));

    const readRes = await requestMacAction('files.read/read', { path: goodFile });
    assert.equal(readRes.content, 'Verified by real Swift CompanionService!');

    const listRes = await requestMacAction('files.read/list', { path: approvedFolder });
    assert.ok(listRes.items.includes('hello-swift.txt'));

    // Verify Swift companion blocks symlink escapes on read and write
    await assert.rejects(
      () => requestMacAction('files.read/read', { path: path.join(approvedFolder, 'symlink-escape.txt') }),
      /outside approved folders/,
    );
    await assert.rejects(
      () => requestMacAction('files.write/write', { path: path.join(approvedFolder, 'symlink-escape.txt'), content: 'bad' }),
      /symbolic link|outside approved folders/,
    );
    await assert.rejects(
      () => requestMacAction('files.write/write', { path: path.join(approvedFolder, 'symlink-dir', 'pwn.txt'), content: 'bad' }),
      /outside approved folders/,
    );
    assert.equal(fs.readFileSync(outsideSecretPath, 'utf8'), 'DO_NOT_READ_OR_OVERWRITE');

    // Verify Swift companion TCC checks (Screen Recording & Accessibility)
    await assert.rejects(
      () => requestMacAction('computer/screenshot', {}),
      /Screen Recording permission is required/,
    );
    await assert.rejects(
      () => requestMacAction('computer/click', { x: 100, y: 100 }),
      /Accessibility permission is required/,
    );

    // Verify Swift companion App & Browser validation
    const browserRes = await requestMacAction('browser/open', { url: 'https://example.com/safe' });
    assert.equal(browserRes.opened, 'https://example.com/safe');

    // Verify Swift companion bounded shell output cap
    const capRes = await requestMacAction('shell/run', {
      command: "python3 -c 'import sys; sys.stdout.write(\"Z\" * 10000)'",
      maxOutputBytes: 768,
      timeoutMs: 5000,
    });
    assert.equal(capRes.exitCode, 0);
    assert.equal(capRes.output.length, 768);
    assert.equal(capRes.truncated, true);

    // Verify Swift companion bounded shell timeout
    const t0 = Date.now();
    await assert.rejects(
      () => requestMacAction('shell/run', { command: 'sleep 10', timeoutMs: 300 }),
      /Command timed out/,
    );
    assert.ok(Date.now() - t0 < 2500);

    // Verify Swift companion emergency stop kills an in-flight shell command immediately
    const markerFile = path.join(approvedFolder, 'swift-after-stop.txt');
    const longCmd = requestMacAction('shell/run', {
      command: `sleep 15 && touch "${markerFile}"`,
      timeoutMs: 20_000,
    });
    await new Promise((r) => setTimeout(r, 200));

    const stopT0 = Date.now();
    const stopRes = await controlFetch('/emergency-stop', { body: { reason: 'Swift emergency stop test' } });
    assert.equal(stopRes.status, 200);
    await assert.rejects(longCmd, /Swift emergency stop test|Emergency stop/);
    assert.ok(Date.now() - stopT0 < 1000);
    assert.equal(fs.existsSync(markerFile), false);
  } finally {
    conn.ws.close();
    try { swiftProc.kill('SIGKILL'); } catch {}
    revokeMacDevice(ownerUser.id);
  }
});
