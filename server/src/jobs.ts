import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { sendPush } from './push.js';

export type JobState = 'queued' | 'running' | 'waiting_approval' | 'waiting_input' | 'paused' | 'completed' | 'failed' | 'cancelled';
export interface Job {
  id: string; bot_id: string; user_id: string; title: string; state: JobState; trigger: string;
  checkpoint: string; error: string | null; error_code: string | null; result: string | null;
  pause_requested: number; attempts: number; created_at: number; updated_at: number; root_id: string; parent_id: string | null;
}
export interface Checkpoint { started?: boolean; steps?: number; delivered?: number; batch?: { calls: { call_id: string; name: string; arguments: string; rowSeq: number }[]; depth: number; endTurn?: boolean } }
db.exec(`
CREATE TABLE IF NOT EXISTS jobs (
 id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 title TEXT NOT NULL, state TEXT NOT NULL, trigger TEXT NOT NULL, checkpoint TEXT NOT NULL DEFAULT '{}', error TEXT, error_code TEXT, result TEXT,
 pause_requested INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, root_id TEXT NOT NULL, parent_id TEXT,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(state,created_at);
CREATE TABLE IF NOT EXISTS job_instructions (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS job_actions (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, tool TEXT NOT NULL, arguments TEXT NOT NULL, status TEXT NOT NULL, output TEXT, started_at INTEGER NOT NULL, finished_at INTEGER);
CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, kind TEXT NOT NULL, text TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE(job_id,kind,text));
CREATE TABLE IF NOT EXISTS provider_usage (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, provider TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS shared_memories (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
`);
{
  const cols = db.prepare('PRAGMA table_info(job_instructions)').all() as { name: string }[];
  // Who added an instruction: 'user' (typed/spoken) or 'system' (hidden notes). Only user text can authorise actions.
  if (!cols.some((c) => c.name === 'source')) db.exec("ALTER TABLE job_instructions ADD COLUMN source TEXT NOT NULL DEFAULT 'user'");
}
export const jobById = (id: string) => db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as Job | undefined;
export const activeJob = (botId: string) => db.prepare("SELECT * FROM jobs WHERE bot_id=? AND state IN ('running','waiting_approval','waiting_input','paused','queued') ORDER BY created_at LIMIT 1").get(botId) as Job | undefined;
export function notify(job: Job, kind: string, text: string) {
  const inserted = db.prepare('INSERT OR IGNORE INTO notifications(id,user_id,job_id,kind,text,created_at) VALUES (?,?,?,?,?,?)').run(newId('nt'), job.user_id, job.id, kind, text, now());
  if (inserted.changes) void sendPush(job.user_id, {
    title: kind === 'completed' ? 'Task completed' : kind === 'failed' ? 'Task failed' : kind === 'waiting_approval' ? 'Your approval is needed' : 'Your assistant needs you',
    body: text,
    url: '/?view=tasks',
    tag: `job:${job.id}:${kind}`,
  });
}
export function setJobState(id: string, state: JobState, error?: string, code?: string) {
  db.prepare('UPDATE jobs SET state=?,error=?,error_code=?,updated_at=? WHERE id=?').run(state, error ?? null, code ?? null, now(), id);
  const j = jobById(id); if (!j) return;
  if (['completed','failed','waiting_input','waiting_approval'].includes(state)) notify(j, state, error ?? `${j.title}: ${state.replace('_', ' ')}`);
  hub.emit(j.user_id, { type: 'tasks', botId: j.bot_id });
}
export function checkpoint(id: string, value: Checkpoint) {
  db.prepare('UPDATE jobs SET checkpoint=?,updated_at=? WHERE id=?').run(JSON.stringify(value), now(), id);
}
export function addInstruction(id: string, text: string, source: 'user' | 'system' = 'user') {
  if (!text.trim()) throw new Error('Instruction is empty');
  db.prepare('INSERT INTO job_instructions(job_id,text,created_at,source) VALUES (?,?,?,?)').run(id, text.trim().slice(0, 30000), now(), source);
}
export function recoverJobs() {
  // Never replay an action whose outcome was lost during a crash.
  const uncertain = db.prepare("SELECT DISTINCT job_id FROM job_actions WHERE status='started'").all() as {job_id:string}[];
  for (const {job_id} of uncertain) setJobState(job_id, 'paused', 'The service stopped during an action. Check the recent actions and external service before resuming; this action will not be repeated.', 'uncertain_action');
  db.prepare("UPDATE jobs SET state='queued',updated_at=? WHERE state='running'").run(now());
  db.prepare("UPDATE rows SET body=json_set(body,'$.streaming',json('false')) WHERE json_extract(body,'$.streaming')=1").run();
}
export function createJob(botId: string, userId: string, trigger: any, parent?: Job) {
  const depth = trigger.depth ?? 0;
  if (depth > 2) throw new Error('Delegation depth limit reached');
  const id = newId('job'); const root = parent?.root_id ?? id;
  if (parent && (db.prepare('SELECT COUNT(*) n FROM jobs WHERE root_id=?').get(root) as any).n >= 8) throw new Error('Delegation limit: at most eight jobs in a task tree');
  const title = String(trigger.text ?? trigger.prompt ?? trigger.name ?? 'Continue task').slice(0, 160);
  db.prepare('INSERT INTO jobs(id,bot_id,user_id,title,state,trigger,root_id,parent_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, botId, userId, title, 'queued', JSON.stringify(trigger), root, parent?.id ?? null, now(), now());
  return jobById(id)!;
}
