import { clearAccountCredentials } from './providers/accounts.js';
import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import {
  clearVoiceCache,
  deleteAccountData,
  SHARING_PROVIDERS,
  deleteAllMemories,
  exportUserDataZip,
  getPrivacySettings,
  listBotMemoryFlags,
  listToolAudit,
  setBotMemoryEnabled,
  setPrivacySettings,
} from './privacy-settings.js';
import { zipBotVault, zipUserVault } from './agent/vault.js';
import { emitBot } from './store.js';
import { hub } from './lib/hub.js';

export const privacyApi = new Hono<AuthVars>();
privacyApi.use('/*', requireUser);

privacyApi.get('/', (c) => {
  const user = c.get('user');
  return c.json({
    settings: getPrivacySettings(user.id),
    bots: listBotMemoryFlags(user.id),
    storage: {
      where: 'Everything this app stores for you lives on your Oracle Cloud server. Nightly backups are also kept only on that server (last 7 archives).',
      outside: [
        'The AI provider chosen for a chat (ChatGPT by default; Gemini, Claude or your custom OpenAI-compatible provider only if you connect a key in Settings → AI models and select it). The conversation is sent to that provider to get a reply, after secret redaction and the per-provider sharing rules below.',
        'DuckDuckGo, for web searches (free, no API key).',
        'Google (Gmail and Google Calendar APIs), only if you sign in with Google in Settings → Connections.',
        'Your own mail and calendar servers, if you connect IMAP/SMTP and an ICS URL.',
        'Your own Kokoro voice server on this machine for spoken replies (nothing leaves the server).',
      ],
      notUsed: [
        'Paid xAI / Grok voice is off.',
        'No paid search API.',
        'No remote embeddings. Memory retrieval is keyword/BM25 on the server.',
      ],
      keys: 'API keys and mail passwords are encrypted at rest on the server and are never shown again after you save them.',
      backups: 'A new nightly backup is a snapshot of what is on the server at that moment, so deleted chats or memories are not copied into later archives. Older archives may still contain data from before the deletion until they age out (7 days). Deleting all memories or account data also removes existing backup archives on the server.',
    },
  });
});

privacyApi.patch('/', async (c) => {
  const body = await c.req.json().catch(() => ({})) as any;
  const patch: any = {};
  if (typeof body.incognito === 'boolean') patch.incognito = body.incognito;
  if (typeof body.showPaidProviders === 'boolean') patch.showPaidProviders = body.showPaidProviders;
  if (typeof body.vaultGit === 'boolean') patch.vaultGit = body.vaultGit;
  if (typeof body.redactSecrets === 'boolean') patch.redactSecrets = body.redactSecrets;
  if (typeof body.redactPii === 'boolean') patch.redactPii = body.redactPii;
  if (body.providerSharing && typeof body.providerSharing === 'object') {
    patch.providerSharing = {};
    for (const p of SHARING_PROVIDERS) {
      const v = body.providerSharing[p];
      if (!v || typeof v !== 'object') continue;
      patch.providerSharing[p] = {
        ...(typeof v.memory === 'boolean' ? { memory: v.memory } : {}),
        ...(typeof v.toolResults === 'boolean' ? { toolResults: v.toolResults } : {}),
      };
    }
  }
  if (body.chatRetentionDays === null || body.chatRetentionDays === '' || body.chatRetentionDays === 0) patch.chatRetentionDays = null;
  else if (body.chatRetentionDays != null) {
    const n = Number(body.chatRetentionDays);
    if (!Number.isFinite(n) || n < 0) return c.json({ error: 'Enter a number of days, or 0 to keep chats.' }, 400);
    patch.chatRetentionDays = n;
  }
  const settings = setPrivacySettings(c.get('user').id, patch);
  hub.emit(c.get('user').id, { type: 'roster' });
  return c.json({ settings, bots: listBotMemoryFlags(c.get('user').id) });
});

import { setAgentMemoryBackend, setConversationMemoryBackend } from './memory-backend.js';

privacyApi.patch('/bots/:id/memory', async (c) => {
  const userId = c.get('user').id;
  const botId = c.req.param('id');
  const body = (await c.req.json().catch(() => ({}))) as any;
  if (body.enabled !== undefined) {
    if (!setBotMemoryEnabled(userId, botId, !!body.enabled)) return c.json({ error: 'Bot not found.' }, 404);
  }
  try {
    if (body.memoryBackend !== undefined) {
      setAgentMemoryBackend(userId, botId, body.memoryBackend);
    }
    if (body.conversationMemoryBackend !== undefined) {
      setConversationMemoryBackend(userId, botId, body.conversationMemoryBackend);
    }
  } catch (e: any) {
    return c.json({ error: e?.message ?? String(e) }, 400);
  }
  emitBot(botId);
  return c.json({ ok: true, enabled: body.enabled !== undefined ? !!body.enabled : undefined, bots: listBotMemoryFlags(userId) });
});

privacyApi.get('/audit', (c) => c.json({ entries: listToolAudit(c.get('user').id, Number(c.req.query('limit') ?? 80)) }));

privacyApi.post('/clear-voice-cache', (c) => c.json({ ok: true, removed: clearVoiceCache() }));

privacyApi.post('/delete-memories', (c) => c.json({ ok: true, ...deleteAllMemories(c.get('user').id) }));

privacyApi.post('/delete-account-data', (c) => {
  clearAccountCredentials(c.get('user').id);
  deleteAccountData(c.get('user').id);
  return c.json({ ok: true });
});

privacyApi.get('/export', (c) => {
  const body = exportUserDataZip(c.get('user').id);
  const filename = `assistant-export-${new Date().toISOString().slice(0, 10)}.zip`;
  return c.body(body, 200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'private, no-store',
  });
});

privacyApi.get('/vault.zip', (c) => {
  const body = zipUserVault(c.get('user').id);
  return c.body(body, 200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="memory-vault.zip"',
    'Cache-Control': 'private, no-store',
  });
});

privacyApi.get('/bots/:id/vault.zip', (c) => {
  const bots = listBotMemoryFlags(c.get('user').id);
  if (!bots.some((b) => b.id === c.req.param('id'))) return c.json({ error: 'Bot not found.' }, 404);
  const body = zipBotVault(c.get('user').id, c.req.param('id'));
  return c.body(body, 200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="memory-vault.zip"',
    'Cache-Control': 'private, no-store',
  });
});
