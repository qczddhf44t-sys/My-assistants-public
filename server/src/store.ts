import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import type { Bot, LiveState, Row, RowBody, RowKind, Routine, Task } from './types.js';
import { DEFAULT_THINKING_EFFORT, isThinkingEffort } from './thinking-effort.js';
import { Cron } from 'croner';
import { wipeIncognitoGeneration } from './privacy-settings.js';
import { resolveModelProvider } from './providers/model.js';
import { accountRow } from './providers/accounts.js';
import { normalizePermissionMode } from './permission-mode.js';
import { getBotMemoryBackends } from './memory-backend.js';

// ---------- bots ----------

/** "ChatGPT Khalgmail" under "ChatGPT" → "Khalgmail" so the model line doesn't repeat the provider. */
function stripProviderPrefix(accountLabel: string, providerLabel: string): string {
  const base = providerLabel.split('(')[0].trim();
  if (!base) return accountLabel;
  const escaped = base.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
  const stripped = accountLabel.replace(new RegExp('^\\s*' + escaped + '\\s*[·:\\-–—]?\\s*', 'i'), '').trim();
  return stripped || accountLabel;
}

export function toBot(r: any): Bot {
  const last = db
    .prepare("SELECT body, created_at FROM rows WHERE bot_id=? AND generation=? AND kind IN ('message','card','event') ORDER BY seq DESC LIMIT 1")
    .get(r.id, r.generation) as any;
  let lastPreview: string | null = null;
  if (last) {
    const b = JSON.parse(last.body) as RowBody;
    lastPreview =
      b.type === 'message' ? b.text : b.type === 'card' ? (b.card === 'approval' ? `Waiting for you: ${b.title}` : b.card === 'question' ? b.question : b.card === 'connect' ? `Connect ${b.toolkitName}` : b.card === 'secret' ? (b.status === 'saved' ? `Secrets · Saved · ${b.label}` : `Secure input: ${b.label}`) : 'Draft') : b.type === 'event' ? b.text : null;
  }
  const memBackends = getBotMemoryBackends(r.id, r.generation);
  return {
    id: r.id,
    name: r.name,
    label: r.label,
    description: r.description,
    instructions: r.instructions,
    avatarShape: r.avatar_shape,
    avatarColor: r.avatar_color,
    mode: r.mode,
    isPrimary: !!r.is_primary,
    kind: r.kind === 'room' ? 'room' : 'agent',
    pinned: !!r.pinned,
    effort: isThinkingEffort(r.effort) ? r.effort : DEFAULT_THINKING_EFFORT,
    voice: r.voice ?? 'luna',
    voiceSpeed: r.voice_speed ?? 1,
    voiceLanguage: r.voice_language ?? 'auto',
    ttsVoice: r.tts_voice ?? 'af_heart',
    voiceProvider: r.voice_provider === 'xai' ? 'xai' : 'kokoro',
    llmAccountId: r.llm_account_id ?? '',
    llmProvider: r.llm_provider ?? '',
    llmModel: r.llm_model ?? '',
    llmTask: r.llm_task ?? '',
    memoryEnabled: r.memory_enabled !== 0,
    memoryBackend: memBackends.memoryBackend,
    conversationMemoryBackend: memBackends.conversationMemoryBackend,
    conversationMemoryInherited: memBackends.conversationMemoryInherited,
    permissionMode: normalizePermissionMode(r.permission_mode),
    actionGate: r.action_gate !== 0,
    macControl: r.mac_control !== 0,
    resolvedLlm: (() => {
      const inherited = !r.llm_account_id && !String(r.llm_provider ?? '').trim() && !String(r.llm_task ?? '').trim();
      try {
        const resolved = resolveModelProvider(r.user_id, r);
        const label = resolved.source === 'claude' ? 'Claude (paid)' : resolved.source === 'gemini' ? 'Gemini (free tier)' : resolved.source === 'custom' ? 'Custom model (your key)' : resolved.accountLabel ? resolved.accountLabel.split(' · ')[0] : 'ChatGPT';
        const task = resolved.task || r.llm_task || '';
        const auto = !!task && inherited === false && !r.llm_account_id;
        const baseLabel = resolved.accountLabel ? `${label} · ${stripProviderPrefix(resolved.accountLabel, label)}` : label;
        const autoLabel = auto && task ? `Auto · ${String(task).replace('long_docs','Long docs').replace('tools','Tools').replace('coding','Coding').replace('writing','Writing').replace('chat','Chat')}` : '';
        return { provider: resolved.source, model: resolved.model, label: autoLabel ? `${autoLabel} · ${baseLabel}` : baseLabel, accountLabel: resolved.accountLabel, accountIdentity: resolved.accountIdentity, didFallback: resolved.didFallback, inherited, task: task || undefined, auto };
      } catch {
        let accountLabel: string | undefined, accountIdentity: string | null | undefined;
        if (r.llm_account_id) try { const account = accountRow(r.user_id,r.llm_account_id); accountLabel = account.label; accountIdentity = account.identity || null; } catch { /* preserve a useful generic state if the saved account is missing */ }
        return { provider: r.llm_provider || 'chatgpt', model: null, label: 'Selected account needs attention', accountLabel, accountIdentity, didFallback: false, inherited };
      }
    })(),
    generation: r.generation,
    unread: r.unread,
    lastPreview: lastPreview ? lastPreview.slice(0, 140) : null,
    lastActivityAt: last?.created_at ?? r.updated_at,
    createdAt: r.created_at,
  };
}

export const getBotRow = (id: string) => db.prepare('SELECT * FROM bots WHERE id=?').get(id) as any;
export const getBot = (id: string) => {
  const r = getBotRow(id);
  return r ? toBot(r) : null;
};
export const listBots = (userId: string) =>
  (db.prepare('SELECT * FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 ORDER BY is_primary DESC, created_at ASC').all(userId) as any[]).map(toBot);

export function emitBot(botId: string) {
  const r = getBotRow(botId);
  if (r) hub.emit(r.user_id, { type: 'bot', bot: toBot(r) });
}

// ---------- rows ----------

function toRow(r: any): Row {
  return { botId: r.bot_id, generation: r.generation, seq: r.seq, updatedSeq: r.updated_seq, kind: r.kind, body: JSON.parse(r.body), createdAt: r.created_at };
}

function bumpRev(botId: string): number {
  db.prepare('UPDATE bots SET rev = rev + 1, updated_at=? WHERE id=?').run(now(), botId);
  return (db.prepare('SELECT rev FROM bots WHERE id=?').get(botId) as any).rev;
}

/** Append a new row. Returns its seq. */
export function appendRow(botId: string, kind: RowKind, body: RowBody): Row {
  const tx = db.transaction(() => {
    const b = db.prepare('SELECT user_id, generation, next_seq FROM bots WHERE id=?').get(botId) as any;
    const seq = b.next_seq;
    db.prepare('UPDATE bots SET next_seq = next_seq + 1 WHERE id=?').run(botId);
    const rev = bumpRev(botId);
    const t = now();
    db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)').run(botId, b.generation, seq, rev, kind, JSON.stringify(body), t);
    return { userId: b.user_id as string, row: { botId, generation: b.generation, seq, updatedSeq: rev, kind, body, createdAt: t } as Row };
  });
  const { userId, row } = tx();
  hub.emit(userId, { type: 'rows', botId, generation: row.generation, rows: [row] });
  return row;
}

/** Rewrite an existing row's body (e.g. streaming text, card status). */
export function updateRow(botId: string, seq: number, body: RowBody): Row | null {
  const tx = db.transaction(() => {
    const b = db.prepare('SELECT user_id, generation FROM bots WHERE id=?').get(botId) as any;
    const existing = db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?').get(botId, b.generation, seq) as any;
    if (!existing) return null;
    const rev = bumpRev(botId);
    db.prepare('UPDATE rows SET body=?, updated_seq=? WHERE bot_id=? AND generation=? AND seq=?').run(JSON.stringify(body), rev, botId, b.generation, seq);
    return { userId: b.user_id as string, row: { ...toRow(existing), body, updatedSeq: rev } as Row };
  });
  const res = tx();
  if (!res) return null;
  hub.emit(res.userId, { type: 'rows', botId, generation: res.row.generation, rows: [res.row] });
  return res.row;
}

export function getRow(botId: string, seq: number): Row | null {
  const b = getBotRow(botId);
  const r = db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?').get(botId, b.generation, seq);
  return r ? toRow(r) : null;
}

export function listRows(botId: string, opts: { beforeSeq?: number; limit?: number; afterRev?: number } = {}): Row[] {
  const b = getBotRow(botId);
  if (!b) return [];
  if (opts.afterRev !== undefined) {
    return (db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND updated_seq>? ORDER BY seq ASC').all(botId, b.generation, opts.afterRev) as any[]).map(toRow);
  }
  const limit = Math.min(opts.limit ?? 200, 500);
  const rows = (opts.beforeSeq
    ? db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq<? ORDER BY seq DESC LIMIT ?').all(botId, b.generation, opts.beforeSeq, limit)
    : db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? ORDER BY seq DESC LIMIT ?').all(botId, b.generation, limit)) as any[];
  return rows.reverse().map(toRow);
}

export function clearConversation(botId: string) {
  const b = getBotRow(botId);
  wipeIncognitoGeneration(botId, b.generation);
  db.prepare('UPDATE bots SET generation = generation + 1, next_seq = 1 WHERE id=?').run(botId);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
  hub.emit(b.user_id, { type: 'cleared', botId, generation: b.generation + 1 });
}

// ---------- LLM history (Responses API input items) ----------

export function loadHistory(botId: string): any[] {
  const b = getBotRow(botId);
  return (db.prepare('SELECT item FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx ASC').all(botId, b.generation) as any[]).map((r) => JSON.parse(r.item));
}

export function appendHistory(botId: string, items: any[]) {
  if (!items.length) return;
  const b = getBotRow(botId);
  const start = ((db.prepare('SELECT MAX(idx) m FROM llm_items WHERE bot_id=? AND generation=?').get(botId, b.generation) as any).m ?? -1) + 1;
  const ins = db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES (?,?,?,?)');
  db.transaction(() => items.forEach((it, i) => ins.run(botId, b.generation, start + i, JSON.stringify(it))))();
}

// ---------- live state ----------

const live = new Map<string, LiveState>();

export function getLive(botId: string): LiveState {
  return live.get(botId) ?? { botId, isRunning: false, activity: null, awaiting: null, startedAt: null };
}

export function setLive(botId: string, patch: Partial<LiveState>) {
  const next = { ...getLive(botId), ...patch, botId };
  live.set(botId, next);
  const b = getBotRow(botId);
  if (b) hub.emit(b.user_id, { type: 'live', state: next });
}

export const allLive = (userId: string) => listBots(userId).map((b) => getLive(b.id));

// ---------- routines / tasks ----------

export function describeCron(expr: string): string {
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [m, h, dom, mon, dow] = p;
  const time = /^\d+$/.test(m) && /^\d+$/.test(h) ? new Date(2000, 0, 1, +h, +m).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : null;
  if (time && dom === '*' && mon === '*' && dow === '*') return `Every day at ${time}`;
  if (time && dom === '*' && mon === '*' && dow === '1-5') return `Weekdays at ${time}`;
  if (time && dom === '*' && mon === '*' && /^[0-6]$/.test(dow)) return `Every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][+dow]} at ${time}`;
  if (m === '0' && h === '*') return 'Every hour';
  if (/^\*\/\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every ${m.slice(2)} minutes`;
  if (m === '0' && /^\*\/\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') return `Every ${h.slice(2)} hours`;
  return expr;
}

function describeEventSlug(schedule: string) {
  const words = schedule.slice(6).split('_');
  const app = words.shift() ?? '';
  return `When ${app.charAt(0) + app.slice(1).toLowerCase()}: ${words.join(' ').toLowerCase()}`;
}

export function toRoutine(r: any): Routine {
  let nextRunAt: number | null = null;
  try {
    nextRunAt = r.enabled ? new Cron(r.schedule, { timezone: r.timezone, paused: true }).nextRun()?.getTime() ?? null : null;
  } catch { /* invalid cron */ }
  return {
    id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone,
    enabled: !!r.enabled, nextRunAt, lastRunAt: r.last_run_at, description: r.schedule.startsWith('event:') ? describeEventSlug(r.schedule) : describeCron(r.schedule),
  };
}

export const listRoutines = (botId: string) => (db.prepare('SELECT * FROM routines WHERE bot_id=? ORDER BY created_at').all(botId) as any[]).map(toRoutine);

export const toTask = (r: any): Task => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at });
export const listTasks = (botId: string) => (db.prepare('SELECT * FROM tasks WHERE bot_id=? ORDER BY updated_at DESC').all(botId) as any[]).map(toTask);
