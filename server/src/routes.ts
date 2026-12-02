import { createHash, randomBytes, timingSafeEqual, scryptSync } from 'node:crypto';
import { Cron } from 'croner';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { db, now } from './db.js';
import { env } from './env.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { createSession, destroySession, requireUser, userFromCookieHeader, type AuthVars } from './lib/auth.js';
import { allLive, appendRow, clearConversation, emitBot, getBot, getBotRow, getRow, listBots, listRoutines, listRows, listTasks, toRoutine, updateRow } from './store.js';
import { isPermissionMode, normalizePermissionMode } from './permission-mode.js';
import { enqueue, interrupt, pendingGateApproval, resolveApproval, resumeWithNote } from './agent/loop.js';
import { globalGateOn, isConfirmation, isRefusal, setGlobalGate } from './action-gate.js';
import { deleteSecret, detectPastedSecret, listSecrets, setSecret } from './secrets.js';
import { computerState, ensureComputer, refreshComputer, suspendComputer } from './computer.js';
import { computer as orgo } from './providers/computer.js';
import { AppConnectionSetupError, catalog, composioKeyFor, connectedToolkits, deleteComposioKey, deleteConnection, disconnect, googleProfile, saveComposioKey, startConnect, startGoogleLogin, toolkitInfo } from './composio.js';
import { FEATURED_APPS } from './featured-apps.js';
import { runRoutine, scheduleRoutine, unscheduleRoutine } from './routines.js';
import { deleteEventTrigger } from './triggers.js';
import { dispatchRoomMessage } from './agent/rooms.js';
import { voiceApi } from './voice.js';
import { parseKokoroVoice } from './tts-text.js';
import type { AvatarColor, AvatarShape, Toolkit } from './types.js';
import { isThinkingEffort } from './thinking-effort.js';
import { readArtifact, saveArtifact } from './artifacts.js';
import { inspectUpload, mimeForArtifact } from './uploads.js';
import { interpretUploadedVideo } from './social-media.js';
import { deleteUserMemory } from './agent/memory.js';
import { rebuildBotVault, removeBotVault } from './agent/vault.js';
import { skipPendingMemory } from './privacy-settings.js';
import { ChatModelError, setChatModel } from './chat-model.js';
import { loadChatgptModels } from './providers/codex-models.js';
import { effectiveMemoryBackend, isMemoryBackend, normalizeMemoryBackend, setAgentMemoryBackend, setConversationMemoryBackend } from './memory-backend.js';
import { honchoConfig, pullHonchoConclusions, syncBotMemoriesToHoncho, syncConversationMessagesToHoncho } from './agent/honcho.js';

export const api = new Hono<AuthVars>();
db.exec(`CREATE TABLE IF NOT EXISTS artifact_shares (token_hash TEXT PRIMARY KEY,bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,filename TEXT NOT NULL,expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL)`);

api.get('/shared/files/:token/:name',c=>{
 const token=c.req.param('token');if(!/^[a-zA-Z0-9_-]{43}$/.test(token))return c.json({error:'Invalid link'},404);
 const hash=createHash('sha256').update(token).digest('hex');const share=db.prepare('SELECT * FROM artifact_shares WHERE token_hash=? AND expires_at>?').get(hash,now()) as any;
 if(!share||share.filename!==c.req.param('name'))return c.json({error:'Link expired or invalid'},404);
 try{const body=readArtifact(share.bot_id,share.filename);return c.body(body,200,{'Content-Type':mimeForArtifact(share.filename,body),'Content-Length':String(body.length),'Content-Disposition':`attachment; filename="${share.filename}"`,'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow','X-Content-Type-Options':'nosniff'});}catch{return c.json({error:'File not found'},404);}
});

const SHAPES: AvatarShape[] = ['blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star'];
const COLORS: AvatarColor[] = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray', 'white'];

/** Bright mascot colors new bots get by default (deterministic from the bot id). */
const DEFAULT_COLORS: AvatarColor[] = ['red', 'brown', 'violet', 'white', 'orange', 'blue', 'magenta', 'green'];

function hashPick<T>(id: string, list: T[]): T {
  let h = 0x811c9dc5;
  for (const ch of id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return list[h % list.length];
}

function createBot(userId: string, b: { name: string; label?: string; description?: string; instructions?: string; avatarShape?: string; avatarColor?: string; mode?: string; isPrimary?: boolean; permissionMode?: string; memoryBackend?: string }) {
  const id = newId('bot');
  const shape = SHAPES.includes(b.avatarShape as AvatarShape) ? b.avatarShape : hashPick(id, SHAPES.slice(0, 13));
  const color = COLORS.includes(b.avatarColor as AvatarColor) ? b.avatarColor : hashPick(id, DEFAULT_COLORS);
  db.prepare(
    'INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, userId, b.name.trim().slice(0, 60) || 'New Bot', b.label ?? '', b.description ?? '', b.instructions ?? '', shape, color, b.mode === 'teammate' ? 'teammate' : 'personal', b.isPrimary ? 1 : 0, now(), now());
  if (b.permissionMode !== undefined) db.prepare('UPDATE bots SET permission_mode=? WHERE id=?').run(normalizePermissionMode(b.permissionMode), id);
  if (b.memoryBackend !== undefined) db.prepare('UPDATE bots SET memory_backend=? WHERE id=?').run(normalizeMemoryBackend(b.memoryBackend), id);
  hub.emit(userId, { type: 'roster' });
  return getBot(id)!;
}

function findOrCreateUser(email: string, name?: string, preferId?: string) {
  const existing = db.prepare('SELECT * FROM users WHERE lower(email)=lower(?)').get(email) as any;
  if (existing) return { id: existing.id as string, isNew: false };
  const id = preferId ?? newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, name ?? email.split('@')[0], now());
  createBot(id, { name: 'Quinn', label: 'Chief of Staff', description: 'Your main point of contact for tasks, projects and coordination.', avatarShape: 'blob', avatarColor: 'black', isPrimary: true });
  return { id, isNew: true };
}

// ---------- auth ----------

api.get('/auth/me', (c) => {
  const user = userFromCookieHeader(c.req.header('cookie'));
  return c.json({ user, devLogin: env.devLogin, passwordLogin: !!env.ownerPassword, googleLogin: !!env.composioKey });
});

api.get('/auth/google/start', async (c) => {
  if (!env.composioKey) return c.json({error:'Google sign-in is not configured. Use the owner login.'},503);
  const attemptId = newId('login');
  const provisional = newId('usr');
  const cb = `${env.serverUrl}/api/auth/google/callback?attempt=${attemptId}`;
  const { redirectUrl, connectedAccountId } = await startGoogleLogin(provisional, cb);
  db.prepare('INSERT INTO login_attempts(id,provisional_user_id,connected_account_id,created_at) VALUES (?,?,?,?)').run(attemptId, provisional, connectedAccountId ?? null, now());
  return c.redirect(redirectUrl);
});

api.get('/auth/google/callback', async (c) => {
  const attempt = db.prepare('SELECT * FROM login_attempts WHERE id=?').get(c.req.query('attempt') ?? '') as any;
  const caId = c.req.query('connected_account_id') ?? attempt?.connected_account_id;
  if (!attempt || c.req.query('status') === 'failed' || !caId) return c.redirect(`${env.appUrl}/?login=failed`);
  if (attempt.connected_account_id && caId !== attempt.connected_account_id) return c.redirect(`${env.appUrl}/?login=failed`);
  db.prepare('DELETE FROM login_attempts WHERE id=?').run(attempt.id);
  try {
    const profile = await googleProfile(caId);
    if (profile.email.toLowerCase() !== env.ownerEmail.toLowerCase()) return c.redirect(`${env.appUrl}/?login=failed`);
    const { id, isNew } = findOrCreateUser(profile.email, profile.name, attempt.provisional_user_id);
    // Existing user: the Gmail connection made for sign-in belongs to a throwaway id; remove it.
    if (!isNew && id !== attempt.provisional_user_id) await deleteConnection(caId);
    createSession(c, id);
    return c.redirect(`${env.appUrl}/`);
  } catch (e: any) {
    console.error('[auth] google callback', e);
    return c.redirect(`${env.appUrl}/?login=failed`);
  }
});

api.post('/auth/dev', async (c) => {
  if (!env.devLogin || env.host !== '127.0.0.1') return c.json({ error: 'disabled' }, 403);
  const { email, name } = await c.req.json<{ email: string; name?: string }>();
  if (!email?.includes('@')) return c.json({ error: 'email required' }, 400);
  const { id } = findOrCreateUser(env.ownerEmail, name);
  createSession(c, id);
  return c.json({ ok: true });
});

const loginFailures = new Map<string, {n:number;at:number}>();
api.post('/auth/owner',async c => {
  if (!env.ownerPassword) return c.json({error:'Owner password is not configured'},403);
  const key='owner'; const previous=loginFailures.get(key);
  if (previous && previous.n>=5 && now()-previous.at<60000) return c.json({error:'Too many sign-in attempts. Try again in a minute.'},429);
  const {password}=await c.req.json();
  if (typeof password !== 'string' || password.length>300) return c.json({error:'Invalid password'},400);
  const valid=timingSafeEqual(scryptSync(password,env.sessionSecret,32),scryptSync(env.ownerPassword,env.sessionSecret,32));
  if (!valid) {loginFailures.set(key,{n:previous && now()-previous.at<60000 ? previous.n+1 : 1,at:now()});return c.json({error:'Incorrect password'},401);}
  loginFailures.delete(key);const {id}=findOrCreateUser(env.ownerEmail,'Owner');createSession(c,id);return c.json({ok:true});
});

api.post('/auth/logout', (c) => { destroySession(c); return c.json({ ok: true }); });

// everything below requires a session
api.use('/*', async (c, next) => {
  if (c.req.path.startsWith('/api/auth/') || (c.req.method === 'GET' && c.req.path === '/api/apps/callback') || c.req.path.startsWith('/api/shared/files/') || c.req.path === '/api/health') return next();
  return requireUser(c, next);
});

// ---------- events (SSE) ----------

api.get('/events', (c) => {
  const user = c.get('user');
  return streamSSE(c, async (stream) => {
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    const unsub = hub.subscribe(user.id, (ev) => { queue.push(JSON.stringify(ev)); wake?.(); });
    stream.onAbort(() => { unsub(); wake?.(); });
    await stream.writeSSE({ data: JSON.stringify({ type: 'hello', serverTime: now() }) });
    while (!stream.aborted) {
      if (!queue.length) {
        await Promise.race([new Promise<void>((r) => (wake = r)), new Promise((r) => setTimeout(r, 20_000))]);
        wake = null;
        if (!queue.length) { await stream.writeSSE({ data: JSON.stringify({ type: 'ping' }) }); continue; }
      }
      while (queue.length) await stream.writeSSE({ data: queue.shift()! });
    }
    unsub();
  });
});

// ---------- bots ----------

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

api.get('/bots', (c) => c.json({ bots: listBots(c.get('user').id), live: allLive(c.get('user').id) }));

api.post('/bots', async (c) => {
  const body = await c.req.json();
  return c.json({ bot: createBot(c.get('user').id, body) });
});

// "Only act when I say so": global switch (default ON). Per-Bot switch is the Bot's actionGate field.
api.get('/settings/action-gate', (c) => c.json({ enabled: globalGateOn(c.get('user').id) }));
api.put('/settings/action-gate', async (c) => {
  const { enabled } = await c.req.json<{ enabled?: unknown }>().catch(() => ({ enabled: undefined }));
  if (typeof enabled !== 'boolean') return c.json({ error: 'enabled must be true or false' }, 400);
  setGlobalGate(c.get('user').id, enabled);
  console.log('[gate] global switch', enabled ? 'on' : 'off');
  return c.json({ enabled: globalGateOn(c.get('user').id) });
});

api.patch('/bots/:id', async (c) => {
  const userId = c.get('user').id;
  const b = ownBot(userId, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = await c.req.json();
  if (p.effort !== undefined && !isThinkingEffort(p.effort)) return c.json({ error: 'Invalid thinking effort.' }, 400);
  if (p.llmAccountId !== undefined || p.llmProvider !== undefined || p.llmModel !== undefined || p.llmTask !== undefined) {
    try { setChatModel(userId,b.id,p.llmProvider ?? b.llm_provider,p.llmModel ?? b.llm_model,p.llmAccountId ?? (p.llmProvider === undefined ? b.llm_account_id : ''), p.llmTask ?? b.llm_task); }
    catch(error) { return c.json({error:(error as Error).message},400); }
    delete p.llmProvider; delete p.llmModel; delete p.llmAccountId; delete p.llmTask;
  }
  if (p.memoryBackend !== undefined) {
    if (!isMemoryBackend(p.memoryBackend)) return c.json({ error: 'memoryBackend must be obsidian or honcho' }, 400);
    setAgentMemoryBackend(userId, b.id, p.memoryBackend);
    if (p.memoryBackend === 'honcho' && honchoConfig().enabled) {
      void syncBotMemoriesToHoncho(b.id).catch(() => 0);
      void syncConversationMessagesToHoncho(b.id, b.generation).catch(() => {});
    } else if (p.memoryBackend === 'obsidian') {
      try { rebuildBotVault(userId, b.id); } catch { /* ignore */ }
    }
    delete p.memoryBackend;
  }
  if (p.conversationMemoryBackend !== undefined) {
    try {
      const updated = setConversationMemoryBackend(userId, b.id, p.conversationMemoryBackend);
      if (updated.conversationMemoryBackend === 'honcho' && honchoConfig().enabled) {
        void syncConversationMessagesToHoncho(b.id, updated.generation).catch(() => {});
      }
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
    delete p.conversationMemoryBackend;
  }
  const cols: Record<string, string> = { name: 'name', label: 'label', description: 'description', instructions: 'instructions', avatarShape: 'avatar_shape', avatarColor: 'avatar_color', mode: 'mode', effort: 'effort', pinned: 'pinned', voice: 'voice', voiceSpeed: 'voice_speed', voiceLanguage: 'voice_language', ttsVoice: 'tts_voice', voiceProvider: 'voice_provider', llmProvider: 'llm_provider', llmModel: 'llm_model', memoryEnabled: 'memory_enabled', permissionMode: 'permission_mode', actionGate: 'action_gate', macControl: 'mac_control' };
  for (const [k, col] of Object.entries(cols)) {
    if (p[k] === undefined) continue;
    let value: unknown = k === 'ttsVoice' ? (parseKokoroVoice(p[k]) ?? 'af_heart') : k === 'voiceProvider' ? (p[k] === 'xai' ? 'xai' : 'kokoro') : k === 'voice' ? (String(p[k] ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40) || 'luna') : (typeof p[k] === 'boolean' ? (p[k] ? 1 : 0) : p[k]);
    if (k === 'llmProvider') {
      const id = String(p[k] ?? '').trim();
      // Claude (paid) and custom keys are opt-in: they only run after a key is saved in Settings → AI models.
      if (id && id !== 'chatgpt' && id !== 'claude' && id !== 'gemini' && id !== 'custom') continue;
      value = id;
    }
    if (k === 'llmModel') value = String(p[k] ?? '').trim().slice(0, 120);
    if (k === 'permissionMode') {
      if (!isPermissionMode(p[k])) return c.json({ error: 'permissionMode must be always_ask, ask_risky or never_ask' }, 400);
      value = p[k];
    }
    if (k === 'memoryEnabled') {
      value = p[k] ? 1 : 0;
      // Switching memory back on must not learn from messages sent while it was off.
      if (value && !(b as any).memory_enabled) skipPendingMemory(b.id);
    }
    db.prepare(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`).run(value, now(), b.id);
  }
  emitBot(b.id);
  return c.json({ bot: getBot(b.id) });
});

// Per-chat model: { provider: '' | 'chatgpt' | 'gemini' | 'custom' | 'claude', model?: string }. Empty provider = use the global default.
api.put('/bots/:id/model', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if ((b as any).kind === 'room') return c.json({ error: 'Group chats use each member’s model.' }, 400);
  const p = await c.req.json().catch(() => ({})) as { provider?: unknown; model?: unknown; accountId?: unknown; task?: unknown };
  if (String(p.provider ?? '').trim().toLowerCase() === 'chatgpt' && p.model) await loadChatgptModels();
  try {
    setChatModel(user.id, b.id, p.provider, p.model, p.accountId, p.task);
  } catch (error) {
    if (error instanceof ChatModelError) return c.json({ error: error.message }, error.status);
    throw error;
  }
  emitBot(b.id);
  return c.json({ bot: getBot(b.id) });
});

api.delete('/bots/:id', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  for (const r of listRoutines(b.id)) unscheduleRoutine(r.id);
  db.prepare('DELETE FROM screens WHERE bot_id=?').run(b.id);
  removeBotVault(c.get('user').id, b.id);
  db.prepare('DELETE FROM bots WHERE id=?').run(b.id);
  hub.emit(c.get('user').id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/primary', (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET is_primary = (id = ?) WHERE user_id=?').run(b.id, user.id);
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/read', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET unread=0 WHERE id=?').run(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

// ---------- conversation ----------

api.post('/bots/:id/artifacts/:name/share',c=>{
  const b=ownBot(c.get('user').id,c.req.param('id'));if(!b)return c.json({error:'not found'},404);
  try{readArtifact(b.id,c.req.param('name'));}catch{return c.json({error:'File not found'},404);}
  const token=randomBytes(32).toString('base64url');const hash=createHash('sha256').update(token).digest('hex');const expiresAt=now()+7*86_400_000;
  db.prepare('DELETE FROM artifact_shares WHERE expires_at<=?').run(now());db.prepare('INSERT INTO artifact_shares(token_hash,bot_id,filename,expires_at,created_at) VALUES (?,?,?,?,?)').run(hash,b.id,c.req.param('name'),expiresAt,now());
  return c.json({url:`${env.serverUrl}/api/shared/files/${token}/${encodeURIComponent(c.req.param('name'))}`,expiresAt});
});

api.get('/bots/:id/rows', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const beforeSeq = c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined;
  return c.json({ generation: b.generation, rows: listRows(b.id, { beforeSeq, limit: Number(c.req.query('limit') ?? 200) }) });
});

api.post('/bots/:id/messages', c => submitMessage(c));

export async function submitMessage(c: Pick<Context<AuthVars, '/bots/:id/messages'>, 'get' | 'req' | 'json'>, watch?: { id: string; requestId: string }) {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { text,attachments } = await c.req.json<{ text?: string;attachments?:{name?:string}[] }>();
  const requested=Array.isArray(attachments)?attachments.slice(0,4):[];
  if (!text?.trim()&&!requested.length) return c.json({ error: 'empty' }, 400);
  try {
    const files=await Promise.all(requested.map(async item=>{if(typeof item.name!=='string')throw new Error('Invalid file.');const buffer=readArtifact(b.id,item.name);const inspected=await inspectUpload(item.name,'',buffer);return {name:item.name,buffer,...inspected};}));
    // A key/token/password pasted into chat is hidden from history and the model; offer the secure card instead.
    const pasted=text?detectPastedSecret(text):null;
    const safeText=pasted?pasted.redacted:text;
    const names=files.map(file=>file.name);const visible=[safeText?.trim(),names.length?`📎 ${names.join(', ')}`:''].filter(Boolean).join('\n');
    const extractedParts: string[] = [];
    const images: { name: string; mime: string }[] = [];
    for (const file of files) {
      if (file.extractedText) extractedParts.push(`--- ${file.name} ---\n${file.extractedText}`);
      if (file.kind === 'image') images.push({ name: file.name, mime: file.mime });
      if (file.kind === 'video') {
        const interpreted = await interpretUploadedVideo(file.buffer, file.name, c.get('user').id);
        const lines = [`--- Video attachment: ${file.name} ---`];
        if (interpreted.transcript) lines.push(`Audio transcript:\n${interpreted.transcript}`);
        if (interpreted.notes.length) lines.push(`Notes: ${interpreted.notes.join(' ')}`);
        extractedParts.push(lines.join('\n'));
        for (let idx = 0; idx < interpreted.frames.length; idx++) {
          const dataUrl = interpreted.frames[idx];
          const base64 = dataUrl.split(',')[1];
          if (!base64) continue;
          const frameName = `${file.name}-frame-${idx + 1}.jpg`;
          const savedFrame = saveArtifact(b.id, frameName, Buffer.from(base64, 'base64'));
          images.push({ name: savedFrame.name, mime: 'image/jpeg' });
        }
      }
    }
    const extracted = extractedParts.join('\n\n').slice(0, 60_000);
    const prompt=[safeText?.trim(),names.length?`Private attachments (in your Library — call copy_file_to_desktop to stage on your Linux desktop if a browser/app needs them): ${files.map(file=>`[${file.name}](/api/bots/${b.id}/artifacts/${encodeURIComponent(file.name)})`).join(', ')}`:'',extracted?`Extracted file text:\n${extracted}`:''].filter(Boolean).join('\n\n');
    const row = db.transaction(() => {
      if (watch && !db.prepare('INSERT OR IGNORE INTO watch_sends(device_id, request_id) VALUES (?, ?)').run(watch.id, watch.requestId).changes) return null;
      return appendRow(b.id, 'message', { type: 'message', role: 'user', text: visible });
    })();
    if (!row) return c.json({ ok: true });
    if (pasted) {
      appendRow(b.id, 'notice', { type: 'notice', text: `That looked like a ${pasted.label.toLowerCase()}, so it was hidden from the chat and the AI. Secrets shouldn't be pasted in chat — use the secure card below, and consider rotating it.`, tone: 'warn' });
      appendRow(b.id, 'card', { type: 'card', card: 'secret', name: pasted.name, label: pasted.label, description: 'Paste it here instead of in chat. It is encrypted on your server and never shown to the AI.', offered: true, status: 'pending' });
    }
    if (effectiveMemoryBackend(b.id, b.generation) === 'honcho' && honchoConfig().enabled) {
      void syncConversationMessagesToHoncho(b.id, b.generation).catch(() => {});
    }
  // Group chats dispatch to their member Bots instead of running their own loop.
  if (b.kind === 'room') dispatchRoomMessage(b.id, prompt, enqueue);
  // "do it" / "yes" (or "no") answers the newest "Blocked: …" gate card: it approves only that one action.
  else if (text && !files.length && pendingGateApproval(b.id) && (isConfirmation(text) || isRefusal(text))) resolveApproval(c.get('user').id, pendingGateApproval(b.id)!.id, isConfirmation(text) ? 'allow' : 'deny');
  // Any pending question card is answered by a free-text message.
    else enqueue(b.id, { type: 'user', text: prompt, images });
    return c.json({ row });
  } catch(error){return c.json({error:(error as Error).message},400);}
}

api.post('/bots/:id/interrupt', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  return c.json({ ok: true });
});

api.post('/bots/:id/fresh', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  clearConversation(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

api.post('/approvals/:id', async (c) => {
  const { decision } = await c.req.json<{ decision: 'allow' | 'always' | 'deny' }>();
  try { resolveApproval(c.get('user').id, c.req.param('id'), decision); } catch { return c.json({ error: 'not found' }, 404); }
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/answer', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  const { answer } = await c.req.json<{ answer: string }>();
  if (!row || row.body.type !== 'card' || row.body.card !== 'question') return c.json({ error: 'not a question' }, 400);
  updateRow(b.id, row.seq, { ...row.body, status: 'answered', answer });
  appendRow(b.id, 'message', { type: 'message', role: 'user', text: answer });
  enqueue(b.id, { type: 'user', text: `[Answer to "${row.body.question}"] ${answer}` });
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/dismiss', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  if (!row || row.body.type !== 'card') return c.json({ error: 'not a card' }, 400);
  const body: any = { ...row.body, status: row.body.card === 'connect' ? 'skipped' : 'dismissed' };
  updateRow(b.id, row.seq, body);
  if (row.body.card === 'secret' && row.body.status === 'pending' && !row.body.offered) resumeWithNote(b.id, `The user declined to provide ${row.body.label}. Continue without it or explain what it would unlock; do not ask them to paste it in chat.`);
  if (row.body.card === 'connect') enqueue(b.id, { type: 'system', text: `The user skipped connecting ${row.body.toolkitName}. Continue without it.` });
  return c.json({ ok: true });
});

// ---------- secrets (values never leave the server) ----------

api.post('/bots/:id/cards/:seq/secret', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  if (!row || row.body.type !== 'card' || row.body.card !== 'secret') return c.json({ error: 'not a secret request' }, 400);
  if (row.body.status !== 'pending') return c.json({ error: 'This request was already answered.' }, 409);
  const { value } = await c.req.json<{ value?: unknown }>().catch(() => ({ value: undefined }));
  let saved;
  try { saved = setSecret(b.user_id, b.id, row.body.name, row.body.label, value); }
  catch (error) { return c.json({ error: (error as Error).message }, 400); }
  updateRow(b.id, row.seq, { ...row.body, status: 'saved' });
  resumeWithNote(b.id, `The user securely provided ${saved.label}; available as secret ${saved.name}; never print it. Reference it as {{secret:${saved.name}}} in tool arguments or $${saved.name} in shell commands, then continue.`);
  return c.json({ ok: true, secret: saved });
});

api.get('/bots/:id/secrets', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ secrets: listSecrets(b.user_id, b.id) }) : c.json({ error: 'not found' }, 404);
});

api.delete('/bots/:id/secrets/:name', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  deleteSecret(b.user_id, b.id, c.req.param('name'));
  return c.json({ ok: true, secrets: listSecrets(b.user_id, b.id) });
});

// ---------- routines / tasks / memories ----------

api.get('/bots/:id/routines', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const approvals = db.prepare(`
    SELECT d.routine_id, d.attachment, d.status FROM routine_email_delivery d
    JOIN routines r ON r.id=d.routine_id WHERE r.bot_id=? AND d.status<>'revoked'
  `).all(b.id) as { routine_id: string; attachment: string; status: 'approved' | 'needs_approval' }[];
  const byRoutine = new Map(approvals.map(({ routine_id, attachment, status }) => [routine_id, { attachment, status }]));
  return c.json({ routines: listRoutines(b.id).map(routine => ({
    ...routine, emailDelivery: byRoutine.get(routine.id) ?? null,
  })) });
});

api.patch('/routines/:id', async (c) => {
  const p = await c.req.json();
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  const enabled = p.enabled === undefined ? !!r.enabled : !!p.enabled;
  const schedule = p.schedule ?? r.schedule; const prompt = p.prompt ?? r.prompt; const name = p.name ?? r.name;
  if (!String(schedule).startsWith('event:')) { try { const test=new Cron(schedule,{paused:true,timezone:'Europe/Paris'});test.stop(); } catch { return c.json({error:'Invalid schedule'},400); } }
  db.prepare("UPDATE routines SET enabled=?,schedule=?,prompt=?,name=?,timezone='Europe/Paris' WHERE id=?").run(enabled ? 1 : 0,schedule,prompt,name,r.id);
  const next = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(r.id));
  enabled ? scheduleRoutine(next) : unscheduleRoutine(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ routine: next });
});

api.post('/routines/:id/run', (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  runRoutine(r.id);
  return c.json({ ok: true });
});

api.put('/routines/:id/email-delivery', async (c) => {
  const body = await c.req.json<{
    attachment?: unknown;
    reviewed?: { prompt: string; schedule: string; timezone: string };
  }>().catch(() => null);
  const routine = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!routine) return c.json({ error: 'not found' }, 404);
  const { attachment, reviewed } = body ?? {};
  if (attachment === null) {
    // Keep a revoked approval so routine sends cannot fall back to general tool permissions.
    db.prepare("UPDATE routine_email_delivery SET status='revoked' WHERE routine_id=?").run(routine.id);
    return c.json({ attachment: null });
  }
  if (typeof attachment !== 'string' || !attachment.toLowerCase().endsWith('.pdf') || routine.schedule.startsWith('event:')) {
    return c.json({ error: 'Choose a PDF from the assistant’s Library and a timed routine.' }, 400);
  }
  if (reviewed && (reviewed.prompt !== routine.prompt || reviewed.schedule !== routine.schedule || reviewed.timezone !== routine.timezone)) {
    return c.json({ error: 'The routine changed. Review the current instructions and schedule, then approve again.' }, 409);
  }
  try {
    if (readArtifact(routine.bot_id, attachment).subarray(0, 5).toString() !== '%PDF-') throw new Error('Invalid PDF');
  } catch {
    return c.json({ error: 'The attachment is not a readable PDF in this assistant’s Library.' }, 400);
  }
  db.prepare(`
    INSERT INTO routine_email_delivery(routine_id,attachment,prompt,schedule,timezone,status) VALUES (?,?,?,?,?,'approved')
    ON CONFLICT(routine_id) DO UPDATE SET attachment=excluded.attachment,prompt=excluded.prompt,
      schedule=excluded.schedule,timezone=excluded.timezone,status=excluded.status
  `).run(routine.id, attachment, routine.prompt, routine.schedule, routine.timezone);
  return c.json({ attachment, schedule: routine.schedule, timezone: routine.timezone });
});

api.delete('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  unscheduleRoutine(r.id);
  await deleteEventTrigger(r.id);
  db.prepare('DELETE FROM routines WHERE id=?').run(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ ok: true });
});

api.get('/bots/:id/tasks', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ tasks: listTasks(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.get('/tasks', (c) => {
  const rows = db.prepare('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? ORDER BY t.updated_at DESC LIMIT 200').all(c.get('user').id) as any[];
  return c.json({ tasks: rows.map((r) => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at })) });
});

api.get('/bots/:id/memories', async (c) => {
  const userId = c.get('user').id;
  const b = ownBot(userId, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if ((effectiveMemoryBackend(b.id, b.generation) === 'honcho' || b.memory_backend === 'honcho') && honchoConfig().enabled) {
    await pullHonchoConclusions(userId, b.id).catch(() => 0);
  }
  const rows = db.prepare('SELECT * FROM memories WHERE bot_id=? ORDER BY created_at DESC').all(b.id) as any[];
  return c.json({
    memories: rows.map((m) => ({
      id: m.id,
      botId: m.bot_id,
      text: m.text,
      createdAt: m.created_at,
      source: m.source === 'learned' ? 'learned' : m.source === 'saved' ? 'saved' : 'chat',
      backend: m.backend === 'honcho' ? 'honcho' : 'obsidian',
      honchoId: m.honcho_id ?? null,
    })),
  });
});

api.delete('/memories/:id', (c) => {
  if (!deleteUserMemory(c.get('user').id, c.req.param('id'))) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

// ---------- computer ----------

api.get('/computer', async (c) => c.json({ computer: await refreshComputer(c.get('user').id) }));

api.post('/computer/ensure', (c) => {
  const userId = c.get('user').id;
  ensureComputer(userId).catch((e) => console.warn('[computer] ensure failed', e.message));
  return c.json({ computer: computerState(userId) });
});

api.post('/computer/suspend', async (c) => {
  await suspendComputer(c.get('user').id);
  return c.json({ computer: computerState(c.get('user').id) });
});

api.get('/bots/:id/screenshot', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const comp = db.prepare("SELECT orgo_id FROM computers WHERE user_id=? AND status='running'").get(user.id) as any;
  const scr = db.prepare('SELECT screen_id FROM screens WHERE bot_id=?').get(b.id) as any;
  if (!comp?.orgo_id || !scr) return c.body(null, 204);
  try {
    const s = await orgo.screenshot(comp.orgo_id, scr.screen_id);
    const b64 = s.image.replace(/^data:[^,]+,/, '');
    return c.body(Buffer.from(b64, 'base64'), 200, { 'Content-Type': s.mime_type ?? 'image/jpeg', 'Cache-Control': 'no-store' });
  } catch {
    return c.body(null, 204);
  }
});

// ---------- apps (Composio marketplace) ----------

api.put('/apps/composio', async (c) => {
  const user = c.get('user');
  const { apiKey } = await c.req.json<{ apiKey?: string }>().catch(() => ({ apiKey: '' }));
  try {
    await saveComposioKey(user.id, typeof apiKey === 'string' ? apiKey : '');
    hub.emit(user.id, { type: 'connections' });
    return c.json({ ok: true, configured: true, source: 'ui' as const });
  } catch (e) {
    return c.json({ error: (e as Error).message || 'Could not save Composio API key.' }, 400);
  }
});

api.delete('/apps/composio', (c) => {
  const user = c.get('user');
  deleteComposioKey(user.id);
  hub.emit(user.id, { type: 'connections' });
  const next = composioKeyFor(user.id);
  return c.json({ ok: true, configured: !!next.key, source: next.source });
});

api.get('/apps', async (c) => {
  const user = c.get('user');
  const search = (c.req.query('search') ?? '').toLowerCase();
  const category = c.req.query('category') ?? '';
  const keyInfo = composioKeyFor(user.id);
  const result = await Promise.all([catalog(user.id), connectedToolkits(user.id)]).catch(() => null);
  if (!result) return c.json({ error: 'The app catalog is currently unavailable. Try again shortly.' }, 502);
  const [all, connected] = result;
  let items: Toolkit[] = all.map((t) => ({ ...t, connected: connected.has(t.slug) }));
  if (search) items = items.filter((t) => t.name.toLowerCase().includes(search) || t.slug.includes(search) || t.description?.toLowerCase().includes(search));
  if (category) items = items.filter((t) => t.categories.some((x) => x.toLowerCase() === category.toLowerCase()));
  const categories = [...new Set(all.flatMap((t) => t.categories))].sort();
  const connectedApps = all.filter((t) => connected.has(t.slug)).map((t) => ({ ...t, connected: true }));
  const featuredApps = FEATURED_APPS.flatMap(({ slug }) => {
    const match = items.find((app) => app.slug === slug);
    return match ? [match] : [];
  });
  return c.json({ configured: !!keyInfo.key, source: keyInfo.source, apps: items.slice(0, Number(c.req.query('limit') ?? 120)), connected: [...connected], connectedApps, featuredApps, categories, total: items.length });
});

api.post('/apps/:slug/connect', async (c) => {
  const user = c.get('user');
  if (!composioKeyFor(user.id).key) return c.json({ error: 'Add a Composio API key in Connected apps to connect this app.' }, 503);
  const slug = c.req.param('slug');
  const { botId, seq, authConfigId } = await c.req.json<{ botId?: string; seq?: number; authConfigId?: unknown }>().catch(() => ({} as { botId?: string; seq?: number; authConfigId?: unknown }));
  const shopifyAuthConfigId = slug === 'shopify' && typeof authConfigId === 'string' ? authConfigId.trim() : undefined;
  if (shopifyAuthConfigId && !/^ac_[A-Za-z0-9_-]+$/.test(shopifyAuthConfigId)) {
    return c.json({ error: 'Enter the Shopify auth config ID from Composio (starts with ac_).' }, 400);
  }
  const cb = new URL(`${env.serverUrl}/api/apps/callback`);
  cb.searchParams.set('slug', slug);
  if (botId) cb.searchParams.set('bot', botId);
  if (seq) cb.searchParams.set('seq', String(seq));
  try {
    const app = await toolkitInfo(slug, user.id);
    if (!app) return c.json({ error: 'This app is unavailable in the catalog.' }, 404);
    if (app.noAuth) return c.json({ error: 'This app is already available without signing in.' }, 400);
    const { redirectUrl } = await startConnect(user.id, slug, cb.toString(), shopifyAuthConfigId);
    if (!redirectUrl || new URL(redirectUrl).protocol !== 'https:') throw new Error('Missing HTTPS sign-in link');
    return c.json({ redirectUrl });
  } catch (error) {
    if (error instanceof AppConnectionSetupError) return c.json({ error: error.message }, 409);
    return c.json({ error: 'Couldn’t open sign-in for this app. Check its Composio configuration and try again.' }, 502);
  }
});

api.get('/apps/callback', async (c) => {
  const userId = userFromCookieHeader(c.req.header('cookie'))?.id ?? '';
  const slug = c.req.query('slug') ?? '';
  const botId = c.req.query('bot');
  const seq = Number(c.req.query('seq') ?? 0);
  const failed = c.req.query('status') === 'failed';
  let verified = false;
  if (userId && !failed) {
    const connected = await connectedToolkits(userId).catch(() => new Set<string>());
    if (connected.has(slug)) {
      verified = true;
      hub.emit(userId, { type: 'connections' });
      if (botId && seq && ownBot(userId, botId)) {
        const row = getRow(botId, seq);
        if (row?.body.type === 'card' && row.body.card === 'connect' && row.body.toolkit === slug && row.body.status === 'pending') {
          updateRow(botId, seq, { ...row.body, status: 'connected' });
          enqueue(botId, { type: 'system', text: `The user connected ${row.body.toolkitName}. Continue with what you were doing.` });
        }
      }
    }
  }
  const message = failed ? 'Connection failed. Return to Connected apps to try again.'
    : verified ? 'App connected. You can close this window.'
    : 'Return to Connected apps to check your connection.';
  const notify = verified
    ? `<script>window.opener?.postMessage({type:'grokbot-connected'},${JSON.stringify(new URL(env.appUrl).origin)});setTimeout(()=>window.close(),800)</script>`
    : '';
  return c.html(`<!doctype html><meta charset="utf-8"><title>App sign-in</title><body style="font-family:system-ui;padding:40px;text-align:center">${message}${notify}</body>`);
});

api.delete('/apps/:slug', async (c) => {
  await disconnect(c.get('user').id, c.req.param('slug'));
  hub.emit(c.get('user').id, { type: 'connections' });
  return c.json({ ok: true });
});

api.get('/policies', (c) => c.json({ policies: db.prepare('SELECT tool, mode FROM policies WHERE user_id=?').all(c.get('user').id) }));
api.delete('/policies/:tool', (c) => {
  db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(c.get('user').id, c.req.param('tool'));
  return c.json({ ok: true });
});

api.route('/voice', voiceApi);
