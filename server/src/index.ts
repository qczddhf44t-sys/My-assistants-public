import { watchApi } from './routes-watch.js';
import { closeAccountClients } from './providers/accounts.js';
import { memoryApi } from './routes-memory.js';
import { accountsApi } from './routes-accounts.js';
import { rankingsApi } from './routes-rankings.js';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Server } from 'node:http';
import { env } from './env.js';
import { api } from './routes.js';
import { attachVncRelay } from './vnc.js';
import { initRoutines } from './routines.js';
import { initTriggers } from './triggers.js';
import { initProactive } from './proactive.js';
import { initSubagents } from './agent/subagents.js';
import { initRooms } from './agent/rooms.js';
import { checkinsApi } from './routes-proactive.js';
import { roomsApi } from './routes-rooms.js';
import { assistantApi } from './routes-assistant.js';
import { codex } from './providers/codex.js';
import { enqueue, startWorker, stopWorker } from './agent/loop.js';
import { desSelfTest } from './lib/des.js';
import { configApi } from './routes-config.js';
import { startIdleWatcher } from './idle.js';
import { startMemoryConsolidation } from './agent/memory.js';
import { startReminders, stopReminders } from './reminders.js';
import { connectorsApi } from './routes-connectors.js';
import { llmApi } from './routes-llm.js';
import { privacyApi } from './routes-privacy.js';
import { attachMacRelay, macRelayApi } from './mac-relay.js';
import { googleApi } from './google.js';
import { startRetentionSweep } from './privacy-settings.js';
import { startNightlyBackups } from './backups.js';
import { startServerMetricsSampler, stopServerMetricsSampler } from './server-metrics.js';
import { ttsApi } from './tts.js';
import { talkApi } from './talk-fast.js';
import { sttApi } from './stt-groq.js';

if (!desSelfTest()) throw new Error('DES self-test failed');
initSubagents();
initRooms();

const app = new Hono();
app.use('*', async (c, next) => {
  // Google's OAuth redirect is a cross-site top-level GET; it is authenticated by its single-use state + PKCE instead.
  if (c.req.method === 'GET' && c.req.path === '/api/google/oauth/callback') {
    c.header('X-Content-Type-Options','nosniff'); c.header('Referrer-Policy','no-referrer');
    c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    await next();
    return;
  }
  const origin = c.req.header('Origin');
  const allowed = new Set([new URL(env.appUrl).origin,new URL(env.serverUrl).origin]);
  if (origin && !allowed.has(origin)) return c.json({error:'Origin is not allowed'},403);
  if (c.req.header('Sec-Fetch-Site') === 'cross-site') return c.json({error:'Cross-site requests are not allowed'},403);
  c.header('X-Content-Type-Options','nosniff'); c.header('Referrer-Policy','no-referrer');
  c.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https:; media-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' ws: wss: https://huggingface.co https://*.huggingface.co https://*.hf.co; frame-ancestors 'none'");
  await next();
});
app.get('/api/health', (c) => c.json({ ok: true, provider: env.modelProvider, release: process.env.APP_RELEASE ?? 'development' }));

app.route('/api/google', googleApi);
app.route('/api/mac-companion', macRelayApi);
app.route('/api/mac-relay', macRelayApi);
app.route('/api/checkins', checkinsApi);
app.route('/api/rooms', roomsApi);
app.route('/api/watch/v1', watchApi);
app.route('/api', api);
app.route('/api', configApi);
app.route('/api', assistantApi);
app.route('/api/connectors', connectorsApi);
app.route('/api/llm', llmApi);
app.route('/api/ai-accounts', accountsApi);
app.route('/api/model-rankings', rankingsApi);
app.route('/api/shared-memory', memoryApi);
app.route('/api/privacy', privacyApi);
app.route('/api', ttsApi);
app.route('/api', sttApi);
app.route('/api', talkApi);

// Serve the built web app in production.
const webDist = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../web/dist');
if (fs.existsSync(webDist)) {
  app.use('/*', async (c, next) => {
    await next();
    const pathname = new URL(c.req.url).pathname;
    if (pathname === '/' || pathname === '/index.html' || pathname === '/service-worker.js' || pathname === '/manifest.webmanifest') {
      c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      c.header('Pragma', 'no-cache');
    } else if (pathname.startsWith('/assets/')) {
      c.header('Cache-Control', 'public, max-age=31536000, immutable');
    }
  });
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDist) }));
  app.get('*', (c) => {
    c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    c.header('Pragma', 'no-cache');
    return c.html(fs.readFileSync(path.join(webDist, 'index.html'), 'utf8'));
  });
}

const server = serve({ fetch: app.fetch, port: env.port, hostname: env.host }, (info) => console.log(`[assistant] server on http://localhost:${info.port} (provider ${env.modelProvider})`));
attachVncRelay(server as unknown as Server);
attachMacRelay(server as unknown as Server);
startWorker();
for (const sig of ['SIGINT','SIGTERM'] as const) process.on(sig, () => { stopReminders(); stopServerMetricsSampler(); stopWorker(); codex.close(); closeAccountClients(); server.close(); setTimeout(() => process.exit(0), 2000).unref(); });
// GROKBOT_NO_SCHEDULER=1 for extra dev/test servers sharing a database copy, so routines and triggers don't fire twice.
if (process.env.GROKBOT_NO_SCHEDULER !== '1') {
  initRoutines(enqueue);
  void initTriggers(enqueue);
initProactive(enqueue);
startReminders();
} else console.log('[grokbot] scheduler disabled (GROKBOT_NO_SCHEDULER=1)');
startIdleWatcher();
startServerMetricsSampler();
startMemoryConsolidation();
startNightlyBackups();
startRetentionSweep();
