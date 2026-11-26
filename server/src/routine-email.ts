import { db } from './db.js';
import type { Job } from './jobs.js';

db.exec(`
CREATE TABLE IF NOT EXISTS routine_email_delivery (
 routine_id TEXT PRIMARY KEY REFERENCES routines(id) ON DELETE CASCADE,
 attachment TEXT NOT NULL,
 prompt TEXT NOT NULL,
 schedule TEXT NOT NULL,
 timezone TEXT NOT NULL
)
`);

export function routineEmailAttachment(routineId: string, botId: string, prompt: string): string | undefined {
  const approval = db.prepare(`
    SELECT d.attachment FROM routine_email_delivery d JOIN routines r ON r.id=d.routine_id
    WHERE r.id=? AND r.bot_id=? AND r.enabled=1 AND r.prompt=d.prompt AND d.prompt=?
      AND r.schedule=d.schedule AND r.timezone=d.timezone
  `).get(routineId, botId, prompt) as { attachment: string } | undefined;
  return approval?.attachment;
}

export function routineEmailDecision(job: Job, draftId: unknown): 'allow' | 'block' | undefined {
  const trigger = JSON.parse(job.trigger);
  if (trigger.type !== 'routine') return undefined;
  if (!db.prepare('SELECT 1 FROM routine_email_delivery WHERE routine_id=?').get(trigger.routineId)) return undefined;
  const attachment = routineEmailAttachment(trigger.routineId, job.bot_id, trigger.prompt);
  if (!attachment || !trigger.scheduled || typeof draftId !== 'string') return 'block';

  const draft = db.prepare(`
    SELECT recipient, attachments_json FROM email_drafts WHERE id=? AND user_id=? AND bot_id=? AND status='draft'
  `).get(draftId, job.user_id, job.bot_id) as { recipient: string; attachments_json: string | null } | undefined;
  if (!draft || draft.attachments_json !== JSON.stringify([attachment]) || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(draft.recipient)) return 'block';
  const createdHere = db.prepare(`
    SELECT 1 FROM job_actions WHERE job_id=? AND tool='draft_email' AND status='done'
    AND CASE WHEN json_valid(json_extract(output,'$.output'))
      THEN json_extract(json_extract(output,'$.output'),'$.id') END = ?
  `).get(job.id, draftId);
  if (!createdHere) return 'block';

  const priorSend = db.prepare(`
    SELECT 1 FROM email_drafts WHERE bot_id=? AND status='sent' AND lower(trim(recipient))=lower(trim(?))
  `).get(job.bot_id, draft.recipient);
  if (priorSend) return 'block';
  const sent = db.prepare(`
    SELECT count(*) n FROM job_actions WHERE job_id=? AND tool='send_email' AND status='done'
  `).get(job.id) as { n: number };
  return sent.n < 10 ? 'allow' : 'block';
}
