import { useCallback, useEffect, useState } from 'react';
import { safeText } from './safeText';

export interface ActiveJob { id: string; state: string; title?: string; error?: string | null; pause_requested?: boolean | number }

async function jobRequest(path: string, method = 'GET', body?: unknown) {
  const r = await fetch('/api' + path, { method, credentials: 'include', headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error(safeText(data.error, 'Request failed'));
  return data;
}

/** Polls the bot's active background job (same endpoint the old job bar used). */
export function useActiveJob(botId: string) {
  const [job, setJob] = useState<ActiveJob | null>(null);
  const load = useCallback(() => jobRequest(`/bots/${botId}/active-job`).then((r) => setJob(r?.job ?? null)).catch(() => {}), [botId]);
  useEffect(() => { setJob(null); void load(); const t = setInterval(() => void load(), 2000); return () => clearInterval(t); }, [load]);
  const control = useCallback(async (action: 'pause' | 'resume' | 'cancel') => {
    if (!job) return;
    await jobRequest(`/jobs/${job.id}/control`, 'POST', { action });
    await load();
  }, [job, load]);
  return { job, control };
}

export const JOB_ENDED = (s: string) => ['completed', 'failed', 'cancelled'].includes(s);
export const jobIsPaused = (j: ActiveJob | null) => !!j && ['paused', 'waiting_input'].includes(j.state);
export const JOB_STATE_LABEL: Record<string, string> = { queued: 'Queued', running: 'Working on it', waiting_approval: 'Waiting for your approval', waiting_input: 'Needs your input', paused: 'Paused' };
