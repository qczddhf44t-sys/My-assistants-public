import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { db, now } from './db.js';
import { env } from './env.js';
import { requireUser, userFromToken, type AuthVars } from './lib/auth.js';
import { resolveApproval } from './agent/loop.js';
import { macRelayStatus, triggerMacEmergencyStop } from './mac-relay.js';
import { sendPush } from './push.js';
import { submitMessage } from './routes.js';
import { appendRow, emitBot, getBotRow, listBots, listRows } from './store.js';
import type { User } from './types.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS watch_devices (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
    digest TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS watch_sends (
    device_id TEXT NOT NULL REFERENCES watch_devices(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL, PRIMARY KEY(device_id, request_id)
  );
`);

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function ownerFromSessionOrCompanion(cookieSession: string | undefined, authHeader: string | undefined): { id: string; email: string } | null {
  const sessionUser = userFromToken(cookieSession);
  if (sessionUser && sessionUser.email.toLowerCase() === env.ownerEmail.toLowerCase()) {
    return { id: sessionUser.id, email: sessionUser.email };
  }
  const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader ?? '')?.[1];
  if (!bearer) return null;
  const candidateHash = digest(bearer);
  const candidateBuf = Buffer.from(candidateHash, 'hex');

  // Check paired Mac companion devices (table exists when mac-relay is loaded)
  try {
    const macRows = db.prepare('SELECT user_id, token_hash FROM mac_companion_devices WHERE revoked_at IS NULL').all() as { user_id: string; token_hash: string }[];
    for (const row of macRows) {
      const rowBuf = Buffer.from(row.token_hash, 'hex');
      if (rowBuf.length === candidateBuf.length && timingSafeEqual(rowBuf, candidateBuf)) {
        const u = db.prepare('SELECT id, email FROM users WHERE id = ?').get(row.user_id) as { id: string; email: string } | undefined;
        if (u && u.email.toLowerCase() === env.ownerEmail.toLowerCase()) return u;
      }
    }
  } catch {
    // mac_companion_devices table not initialized in standalone watch test
  }

  // Check paired Watch devices
  const watchRow = db.prepare(`
    SELECT u.id, u.email FROM watch_devices d JOIN users u ON u.id = d.user_id
    WHERE d.digest = ? AND d.expires_at > ?
  `).get(candidateHash, now()) as { id: string; email: string } | undefined;
  if (watchRow && watchRow.email.toLowerCase() === env.ownerEmail.toLowerCase()) return watchRow;
  return null;
}

export const watchApi = new Hono<AuthVars & { Variables: { deviceId: string } }>();
watchApi.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  await next();
});

watchApi.post('/pair', requireUser, c => {
  const id = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const userId = c.get('user').id;
  db.transaction(() => {
    db.prepare('DELETE FROM watch_devices WHERE user_id = ?').run(userId);
    db.prepare('INSERT INTO watch_devices VALUES (?, ?, ?, ?)').run(id, userId, digest(token), now() + 90 * 86400000);
  })();
  return c.json({ token });
});

watchApi.delete('/pair', requireUser, c => {
  db.prepare('DELETE FROM watch_devices WHERE user_id = ?').run(c.get('user').id);
  return c.json({ ok: true });
});

watchApi.post('/reinstall-notify', async c => {
  const owner = ownerFromSessionOrCompanion(getCookie(c, 'grokbot_session'), c.req.header('Authorization'));
  if (!owner) return c.json({ error: 'unauthenticated' }, 401);
  const body = await c.req.json().catch(() => ({})) as { status?: string; message?: string; detail?: string };
  const status = body.status === 'installed' ? 'installed' : 'action_required';
  const message = (typeof body.message === 'string' && body.message.trim())
    ? body.message.trim().slice(0, 400)
    : status === 'installed'
      ? 'Apple Watch & iPhone apps were automatically reinstalled.'
      : 'Apple Watch automatic reinstall needs your action: connect and unlock your iPhone and Apple Watch.';
  const title = status === 'installed' ? 'Apple Watch App Updated' : 'Apple Watch Reinstall Needs You';

  let pushed = 0;
  if (status === 'action_required') {
    pushed = await sendPush(owner.id, {
      title,
      body: message,
      tag: 'watch-auto-reinstall',
      url: '/',
    }).catch(() => 0);

    const primaryBot = db.prepare('SELECT id FROM bots WHERE user_id = ? ORDER BY is_primary DESC, created_at ASC LIMIT 1').get(owner.id) as { id: string } | undefined;
    if (primaryBot) {
      appendRow(primaryBot.id, 'notice', {
        type: 'notice',
        text: `⌚ ${title}: ${message}${body.detail ? ` (${String(body.detail).slice(0, 200)})` : ''}`,
        tone: 'warn',
      });
      emitBot(primaryBot.id);
    }
  }
  return c.json({ ok: true, status, pushed, message });
});

watchApi.use('*', async (c, next) => {
  const token = /^Bearer ([\w-]{43})$/.exec(c.req.header('Authorization') ?? '')?.[1];
  const device = token && db.prepare(`
    SELECT u.id, u.email, u.name, u.avatar_url AS avatarUrl, d.id AS deviceId FROM watch_devices d JOIN users u ON u.id = d.user_id
    WHERE d.digest = ? AND d.expires_at > ?
  `).get(digest(token), now()) as (User & { deviceId: string }) | undefined;
  if (!device || device.email.toLowerCase() !== env.ownerEmail.toLowerCase()) return c.json({ error: 'Pair your Watch again.' }, 401);
  c.set('user', device);
  c.set('deviceId', device.deviceId);
  await next();
});

watchApi.get('/bots', c => c.json({
  bots: listBots(c.get('user').id).map(({ id, name, avatarShape, avatarColor }) => ({ id, name, avatarShape, avatarColor })),
  release: process.env.APP_RELEASE ?? 'development',
}));

watchApi.get('/bots/:id/rows', c => {
  const bot = getBotRow(c.req.param('id'));
  if (!bot || bot.user_id !== c.get('user').id) return c.json({ error: 'Conversation unavailable.' }, 404);
  const rows = listRows(bot.id, { limit: 60 }).flatMap(({ seq, body }) => {
    switch (body.type) {
      case 'message': return [{ seq, role: body.role, text: body.text }];
      case 'notice': return [{ seq, role: 'notice', text: body.text }];
      case 'card': {
        if (body.status !== 'pending') return [];
        if (body.card === 'approval') {
          return [{
            seq,
            role: 'notice',
            text: body.title || 'Approval required.',
            cardType: 'approval',
            approvalId: body.approvalId,
            title: body.title || 'Approve action?',
            detail: body.detail || '',
          }];
        }
        if (body.card === 'question') {
          return [{
            seq,
            role: 'notice',
            text: body.question || 'Question from assistant.',
            cardType: 'question',
            question: body.question || 'Choose an option:',
            options: Array.isArray(body.options) ? body.options.slice(0, 6) : [],
          }];
        }
        return [{ seq, role: 'notice', text: 'Continue on iPhone.' }];
      }
      default: return [];
    }
  });
  return c.json({ rows });
});

watchApi.post('/bots/:id/approvals/:approvalId', async c => {
  const bot = getBotRow(c.req.param('id'));
  if (!bot || bot.user_id !== c.get('user').id) return c.json({ error: 'Conversation unavailable.' }, 404);
  const body = await c.req.json().catch(() => null) as { decision?: unknown } | null;
  const decision = body?.decision;
  if (decision !== 'allow' && decision !== 'always' && decision !== 'deny') {
    return c.json({ error: 'Decision must be allow, always, or deny.' }, 400);
  }
  try {
    resolveApproval(c.get('user').id, c.req.param('approvalId'), decision);
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: (err as Error).message || 'Could not resolve approval.' }, 404);
  }
});

watchApi.get('/jobs', c => c.json({
  jobs: db.prepare('SELECT id, bot_id AS botId, state FROM jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT 20').all(c.get('user').id),
}));

watchApi.get('/mac/status', c => {
  const s = macRelayStatus();
  return c.json({ connected: s.connected, paired: s.paired, enabled: s.enabled, deviceName: s.deviceName });
});

watchApi.post('/mac/emergency-stop', c => {
  const s = triggerMacEmergencyStop('Emergency stop triggered from Apple Watch');
  return c.json({ ok: true, enabled: s.enabled, connected: s.connected, stoppedActions: s.stoppedActions });
});

watchApi.post('/bots/:id/messages', async c => {
  const requestId = c.req.header('Idempotency-Key');
  const body = await c.req.json().catch(() => null);
  if (!requestId || !/^[0-9a-f-]{36}$/i.test(requestId) ||
      typeof body?.text !== 'string' || !body.text.trim() || body.text.length > 8000 || body.attachments !== undefined) {
    return c.json({ error: 'Enter a message of up to 8,000 characters.' }, 400);
  }
  return submitMessage(c, { id: c.get('deviceId'), requestId });
});
