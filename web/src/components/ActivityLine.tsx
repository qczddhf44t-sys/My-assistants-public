import { useEffect, useRef, useState } from 'react';
import type { Bot, LiveState, Row, ToolCallBody } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { activityPhrase } from '../lib/phrases';
import { JOB_STATE_LABEL, jobIsPaused, type ActiveJob } from '../lib/activeJob';
import { safeText } from '../lib/safeText';
import { useConfigUI } from '../configStore';

/** Tool-call steps of the current turn (since the last message the user typed). */
function currentSteps(rows: Row[]): ToolCallBody[] {
  const out: ToolCallBody[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const b = rows[i].body;
    if (b.type === 'message' && b.role === 'user' && !b.from) break;
    if (b.type === 'tool-call') out.unshift(b);
  }
  return out;
}

/**
 * The single live status row: bouncing mascot + one shimmering line with the current step,
 * plus small ghost controls (pause/resume, stop, details) when a background job is attached.
 */
export function ActivityLine({ bot, live, rows, job, onControl }: {
  bot: Bot; live: LiveState | undefined; rows: Row[]; job?: ActiveJob | null; onControl?: (action: 'pause' | 'resume' | 'cancel') => Promise<void>;
}) {
  const [now, setNow] = useState(Date.now());
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const logRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open) logRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [open]);

  const running = !!live?.isRunning;
  const paused = jobIsPaused(job ?? null);
  const waiting = !running && (!!live?.awaiting || live?.activity?.kind === 'waiting_for_you' || job?.state === 'waiting_input' || job?.state === 'waiting_approval');
  const tick = Math.floor((now - (live?.activity?.since ?? live?.startedAt ?? now)) / 6000);
  const phrase = (running && live
    ? activityPhrase(live, rows, tick)
    : live?.awaiting ? 'Needs your input'
    : job ? (job.pause_requested && job.state === 'running' ? 'Pausing at the next safe point' : JOB_STATE_LABEL[job.state] ?? 'Working on it')
    : 'Working on it') || 'Working on it';
  const [lead, ...restWords] = phrase.split(' ');
  const rest = restWords.join(' ');
  const still = waiting || paused;
  const steps = currentSteps(rows);
  const detail = safeText(job?.error) || safeText(job?.title) || (waiting ? safeText(live?.awaiting?.reason) : '');

  const act = async (action: 'pause' | 'resume' | 'cancel') => {
    if (!onControl || busy) return;
    setBusy(true); setError('');
    try { await onControl(action); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className={`status-row${still ? ' is-still' : ''}${waiting ? ' is-waiting' : ''}${open ? ' is-open' : ''}`}>
      <div className="status-row__line">
        <span className="status-row__mark" aria-hidden><BotAvatarFor bot={bot} size={26} animated mood={waiting ? 'waiting' : paused ? 'idle' : 'working'} /></span>
        <span className="status-row__text" role="status" aria-live="polite" title={detail || phrase} key={phrase}>
          <span className="status-row__lead">{lead}</span>{rest ? <> <span className="status-row__rest">{rest}</span></> : null}
        </span>
        <span className="status-row__actions">
          {job && onControl && !(job.pause_requested && job.state === 'running') && (
            <button type="button" className="status-row__btn" disabled={busy} onClick={() => void act(paused ? 'resume' : 'pause')} aria-label={paused ? 'Resume' : 'Pause'} title={paused ? 'Resume' : 'Pause'}>
              {paused
                ? <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.5 2.2v7.6L9.6 6 3.5 2.2Z" fill="currentColor" /></svg>
                : <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2.6" y="2" width="2.3" height="8" rx=".7" fill="currentColor" /><rect x="7.1" y="2" width="2.3" height="8" rx=".7" fill="currentColor" /></svg>}
            </button>
          )}
          {job && onControl && (
            <button type="button" className="status-row__btn" disabled={busy} onClick={() => void act('cancel')} aria-label="Cancel" title="Cancel">
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2.5" y="2.5" width="7" height="7" rx="1.4" fill="currentColor" /></svg>
            </button>
          )}
          {(job || steps.length > 0) && (
            <button type="button" className="status-row__btn status-row__details" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={open ? "Hide details" : "Details"} title={open ? "Hide details" : "Show details"}>
              <span>Details</span>
              <svg className="status-row__chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 3.8 5 6.3l2.5-2.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          )}
        </span>
      </div>
      {error && <div className="status-row__error" role="alert">{error}</div>}
      {open && (
        <div className="status-row__log" ref={logRef}>
          {detail && <div className="status-row__job">{detail}</div>}
          {steps.length > 0 ? (
            <ul>
              {steps.map((s) => (
                <li key={s.callId} className={`is-${s.status}`}>
                  <span className="status-row__dot" />
                  <span className="status-row__step">{safeText(s.label)}</span>
                  {safeText(s.summary) && <span className="status-row__sum">{safeText(s.summary)}</span>}
                  {s.status === 'error' && <span className="status-row__sum">Failed</span>}
                  {s.status === 'denied' && <span className="status-row__sum">Not allowed</span>}
                </li>
              ))}
            </ul>
          ) : <div className="status-row__sum">No steps yet in this turn.</div>}
          {job && <button type="button" className="status-row__link" onClick={() => useConfigUI.getState().setView('tasks')}>Open in My tasks</button>}
        </div>
      )}
    </div>
  );
}
