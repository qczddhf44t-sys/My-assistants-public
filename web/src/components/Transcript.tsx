import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Bot, LiveState, MessageBody, Row, ToolCallBody } from '@shared/types';
import { BotAvatar, BotAvatarFor } from '../avatar/BotAvatar';
import { clock, dividerLabel } from '../lib/time';
import { useStore } from '../store';
import { ActivityLine } from './ActivityLine';
import { JOB_ENDED, useActiveJob } from '../lib/activeJob';
import { CardRow } from './cards/Cards';
import { Icon } from './Icon';
import { Markdown } from './Markdown';
import { canSpeakAloud, speakText, unlockSpeech } from '../lib/speech';
import { SpokenEngineBadge } from './SpokenEngineBadge';
import { safeText } from '../lib/safeText';
import { detectLanguage } from '../lib/callPrefs';
import { spokenVoiceFor } from '../lib/ttsText';

type Item =
  | { kind: 'divider'; key: string; ts: number }
  | { kind: 'group'; key: string; side: 'left' | 'right'; from?: MessageBody['from']; rows: Row[] }
  | { kind: 'steps'; key: string; rows: Row[] }
  | { kind: 'row'; key: string; row: Row };

const DIVIDER_GAP = 60 * 60 * 1000;
const GROUP_GAP = 5 * 60 * 1000;

/** Turns rows into render items: date dividers, grouped bubbles, collapsed tool-call steps, cards, events. */
function buildItems(rows: Row[]): Item[] {
  const items: Item[] = [];
  let prevTs = 0;
  for (const row of rows) {
    if (!prevTs || row.createdAt - prevTs > DIVIDER_GAP) items.push({ kind: 'divider', key: `d${row.seq}`, ts: row.createdAt });
    prevTs = row.createdAt;
    const last = items[items.length - 1];
    const b = row.body;
    if (b.type === 'tool-call') {
      if (last?.kind === 'steps') last.rows.push(row);
      else items.push({ kind: 'steps', key: `s${row.seq}`, rows: [row] });
      continue;
    }
    if (b.type === 'message') {
      if (!b.text && !b.streaming && !b.attachments?.length) continue;
      const side = b.role === 'user' && (!b.from || b.from.kind === 'voice') ? 'right' : 'left';
      const sender = b.from ? `${b.from.kind}:${b.from.id}` : b.role;
      const lastRow = last?.kind === 'group' ? last.rows[last.rows.length - 1] : null;
      const lastBody = lastRow?.body as MessageBody | undefined;
      const lastSender = lastBody ? (lastBody.from ? `${lastBody.from.kind}:${lastBody.from.id}` : lastBody.role) : null;
      if (last?.kind === 'group' && lastSender === sender && row.createdAt - lastRow!.createdAt < GROUP_GAP) last.rows.push(row);
      else items.push({ kind: 'group', key: `g${row.seq}`, side, from: b.from, rows: [row] });
      continue;
    }
    items.push({ kind: 'row', key: `r${row.seq}`, row });
  }
  return items;
}

function cornerClass(i: number, n: number) {
  if (n < 2) return '';
  if (i === 0) return ' is-first';
  if (i === n - 1) return ' is-last';
  return ' is-mid';
}

const Bubble = memo(function Bubble({ row, side, pos, botId, ttsVoice, voiceProvider, xaiVoice }: { row: Row; side: 'left' | 'right'; pos: string; botId?: string; ttsVoice?: string; voiceProvider?: string; xaiVoice?: string }) {
  const b = row.body as MessageBody;
  return (
    <div className={`bubble-wrap is-${side}`}>
      <div className={`bubble is-${side === 'right' ? 'user' : 'agent'}${pos}${b.streaming ? ' is-streaming' : ''}`}>
        {side === 'right' ? <div className="bubble__plain">{b.text}</div> : b.text && <Markdown text={b.text} />}
        {b.attachments?.map((file) => (
          <figure className="bubble__attachment" key={file.url}>
            {file.mime.startsWith('image/')
              ? <img src={`${file.url}?inline=1`} alt={file.name} loading="lazy" />
              : <video src={`${file.url}?inline=1`} controls playsInline preload="metadata" aria-label={file.name} />}
            <figcaption><a href={file.url} download={file.name}>Download {file.name}</a></figcaption>
          </figure>
        ))}
        {b.citations && b.citations.length > 0 && (
          <div className="bubble__cites">
            {b.citations.slice(0, 6).map((c, i) => {
              let host = c.url;
              try { host = new URL(c.url).hostname.replace(/^www\./, ''); } catch { /* keep */ }
              return <a key={i} className="cite-chip" href={c.url} target="_blank" rel="noreferrer noopener" title={c.title ?? c.url}>{host}</a>;
            })}
          </div>
        )}
      </div>
      {side === 'left' && b.text && !b.streaming && canSpeakAloud() ? <button type="button" className="bubble__speak" onClick={()=>{ unlockSpeech(); speakText(b.text, detectLanguage(b.text) ?? (navigator.language || 'en-US'), undefined, spokenVoiceFor({ id: botId, ttsVoice, voiceProvider, voice: xaiVoice })); }} aria-label="Read aloud" title="Read aloud">🔊</button> : null}
      <span className="bubble__time">{clock(row.createdAt)}</span>
    </div>
  );
});

function SenderLabel({ from }: { from: NonNullable<MessageBody['from']> }) {
  const bot = useStore((s) => (from.kind === 'bot' ? s.bots.find((b) => b.id === from.id) : undefined));
  return (
    <div className="sender-label">
      {bot ? <BotAvatarFor bot={bot} size={16} /> : from.kind === 'routine' ? <Icon name="clock" size={12} opacity={0.56} /> : from.kind === 'voice' ? <Icon name="voice_a" size={12} opacity={0.56} /> : <BotAvatar shape="blob" color="gray" size={16} />}
      <span>{from.kind === 'routine' ? `Routine · ${from.name}` : from.kind === 'voice' ? 'Asked on a voice call' : `From ${from.name}`}</span>
    </div>
  );
}

function Steps({ rows, hideRunning }: { rows: Row[]; hideRunning: boolean }) {
  const [open, setOpen] = useState(false);
  const calls = rows.map((r) => r.body as ToolCallBody);
  const visible = hideRunning ? calls.filter((c) => c.status !== 'running') : calls;
  if (!visible.length) return null;
  const n = visible.length;
  return (
    <div className={`steps${open ? ' is-open' : ''}`}>
      <button type="button" className="steps__toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        {n} {n === 1 ? 'step' : 'steps'}
        <Icon name="chev_down" size={10} opacity={0.66} className="steps__chev" />
      </button>
      {open && (
        <ul className="steps__list">
          {visible.map((c) => (
            <li key={c.callId} className={`step is-${c.status}`}>
              <span className="step__dot" />
              <span className="step__label">{safeText(c.label)}</span>
              {safeText(c.summary) && <span className="step__summary">{safeText(c.summary)}</span>}
              {c.status === 'error' && <span className="step__summary">Failed</span>}
              {c.status === 'denied' && <span className="step__summary">Not allowed</span>}
              {c.screenshot && <img className="step__shot" src={c.screenshot} alt="" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const isModelSwitchNotice = (text: string) =>
  /^Switched to\b/i.test(text) || /This reply uses .+ instead\.?$/i.test(text) || /^This chat (?:now uses|will pick|now follows)\b/i.test(text);

function SystemRow({ row }: { row: Row }) {
  const b = row.body;
  if (b.type === 'event') return <div className="system-event">{safeText(b.text)}</div>;
  if (b.type === 'notice') {
    const text = safeText(b.text);
    if (isModelSwitchNotice(text)) return <div className="notice is-model-switch">🔄 {text} 🔄</div>;
    return <div className={`notice is-${b.tone ?? 'info'}`}>{text}</div>;
  }
  if (b.type === 'card') return <CardRow row={row} />;
  return null;
}

interface Props { bot: Bot; rows: Row[]; live: LiveState | undefined; loaded: boolean }

export function Transcript({ bot, rows, live, loaded }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const items = useMemo(() => buildItems(rows), [rows]);

  const running = !!live?.isRunning;
  const waiting = !running && (!!live?.awaiting || live?.activity?.kind === 'waiting_for_you');
  const last = rows[rows.length - 1];
  const streamingNow = last?.body.type === 'message' && last.body.role === 'assistant' && !!last.body.streaming;
  const { job, control } = useActiveJob(bot.id);
  const liveJob = job && !JOB_ENDED(job.state) ? job : null;
  const showActivity = (running && !streamingNow) || waiting || !!liveJob;

  // Keep pinned to the bottom while new content arrives, unless the user scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });
  // Jump to bottom when switching bots.
  useLayoutEffect(() => {
    stick.current = true;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [bot.id]);

  const onScroll = () => {
    const el = scrollRef.current!;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    stick.current = dist < 40;
    setShowJump(dist > 200);
  };

  const jump = () => {
    const el = scrollRef.current!;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  return (
    <div className="transcript-wrap">
    <div className="transcript" ref={scrollRef} onScroll={onScroll}>
      <div className="transcript__col">
        {loaded && rows.length === 0 && <EmptyChat bot={bot} />}
        {items.map((it, idx) => {
          // The live status row's Details shows this turn's steps, so skip the trailing steps summary while it's up.
          if (showActivity && it.kind === 'steps' && !items.slice(idx + 1).some((x) => x.kind === 'group')) return null;
          switch (it.kind) {
            case 'divider':
              return <div key={it.key} className="divider">{dividerLabel(it.ts)}</div>;
            case 'steps':
              return <Steps key={it.key} rows={it.rows} hideRunning={running} />;
            case 'row':
              return <SystemRow key={it.key} row={it.row} />;
            case 'group':
              return (
                <div key={it.key} className={`group is-${it.side}${it.side === 'left' && !it.from ? ' has-avatar' : ''}`}>
                  {it.from && <SenderLabel from={it.from} />}
                  {it.side === 'left' && !it.from && (
                    <span className="group__avatar" aria-hidden>
                      <BotAvatarFor bot={bot} size={20} animated={(it.rows[it.rows.length - 1].body as MessageBody).streaming} mood="working" />
                    </span>
                  )}
                  {it.rows.map((r, i) => (
                    <Fragment key={r.seq}><Bubble row={r} side={it.side} pos={cornerClass(i, it.rows.length)} botId={bot.id} ttsVoice={bot.ttsVoice} voiceProvider={bot.voiceProvider} xaiVoice={bot.voice} /></Fragment>
                  ))}
                </div>
              );
          }
        })}
        {showActivity && <ActivityLine bot={bot} live={live} rows={rows} job={liveJob} onControl={control} />}
      </div>
    </div>
      {showJump && (
        <button type="button" className="jump-btn" onClick={jump} aria-label="Scroll to bottom">
          <Icon name="arrow_down" size={16} />
        </button>
      )}
      <SpokenEngineBadge className="spoken-engine--overlay" />
    </div>
  );
}

function EmptyChat({ bot }: { bot: Bot }) {
  return (
    <div className="empty-chat">
      <BotAvatarFor bot={bot} size={72} animated mood="idle" />
      <div className="empty-chat__title">{bot.name}</div>
      <div className="empty-chat__sub">{bot.description || (bot.mode === 'teammate' ? 'An assistant for your team. Give it a task.' : 'Just type what you need below.')}</div>
      {bot.isPrimary ? <DailyBrief /> : null}
    </div>
  );
}

interface DailyOverview {
  summary: { enabled: boolean };
  overview: { openTasks: unknown[]; recentResults: unknown[]; routines: unknown[]; reminders: number };
}

function DailyBrief() {
  const [data,setData]=useState<DailyOverview|null>(null);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const load=useCallback(async()=>{
    const response=await fetch('/api/daily-summary');
    if(response.ok)setData(await response.json() as DailyOverview);
  },[]);
  useEffect(()=>{void load();},[load]);
  if(!data)return null;
  const {overview}=data;
  const run=async()=>{
    setBusy(true);setMessage('');
    try {const response=await fetch('/api/daily-summary/run',{method:'POST'});if(!response.ok)throw new Error();setMessage('Your brief is being prepared in this conversation.');}
    catch {setMessage('Couldn’t prepare the brief right now.');}
    finally {setBusy(false);}
  };
  const toggle=async(enabled:boolean)=>{
    const response=await fetch('/api/daily-summary',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})});
    if(response.ok)setData((current)=>current ? {...current,summary:{enabled}} : current);
  };
  return <section className="daily-brief" aria-label="Daily brief">
    <div><strong>Daily brief</strong><span>{overview.openTasks.length} open task{overview.openTasks.length===1?'':'s'} · {overview.reminders} reminder{overview.reminders===1?'':'s'} · {overview.recentResults.length} recent result{overview.recentResults.length===1?'':'s'}</span></div>
    <button type="button" className="btn btn--primary" disabled={busy} onClick={()=>void run()}>{busy?'Preparing…':'Prepare my brief'}</button>
    <label><input type="checkbox" checked={data.summary.enabled} onChange={(event)=>void toggle(event.target.checked)}/> Every morning at 8 AM</label>
    {message ? <small role="status">{message}</small> : null}
  </section>;
}
