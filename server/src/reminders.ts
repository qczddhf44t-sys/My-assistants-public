import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { sendPush } from './push.js';
import { appendRow } from './store.js';

export interface Reminder { id: string; bot_id: string; user_id: string; message: string; run_at: number; created_at: number; delivered_at: number | null; cancelled_at: number | null }

db.exec(`CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  run_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  cancelled_at INTEGER
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders(delivered_at,cancelled_at,run_at)`);

let timer: NodeJS.Timeout | null = null;

export function createReminder(botId: string, userId: string, message: unknown, runAt: unknown, delayMinutes?: unknown) {
  const text = typeof message === 'string' ? message.trim() : '';
  const delay = typeof delayMinutes === 'number' && Number.isFinite(delayMinutes) ? delayMinutes : null;
  const at = delay !== null ? now() + delay * 60_000 : typeof runAt === 'number' ? runAt : Date.parse(String(runAt ?? ''));
  if (!text || text.length > 1000) throw new Error('The reminder needs a message.');
  if (!Number.isFinite(at) || at < now() - 5_000 || at > now() + 5 * 366 * 24 * 3600_000) throw new Error('Pick a valid future date within the next five years.');
  const id = newId('rem');
  db.prepare('INSERT INTO reminders(id,bot_id,user_id,message,run_at,created_at) VALUES (?,?,?,?,?,?)').run(id, botId, userId, text, at, now());
  return db.prepare('SELECT * FROM reminders WHERE id=?').get(id) as Reminder;
}

export const listReminders = (userId: string) => db.prepare('SELECT * FROM reminders WHERE user_id=? AND delivered_at IS NULL AND cancelled_at IS NULL ORDER BY run_at LIMIT 100').all(userId) as Reminder[];

export function cancelReminder(userId: string, id: string) {
  return db.prepare('UPDATE reminders SET cancelled_at=? WHERE id=? AND user_id=? AND delivered_at IS NULL AND cancelled_at IS NULL').run(now(), id, userId).changes > 0;
}

export async function processDueReminders(at = now()) {
  const due = db.prepare('SELECT * FROM reminders WHERE delivered_at IS NULL AND cancelled_at IS NULL AND run_at<=? ORDER BY run_at LIMIT 100').all(at) as Reminder[];
  let delivered = 0;
  for (const reminder of due) {
    const claimed = db.prepare('UPDATE reminders SET delivered_at=? WHERE id=? AND delivered_at IS NULL AND cancelled_at IS NULL').run(at, reminder.id);
    if (!claimed.changes) continue;
    appendRow(reminder.bot_id, 'notice', { type: 'notice', tone: 'info', text: `Reminder: ${reminder.message}` });
    await sendPush(reminder.user_id, { title: 'Reminder', body: reminder.message, url: `/?bot=${encodeURIComponent(reminder.bot_id)}`, tag: `reminder:${reminder.id}` });
    delivered++;
  }
  return delivered;
}

export function startReminders() {
  if (timer) return;
  void processDueReminders();
  timer = setInterval(() => void processDueReminders(), 15_000);
  timer.unref();
}

export function stopReminders() { if (timer) clearInterval(timer); timer = null; }
