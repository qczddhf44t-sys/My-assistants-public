import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-backends-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  SESSION_SECRET: 'memory-backends-test-secret',
  DB_PATH: path.join(temp, 'db.sqlite'),
  FILES_PATH: path.join(temp, 'files'),
  ASSISTANT_CODEX_HOME: path.join(temp, 'codex'),
  HOST: '127.0.0.1',
  DEV_LOGIN: '1',
  OWNER_EMAIL: 'u1@example.test',
  HONCHO_URL: 'http://127.0.0.1:18000',
  HONCHO_TOKEN: 'honcho-test-token',
});

const { db, now } = await import('../../server/src/db.js');
await import('../../server/src/db-config.js');
const {
  effectiveMemoryBackend,
  getBotMemoryBackends,
  isMemoryBackend,
  normalizeMemoryBackend,
  setAgentMemoryBackend,
  setConversationMemoryBackend,
} = await import('../../server/src/memory-backend.js');
const {
  addUserMemory,
  consolidateBot,
  deleteUserMemory,
  memoriesForPromptAsync,
  updateUserMemory,
} = await import('../../server/src/agent/memory.js');
const {
  honchoStatus,
  pullHonchoConclusions,
  resetHonchoCache,
  syncConversationMessagesToHoncho,
} = await import('../../server/src/agent/honcho.js');
const { botVaultDir } = await import('../../server/src/agent/vault.js');
const { appendRow, clearConversation, getBot } = await import('../../server/src/store.js');
const { Hono } = await import('hono');
const { api } = await import('../../server/src/routes.js');
const { configApi } = await import('../../server/src/routes-config.js');
const { privacyApi } = await import('../../server/src/routes-privacy.js');
const { memoryApi } = await import('../../server/src/routes-memory.js');
const {
  agentMemoryBackendOf,
  convoMemoryBackendOf,
  MEMORY_BACKEND_LABEL,
  oppositeMemoryBackend,
} = await import('../../web/src/lib/memoryBackends.js');
const { sidebarBotBadges, sidebarMemoryBadge } = await import('../../web/src/lib/botStatusBadges.js');

for (const id of ['u1', 'u2']) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, id, now());
}
db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('sess-u1', 'u1', now(), now() + 60_000);
db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('sess-u2', 'u2', now(), now() + 60_000);

interface HonchoCall {
  method: string;
  url: string;
  body: any;
}
const honchoCalls: HonchoCall[] = [];
const storedConclusions = new Map<string, { id: string; content: string; observer_id: string; observed_id: string; session_id: string | null; level: string; created_at: string }>();
let conclusionSeq = 0;

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  const method = String(init.method ?? 'GET').toUpperCase();
  const body = init.body ? JSON.parse(String(init.body)) : null;
  if (url.startsWith('http://127.0.0.1:18000')) {
    honchoCalls.push({ method, url, body });
    const pathname = new URL(url).pathname;
    if (pathname === '/health') {
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (pathname === '/v3/workspaces' && method === 'POST') {
      return new Response(JSON.stringify({ id: body.id, uid: 'ws_uid', created_at: new Date().toISOString() }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (pathname.endsWith('/peers') && method === 'POST') {
      return new Response(JSON.stringify({ id: body.id, uid: 'peer_uid', workspace_id: 'ws_u1', created_at: new Date().toISOString() }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (pathname.endsWith('/sessions') && method === 'POST') {
      return new Response(JSON.stringify({ id: body.id, uid: 'sess_uid', is_active: true, workspace_id: 'ws_u1', created_at: new Date().toISOString() }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (pathname.endsWith('/messages') && method === 'POST') {
      return new Response(JSON.stringify((body?.messages ?? []).map((m: any, i: number) => ({ id: `msg_${i}`, ...m }))), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    if (pathname.endsWith('/conclusions') && method === 'POST') {
      const created = (body?.conclusions ?? []).map((c: any) => {
        const id = `hc_${++conclusionSeq}`;
        const rec = {
          id,
          content: c.content,
          observer_id: c.observer_id,
          observed_id: c.observed_id,
          session_id: c.session_id ?? null,
          level: 'explicit',
          created_at: new Date().toISOString(),
        };
        storedConclusions.set(id, rec);
        return rec;
      });
      return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    if (pathname.endsWith('/conclusions/list') && method === 'POST') {
      const observer = body?.filters?.observer_id;
      const observed = body?.filters?.observed_id;
      const items = [...storedConclusions.values()].filter(
        (c) => (!observer || c.observer_id === observer) && (!observed || c.observed_id === observed),
      );
      return new Response(JSON.stringify({ items, total: items.length, page: 1, size: 100, pages: 1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (pathname.includes('/conclusions/') && method === 'DELETE') {
      const id = decodeURIComponent(pathname.split('/').pop()!);
      storedConclusions.delete(id);
      return new Response(null, { status: 204 });
    }
    if (pathname.endsWith('/context') && method === 'GET') {
      const peerId = pathname.split('/').slice(-2, -1)[0];
      const items = [...storedConclusions.values()].filter((c) => c.observer_id === peerId);
      const representation = items.length
        ? `## Explicit Observations\n\n${items.map((i) => `[2026-11-16 02:00:00] ${i.content}`).join('\n')}`
        : '';
      return new Response(
        JSON.stringify({
          peer_id: peerId,
          target_id: 'user_u1',
          representation,
          peer_card: ['Prefers direct answers from Honcho peer card'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (pathname.endsWith('/summaries') && method === 'GET') {
      return new Response(
        JSON.stringify({
          id: 'sess',
          short_summary: { content: 'Discussed Honcho memory routing.' },
          long_summary: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (pathname.startsWith('/v3/workspaces/') && method === 'DELETE') {
      return new Response(JSON.stringify({ message: 'Workspace deletion accepted' }), { status: 202, headers: { 'Content-Type': 'application/json' } });
    }
  }
  return originalFetch(input, init);
};

const app = new Hono()
  .route('/api/privacy', privacyApi)
  .route('/api/shared-memory', memoryApi)
  .route('/api', configApi)
  .route('/api', api);

function req(pathUrl: string, method = 'GET', body?: unknown, session = 'sess-u1') {
  return app.request(`/api${pathUrl}`, {
    method,
    headers: {
      cookie: `grokbot_session=${session}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

after(() => {
  globalThis.fetch = originalFetch;
  db.close();
  fs.rmSync(temp, { recursive: true, force: true });
});

test('memory backend helpers validate and normalize obsidian vs honcho', () => {
  assert.equal(isMemoryBackend('obsidian'), true);
  assert.equal(isMemoryBackend('honcho'), true);
  assert.equal(isMemoryBackend('invalid'), false);
  assert.equal(normalizeMemoryBackend(undefined), 'obsidian');
  assert.equal(normalizeMemoryBackend('honcho'), 'honcho');
  assert.equal(oppositeMemoryBackend('obsidian'), 'honcho');
  assert.equal(oppositeMemoryBackend('honcho'), 'obsidian');
  assert.equal(MEMORY_BACKEND_LABEL.obsidian, 'Obsidian & Local');
  assert.equal(MEMORY_BACKEND_LABEL.honcho, 'Honcho');
});

test('per-agent and per-convo memory backends switch independently and reset on new conversation', async () => {
  const createdRes = await req('/bots', 'POST', { name: 'Alpha', avatarShape: 'blob', avatarColor: 'blue', mode: 'personal' });
  assert.equal(createdRes.status, 200);
  const bot = ((await createdRes.json()) as any).bot;
  assert.equal(bot.memoryBackend, 'obsidian');
  assert.equal(bot.conversationMemoryBackend, 'obsidian');
  assert.equal(bot.conversationMemoryInherited, true);

  // Switch only this conversation (generation 1) to Honcho while Agent stays on Obsidian & Local.
  const convoSwitch = await req(`/bots/${bot.id}/memory-backend`, 'PUT', { backend: 'honcho', scope: 'convo' });
  assert.equal(convoSwitch.status, 200);
  const convoBody = (await convoSwitch.json()) as any;
  assert.equal(convoBody.bot.memoryBackend, 'obsidian');
  assert.equal(convoBody.bot.conversationMemoryBackend, 'honcho');
  assert.equal(convoBody.bot.conversationMemoryInherited, false);
  assert.equal(effectiveMemoryBackend(bot.id, 1), 'honcho');

  // Start a fresh conversation (generation 2): it inherits the Agent's default ('obsidian'), while generation 1 remains 'honcho'.
  const freshRes = await req(`/bots/${bot.id}/fresh`, 'POST');
  assert.equal(freshRes.status, 200);
  const afterFresh = getBot(bot.id)!;
  assert.equal(afterFresh.generation, 2);
  assert.equal(afterFresh.memoryBackend, 'obsidian');
  assert.equal(afterFresh.conversationMemoryBackend, 'obsidian');
  assert.equal(afterFresh.conversationMemoryInherited, true);
  assert.equal(effectiveMemoryBackend(bot.id, 1), 'honcho');
  assert.equal(effectiveMemoryBackend(bot.id, 2), 'obsidian');

  // Switch Agent default to Honcho: generation 2 (inherited) immediately uses Honcho.
  const agentSwitch = await req(`/bots/${bot.id}/memory-backend`, 'PUT', { backend: 'honcho', scope: 'agent' });
  assert.equal(agentSwitch.status, 200);
  const agentBody = (await agentSwitch.json()) as any;
  assert.equal(agentBody.bot.memoryBackend, 'honcho');
  assert.equal(agentBody.bot.conversationMemoryBackend, 'honcho');
  assert.equal(agentBody.bot.conversationMemoryInherited, true);

  // Override generation 2 to Obsidian & Local while Agent stays on Honcho.
  const pinLocal = await req(`/bots/${bot.id}/memory-backend`, 'PUT', { backend: 'obsidian', scope: 'convo' });
  assert.equal(pinLocal.status, 200);
  const pinBody = (await pinLocal.json()) as any;
  assert.equal(pinBody.bot.memoryBackend, 'honcho');
  assert.equal(pinBody.bot.conversationMemoryBackend, 'obsidian');
  assert.equal(pinBody.bot.conversationMemoryInherited, false);

  // Reset generation 2 to follow Agent ('inherit').
  const inheritRes = await req(`/bots/${bot.id}/memory-backend`, 'PUT', { backend: 'inherit', scope: 'convo' });
  assert.equal(inheritRes.status, 200);
  const inheritBody = (await inheritRes.json()) as any;
  assert.equal(inheritBody.bot.memoryBackend, 'honcho');
  assert.equal(inheritBody.bot.conversationMemoryBackend, 'honcho');
  assert.equal(inheritBody.bot.conversationMemoryInherited, true);

  // Invalid backend returns 400; missing bot returns 404; non-owner session returns 401.
  assert.equal((await req(`/bots/${bot.id}/memory-backend`, 'PUT', { backend: 'invalid', scope: 'agent' })).status, 400);
  assert.equal((await req('/bots/missing-bot/memory-backend', 'PUT', { backend: 'obsidian', scope: 'agent' })).status, 404);
  assert.equal((await req(`/bots/${bot.id}/memory-backend`, 'PUT', { backend: 'obsidian', scope: 'agent' }, 'sess-u2')).status, 401);
  assert.throws(() => setAgentMemoryBackend('u2', bot.id, 'obsidian'), /Bot not found/);
  assert.throws(() => setAgentMemoryBackend('u1', bot.id, 'bad'), /must be obsidian or honcho/);
  assert.throws(() => setConversationMemoryBackend('u1', bot.id, 'bad'), /must be obsidian, honcho, or inherit/);
});

test('Obsidian & Local vs Honcho storage routing: vault files vs Honcho conclusions, secret redaction, and prompt retrieval', async () => {
  resetHonchoCache();
  honchoCalls.length = 0;
  storedConclusions.clear();

  const localBot = ((await (await req('/bots', 'POST', { name: 'LocalBot', memoryBackend: 'obsidian' })).json()) as any).bot;
  const honchoBot = ((await (await req('/bots', 'POST', { name: 'HonchoBot', memoryBackend: 'honcho' })).json()) as any).bot;
  assert.equal(localBot.memoryBackend, 'obsidian');
  assert.equal(honchoBot.memoryBackend, 'honcho');

  // 1. Saving a memory on LocalBot writes to the Obsidian vault and does NOT call Honcho.
  const mLocal = addUserMemory(localBot.id, 'Prefers local Markdown notes in Obsidian');
  assert.equal(mLocal.backend, 'obsidian');
  const localVaultMemDir = path.join(botVaultDir('u1', localBot.id), 'memories');
  assert.equal(fs.existsSync(localVaultMemDir), true);
  assert.equal(fs.readdirSync(localVaultMemDir).length, 1);
  assert.equal(honchoCalls.filter((c) => c.url.endsWith('/conclusions')).length, 0);

  // 2. Saving a memory on HonchoBot sends a conclusion to Honcho and does NOT create local Obsidian vault memory files.
  const mHoncho = addUserMemory(honchoBot.id, 'Works on distributed systems in Rust');
  assert.equal(mHoncho.backend, 'honcho');
  // Wait for async pushMemoryToHoncho
  await new Promise((r) => setTimeout(r, 50));
  const honchoVaultMemDir = path.join(botVaultDir('u1', honchoBot.id), 'memories');
  assert.equal(fs.existsSync(honchoVaultMemDir) ? fs.readdirSync(honchoVaultMemDir).length : 0, 0);
  const conclusionCreates = honchoCalls.filter((c) => c.url.endsWith('/conclusions') && c.method === 'POST');
  assert.equal(conclusionCreates.length, 1);
  assert.equal(conclusionCreates[0].body.conclusions[0].content, 'Works on distributed systems in Rust');
  const dbRow = db.prepare('SELECT honcho_id, backend FROM memories WHERE id=?').get(mHoncho.id) as any;
  assert.equal(dbRow.backend, 'honcho');
  assert.ok(dbRow.honcho_id);

  // 3. Conversation messages on HonchoBot sync to Honcho with secret redaction.
  appendRow(honchoBot.id, 'message', {
    type: 'message',
    role: 'user',
    text: 'My API key is sk-proj-abcdefghijklmnop123456 and I live in Paris.',
  });
  appendRow(honchoBot.id, 'message', {
    type: 'message',
    role: 'assistant',
    text: 'Got it, I will remember that you live in Paris.',
  });
  const syncRes = await syncConversationMessagesToHoncho(honchoBot.id, honchoBot.generation);
  assert.equal(syncRes.synced, 2);
  const msgPosts = honchoCalls.filter((c) => c.url.endsWith('/messages') && c.method === 'POST');
  assert.equal(msgPosts.length, 1);
  assert.equal(msgPosts[0].body.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(msgPosts[0].body), /sk-proj-abcdef/);
  assert.match(JSON.stringify(msgPosts[0].body), /Paris/);

  // Re-syncing without new messages is a no-op.
  assert.equal((await syncConversationMessagesToHoncho(honchoBot.id, honchoBot.generation)).synced, 0);

  // 4. Honcho deriver adds a new conclusion on Honcho server; pullHonchoConclusions and memoriesForPromptAsync retrieve it.
  storedConclusions.set('hc_derived_99', {
    id: 'hc_derived_99',
    content: 'Lives in Paris and speaks French.',
    observer_id: `bot_${honchoBot.id}`,
    observed_id: 'user_u1',
    session_id: `convo_${honchoBot.id}_g1`,
    level: 'deductive',
    created_at: new Date().toISOString(),
  });
  const pulled = await pullHonchoConclusions('u1', honchoBot.id);
  assert.equal(pulled, 1);
  const promptMem = await memoriesForPromptAsync(honchoBot.id);
  const joined = promptMem.lines.join('\n');
  assert.match(joined, /Works on distributed systems in Rust/);
  assert.match(joined, /Lives in Paris and speaks French/);
  assert.match(joined, /Prefers direct answers from Honcho peer card/);
  assert.match(joined, /Discussed Honcho memory routing/);

  // 5. Updating and deleting a Honcho memory updates/deletes it in Honcho.
  assert.equal(updateUserMemory('u1', mHoncho.id, 'Works on distributed systems in Rust and Go'), true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(deleteUserMemory('u1', mHoncho.id), true);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(honchoCalls.some((c) => c.method === 'DELETE' && c.url.includes('/conclusions/')));

  // 6. Consolidating a Honcho-backed conversation syncs to Honcho without creating local Obsidian daily notes.
  const cons = await consolidateBot(honchoBot.id);
  assert.deepEqual(cons.added, []);
  const honchoDailyDir = path.join(botVaultDir('u1', honchoBot.id), 'daily');
  assert.equal(fs.existsSync(honchoDailyDir), false);

  // 7. Honcho status endpoint reports reachable.
  const status = await honchoStatus('u1');
  assert.equal(status.configured, true);
  assert.equal(status.reachable, true);
  assert.equal((await req('/honcho/status')).status, 200);
});

test('sidebar badges and frontend helpers reflect agent and conversation memory backends', () => {
  const defaultBot: any = {
    kind: 'agent',
    llmProvider: '',
    llmModel: '',
    permissionMode: 'ask_risky',
    memoryBackend: 'obsidian',
    conversationMemoryBackend: 'obsidian',
    conversationMemoryInherited: true,
  };
  assert.equal(sidebarMemoryBadge(defaultBot), null);
  assert.equal(agentMemoryBackendOf(defaultBot), 'obsidian');
  assert.equal(convoMemoryBackendOf(defaultBot), 'obsidian');

  const honchoAgentBot: any = {
    ...defaultBot,
    memoryBackend: 'honcho',
    conversationMemoryBackend: 'honcho',
    conversationMemoryInherited: true,
  };
  assert.deepEqual(sidebarMemoryBadge(honchoAgentBot), {
    kind: 'memory',
    label: 'Honcho',
    title: 'Memory is kept on Honcho',
    tone: 'ask',
  });

  const convoOverrideBot: any = {
    ...defaultBot,
    memoryBackend: 'obsidian',
    conversationMemoryBackend: 'honcho',
    conversationMemoryInherited: false,
  };
  assert.equal(sidebarMemoryBadge(convoOverrideBot)?.label, 'Convo: Honcho');
  // The sidebar no longer shows the memory badge at all (Note: rows were too cramped).
  assert.ok(!sidebarBotBadges(convoOverrideBot).some((b) => b.kind === 'memory'));
  assert.deepEqual(getBotMemoryBackends('non-existent-bot'), {
    memoryBackend: 'obsidian',
    conversationMemoryBackend: 'obsidian',
    conversationMemoryInherited: true,
    generation: 1,
  });
});
