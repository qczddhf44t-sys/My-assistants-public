import { SharedMemoryPanel } from './config/SharedMemoryPanel';
import type { LibraryFile, RoutineWithEmailDelivery } from '@shared/types';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from '../store';
import { useConfigUI } from '../configStore';
import { BotAvatarFor } from '../avatar/BotAvatar';
import '../styles/workspace.css';

export async function assistantRequest(path:string,method='GET',body?:unknown,timeoutMs?:number) {
  let r: Response;
  try {
    r=await fetch('/api'+path,{method,headers:body === undefined ? undefined : {'Content-Type':'application/json'},body:body === undefined ? undefined:JSON.stringify(body),signal:timeoutMs?AbortSignal.timeout(timeoutMs):undefined});
  } catch (error) {
    const name = error && typeof error === 'object' ? String((error as {name?:string}).name || '') : '';
    if (name === 'AbortError' || name === 'TimeoutError') throw new Error('The connection test timed out. This provider may be slow or queued. Try again, or pick a smaller model.', { cause: error });
    throw error;
  }
  const data=await r.json(); if(!r.ok)throw new Error(data.error ?? 'Request failed');return data;
}
const labels:Record<string,string>={queued:'Queued',running:'Running',waiting_approval:'Waiting for approval',waiting_input:'Waiting for input',paused:'Paused',completed:'Completed',failed:'Failed',cancelled:'Cancelled'};
const ended=(s:string)=>['completed','failed','cancelled'].includes(s);
const formatDate=(n:number)=>new Intl.DateTimeFormat('en-US',{dateStyle:'medium',timeStyle:'short',timeZone:'Europe/Paris'}).format(n);
export function ProviderSettings({ hideModelsLink = false }: { hideModelsLink?: boolean } = {}) {
  const [status,setStatus]=useState<any>(null); const [error,setError]=useState('');
  const load=useCallback(()=>assistantRequest('/status').then(setStatus).catch(e=>setError(e.message)),[]);
  useEffect(()=>{void load();},[load]);
  const connected=status?.ai?.account?.type === 'chatgpt';
  return <section className="assistant-card provider-settings">
    <h2>ChatGPT connection</h2>
    <p>{connected ? 'ChatGPT is connected. Your assistant is ready to work.' : status?.modelProvider === 'grok' ? 'Grok is set up separately.' : 'Connect your ChatGPT account once to start running tasks.'}</p>
    {status?.ai?.error && <p className="workspace-error">{status.ai.error}</p>}
    {status?.modelProvider !== 'grok' && !connected && <><p className="muted">Add or sign in to ChatGPT, Gemini, Claude, or another provider from AI accounts. Sign-in opens in your browser; the remote computer is not involved.</p><button className="btn btn--primary" onClick={()=>useConfigUI.getState().openAppSettings('models')}>Open AI accounts</button></>}
    {connected && <><label className="workspace-field">Default GPT model<select aria-label="Default GPT model" value={status.model ?? ''} onChange={async e=>{try{await assistantRequest('/codex/model','PUT',{model:e.target.value});void load();}catch(e){setError((e as Error).message);}}}><option value="">Account default{(()=>{const d=(status.ai.models ?? []).find((m:any)=>m.isDefault);return d?` (${d.displayName ?? d.id})`:'';})()}</option>{(status.ai.models ?? []).map((m:any)=><option key={m.id} value={m.id}>{m.displayName ?? m.id}{m.description ? ` — ${m.description}` : ''}</option>)}</select></label><p className="muted">Every GPT model your ChatGPT sign-in offers is listed — free with your plan’s included limits, no API key. Pick a different one for a single chat from the model under the chat name.</p><button className="btn btn--secondary" onClick={async()=>{await assistantRequest('/codex/logout','POST');void load();}}>Disconnect ChatGPT</button></>}
    {!hideModelsLink && <p className="muted">To use Gemini, Claude or your own API key as well, open <button type="button" className="link-btn" onClick={()=>useConfigUI.getState().openAppSettings('models')}>Settings → AI models</button>.</p>}
    <details className="advanced-settings"><summary>Advanced details</summary><div className="usage-grid">{status?.usage?.length ? status.usage.map((u:any)=><div key={u.provider}><strong>{u.inputTokens == null ? 'Unavailable' : Number(u.inputTokens).toLocaleString()}</strong><span>Input tokens · {u.provider}</span><strong>{u.outputTokens == null ? 'Unavailable' : Number(u.outputTokens).toLocaleString()}</strong><span>Output tokens · {u.calls} replies</span></div>):<p>No usage recorded.</p>}</div>
    {status?.ai?.limits?.rateLimits?.primary ? <p>{status.ai.limits.rateLimits.primary.usedPercent}% of the current window used.</p>:<p className="muted">The provider doesn’t report the remaining quota.</p>}
    <p className="muted">{status?.paidEnabled ? 'Paid providers are on.' : 'Paid providers are off.'} Only one automatic task runs at a time.</p></details>
    <button className="link-btn" onClick={()=>void load()}>Refresh</button>
    {error && <p role="alert" className="workspace-error">{error}</p>}
  </section>;
}
export function AssistantWorkspace() {
  const bots=useStore(s=>s.bots);const [tab,setTab]=useState('Jobs');const [jobs,setJobs]=useState<any[]>([]);const [selected,setSelected]=useState<any>(null);const [error,setError]=useState('');const [instruction,setInstruction]=useState('');const [botId,setBotId]=useState('');const [rows,setRows]=useState<any[]>([]);const [text,setText]=useState('');const [reminders,setReminders]=useState<any[]>([]);const [schedule,setSchedule]=useState('0 9 * * 1-5');const [name,setName]=useState('');const [daily,setDaily]=useState(false);const [shared,setShared]=useState('');
  const [routineLists, setRoutineLists] = useState<Record<string, { requestId: number; routines: RoutineWithEmailDelivery[] }>>({});
  const routineRequestId = useRef(0);
  const currentBot=botId || bots[0]?.id;
  const routines = currentBot ? routineLists[currentBot]?.routines ?? [] : [];
  const load=useCallback(async()=>{
    if(tab==='Jobs')setJobs((await assistantRequest('/jobs')).jobs);
    if(tab==='Notifications')setRows((await assistantRequest('/notifications')).notifications);
    if(tab==='Memory' && currentBot){const a=await assistantRequest(`/bots/${currentBot}/memories`);setRows(a.memories);}
    if(tab==='Files' && currentBot)setRows((await assistantRequest(`/bots/${currentBot}/artifacts`)).files);
    if (tab === 'Schedules' && currentBot) {
      const requestId = ++routineRequestId.current;
      const [list, dailyBrief, upcoming] = await Promise.all([
        assistantRequest(`/bots/${currentBot}/routines`),
        assistantRequest('/daily-summary'),
        assistantRequest('/reminders'),
      ]);
      setRoutineLists(previous => (previous[currentBot]?.requestId ?? 0) > requestId
        ? previous
        : { ...previous, [currentBot]: { requestId, routines: list.routines } });
      setDaily(dailyBrief.summary.enabled);
      setReminders(upcoming.reminders);
    }
  },[tab,currentBot]);
  useEffect(()=>{setRows([]);setSelected(null);void load().catch(e=>setError(e.message));const t=setInterval(()=>void load().catch(()=>{}),3000);return()=>clearInterval(t);},[load]);
  const act=async(fn:()=>Promise<unknown>)=>{setError('');try{await fn();await load();}catch(e){setError((e as Error).message);}};
  const details=async(id:string)=>setSelected(await assistantRequest(`/jobs/${id}`));
  const tabLabels:Record<string,string>={Jobs:'Tasks',Files:'Results',Memory:'Memory',Schedules:'Routines',Notifications:'Alerts',Settings:'Settings'};
  return <main className="chat assistant-workspace"><header className="workspace-header"><div><span className="workspace-eyebrow">MY ASSISTANT</span><h1>My tasks</h1><p>See what’s in progress and find your results.</p></div><button className="btn btn--secondary" onClick={()=>useConfigUI.getState().setView('chat')}>Back to chat</button></header>
    <nav className="workspace-tabs" aria-label="My tasks">{['Jobs','Files','Memory','Schedules','Notifications','Settings'].map(t=><button key={t} aria-current={tab===t?'page':undefined} className={tab===t?'active':''} onClick={()=>{setTab(t);setError('');}}>{tabLabels[t]}</button>)}</nav>
    <div className="workspace-content">{error && <p className="workspace-error" role="alert">{error}</p>}
    {['Files','Memory','Schedules'].includes(tab) && <label className="workspace-field">Bot<select value={currentBot ?? ''} onChange={e=>setBotId(e.target.value)}>{bots.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select></label>}
    {tab==='Settings' && <><ProviderSettings/><section className="assistant-card"><h2>Permissions & connected apps</h2><p>Browser actions and terminal commands ask first by default. Review saved permissions in settings.</p><button className="btn btn--secondary" onClick={()=>useConfigUI.getState().openAppSettings('permissions')}>Review permissions</button> <button className="btn btn--secondary" onClick={()=>useStore.getState().setModal('apps')}>Connected apps</button></section></>}
    {tab==='Jobs' && <>{jobs.length===0 ? <div className="workspace-empty"><h2>Ready for your first task</h2><p>Send a request in chat. Its progress, controls and results will appear here.</p><button className="btn btn--primary" onClick={()=>useConfigUI.getState().setView('chat')}>Open chat</button></div>:jobs.map(j=>{const b=bots.find(b=>b.id===j.bot_id);return <article className="assistant-card job-card" key={j.id}><div className="job-heading">{b && <BotAvatarFor bot={b} size={30}/>}<div><h2>{j.title}</h2><span className="muted">{b?.name} · {formatDate(j.updated_at)}</span></div><span className={'state-chip is-'+j.state}>{labels[j.state]}</span></div>{j.error && <p>{j.error}</p>}{j.result && <p className="job-result">{j.result}</p>}<div className="job-controls">{!ended(j.state) && <><button onClick={()=>void act(()=>assistantRequest(`/jobs/${j.id}/control`,'POST',{action:['paused','waiting_input'].includes(j.state)?'resume':'pause'}))}>{['paused','waiting_input'].includes(j.state)?'Resume':'Pause'}</button><button onClick={()=>void act(()=>assistantRequest(`/jobs/${j.id}/control`,'POST',{action:'cancel'}))}>Cancel</button></>}{j.state==='failed'&&<button onClick={()=>void act(()=>assistantRequest(`/jobs/${j.id}/control`,'POST',{action:'resume'}))}>Retry from saved progress</button>}<button onClick={()=>void act(()=>details(j.id))}>Recent actions & instructions</button><button onClick={()=>{useStore.getState().selectBot(j.bot_id);useConfigUI.getState().setView('chat');}}>Open conversation</button></div></article>;})}
      {selected && <section className="assistant-card job-inspector"><button className="link-btn" onClick={()=>setSelected(null)}>Close details</button><h2>{selected.job.title}</h2><p>New instructions are delivered at the next safe point. Completed external actions cannot automatically be undone.</p>{!ended(selected.job.state) && <form className="workspace-form" onSubmit={e=>{e.preventDefault();void act(async()=>{await assistantRequest(`/jobs/${selected.job.id}/instructions`,'POST',{text:instruction});setInstruction('');await details(selected.job.id);});}}><textarea aria-label="Additional job instruction" placeholder="Add or change instructions…" value={instruction} onChange={e=>setInstruction(e.target.value)}/><button className="btn btn--primary" disabled={!instruction.trim()}>Save instruction</button></form>}{selected.instructions.map((i:any)=><p key={i.id}>↳ {i.text}</p>)}<h3>Recent actions</h3>{selected.actions.length?selected.actions.map((a:any)=><div className="action-line" key={a.id}><strong>{a.tool}</strong><span>{a.status}</span><small>{formatDate(a.started_at)}</small><pre>{a.arguments}</pre></div>):<p>No actions recorded.</p>}</section>}</>}
    {tab==='Files' && <section className="assistant-card"><h2>Results library</h2>{shared?<p className="muted" role="status">{shared}</p>:null}{rows.length?rows.map(f=><div className="file-link" key={f.name}><a href={`/api/bots/${currentBot}/artifacts/${encodeURIComponent(f.name)}`} download><span>↧ {f.name}</span><span className="muted">{f.size.toLocaleString()} bytes · {formatDate(f.modifiedAt)}</span></a><button className="btn btn--secondary" onClick={()=>void act(async()=>{const result=await assistantRequest(`/bots/${currentBot}/artifacts/${encodeURIComponent(f.name)}/share`,'POST');await navigator.clipboard.writeText(result.url);setShared('Private link copied. It expires in 7 days.');})}>Share</button></div>):<p>Reports and files saved by this bot will appear here.</p>}</section>}
    {tab==='Memory' && <><section className="assistant-card"><h2>What I know about you</h2><p>Private facts and preferences for this bot. Never save a password or access key.</p><form className="workspace-form" onSubmit={e=>{e.preventDefault();void act(async()=>{await assistantRequest(`/bots/${currentBot}/memories`,'POST',{text});setText('');});}}><textarea aria-label="New private memory" placeholder="A preference to remember…" value={text} onChange={e=>setText(e.target.value)}/><button className="btn btn--primary" disabled={!text.trim()}>Add</button></form>{rows.map(m=><MemoryEditor key={m.id} memory={m} save={t=>act(()=>assistantRequest(`/memories/${m.id}`,'PATCH',{text:t}))} remove={()=>act(()=>assistantRequest(`/memories/${m.id}`,'DELETE'))}/>)}</section><SharedMemoryPanel /></>}
    {tab==='Schedules' && <><section className="assistant-card"><h2>Upcoming reminders</h2><p className="muted">Say “remind me in 10 minutes” or “tomorrow at 9 AM” in the chat.</p>{reminders.length?reminders.map(r=><div className="schedule-row" key={r.id}><h3>{r.message}</h3><p>{formatDate(r.run_at)} · {bots.find(b=>b.id===r.bot_id)?.name}</p><button onClick={()=>void act(()=>assistantRequest(`/reminders/${r.id}`,'DELETE'))}>Cancel</button></div>):<p>No upcoming reminders.</p>}</section><section className="assistant-card"><h2>Routines · Paris time</h2><p>A routine runs a task automatically at the time you pick. You can also just ask for one in the chat.</p><form className="workspace-form" onSubmit={e=>{e.preventDefault();void act(async()=>{await assistantRequest(`/bots/${currentBot}/routines`,'POST',{name,prompt:text,schedule});setName('');setText('');});}}><input aria-label="Routine name" placeholder="Routine name" value={name} onChange={e=>setName(e.target.value)}/><textarea aria-label="Routine instructions" placeholder="What should the assistant do?" value={text} onChange={e=>setText(e.target.value)}/><details className="advanced-settings"><summary>Advanced schedule</summary><label className="workspace-field">Schedule expression<input aria-label="Schedule expression" value={schedule} onChange={e=>setSchedule(e.target.value)} placeholder="0 9 * * 1-5"/><small>Example: 0 9 * * 1-5 = Monday to Friday at 9 AM.</small></label></details><button className="btn btn--primary" disabled={!name.trim()||!text.trim()}>Create routine</button></form>{routines.map(r=><ScheduleEditor key={r.id} routine={r} act={act} refresh={load}/>)}</section><section className="assistant-card"><h2>Daily brief</h2><label><input type="checkbox" checked={daily} onChange={e=>void act(()=>assistantRequest('/daily-summary','PUT',{enabled:e.target.checked}))}/> Automatically prepare a brief every morning at 8 AM</label><p className="muted">You can also run it in one click from the home screen.</p></section></>}
    {tab==='Notifications' && <section className="assistant-card"><h2>Notifications</h2><button className="link-btn" onClick={()=>void act(()=>assistantRequest('/notifications/read','POST'))}>Mark all as read</button><p className="muted">Only completion, failure, approval and necessary input are recorded.</p>{rows.length?rows.map(n=><div className="notification" key={n.id}><span className={n.read?'muted':''}>{n.text}</span><small>{formatDate(n.created_at)}</small><button onClick={()=>{setTab('Jobs');void act(()=>details(n.job_id));}}>Open job</button></div>):<p>No notifications yet.</p>}</section>}
    </div></main>;
}
function MemoryEditor({memory,save,remove}:{memory:any;save:(text:string)=>Promise<void>;remove:()=>Promise<void>}) {const [draft,setDraft]=useState(memory.text);return <div className="memory-editor"><textarea aria-label="Saved memory" value={draft} onChange={e=>setDraft(e.target.value)}/><button disabled={!draft.trim()||draft===memory.text} onClick={()=>void save(draft)}>Save changes</button><button onClick={()=>void remove()}>Delete memory</button></div>;}
function ScheduleEditor({ routine, act, refresh }: {
  routine: RoutineWithEmailDelivery;
  act: (fn: () => Promise<unknown>) => Promise<void>;
  refresh: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [prompt, setPrompt] = useState(routine.prompt);
  const [schedule, setSchedule] = useState(routine.schedule);
  const path = `/routines/${routine.id}`;

  return <div className="schedule-row">
    <h3>{routine.name}</h3>
    <p>{routine.description} · {routine.enabled ? 'Enabled' : 'Disabled'}</p>
    <p>{routine.prompt}</p>
    {editing && <form className="workspace-form" onSubmit={event => {
      event.preventDefault();
      void act(async () => {
        await assistantRequest(path, 'PATCH', { prompt, schedule });
        setEditing(false);
      });
    }}>
      <textarea aria-label="Edit routine instructions" value={prompt} onChange={event => setPrompt(event.target.value)} />
      <input aria-label="Edit routine timing" value={schedule} onChange={event => setSchedule(event.target.value)} />
      <button>Save changes</button>
    </form>}
    <div className="job-controls">
      <button onClick={() => void act(() => assistantRequest(path, 'PATCH', { enabled: !routine.enabled }))}>
        {routine.enabled ? 'Disable' : 'Enable'}
      </button>
      <button onClick={() => {
        if (!editing) {
          setPrompt(routine.prompt);
          setSchedule(routine.schedule);
        }
        setEditing(!editing);
      }}>{editing ? 'Cancel edit' : 'Edit'}</button>
      <button onClick={() => void act(() => assistantRequest(`${path}/run`, 'POST'))}>Run now</button>
    </div>
    {!editing && (!routine.schedule.startsWith('event:') || routine.emailDelivery) &&
      <RoutineEmailDelivery routine={routine} refresh={refresh} />}
  </div>;
}

function RoutineEmailDelivery({ routine, refresh }: {
  routine: RoutineWithEmailDelivery;
  refresh: () => Promise<void>;
}) {
  const [files, setFiles] = useState<string[] | null>(null);
  const [attachment, setAttachment] = useState('');
  const [pending, setPending] = useState<'loading' | 'saving' | null>(null);
  const [error, setError] = useState('');
  const delivery = routine.emailDelivery;
  const needsApproval = delivery?.status === 'needs_approval';

  async function pickPdf() {
    setPending('loading');
    setError('');
    try {
      const { files }: { files: LibraryFile[] } = await assistantRequest(`/bots/${routine.botId}/artifacts`);
      const pdfs = files.filter(file => file.name.toLowerCase().endsWith('.pdf')).map(file => file.name);
      const previous = delivery?.attachment ?? '';
      setAttachment(pdfs.includes(previous) ? previous : '');
      setFiles(pdfs);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setPending(null);
    }
  }

  async function saveDelivery(attachment: string | null) {
    setPending('saving');
    setError('');
    try {
      const { prompt, schedule, timezone } = routine;
      await assistantRequest(`/routines/${routine.id}/email-delivery`, 'PUT', {
        attachment, reviewed: { prompt, schedule, timezone },
      });
      setFiles(null);
      await refresh();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setPending(null);
    }
  }

  return <div className="routine-email-delivery">
    <h4>Scheduled email delivery</h4>
    <p role="status" className="routine-email-status">
      {needsApproval ? 'Needs approval' : delivery ? 'Approved' : 'Off'}
      {delivery && <> · <span>{delivery.attachment}</span></>}
    </p>
    {needsApproval && <p className="muted">Review the current routine before approving delivery again.</p>}
    {delivery?.status === 'approved' && !routine.enabled && <p className="muted">Delivery resumes when the routine is enabled.</p>}
    {error && <p className="workspace-error" role="alert">{error}</p>}
    {files === null ? <div className="job-controls">
      {!routine.schedule.startsWith('event:') && <button disabled={pending !== null} onClick={() => void pickPdf()}>
        {pending === 'loading' ? 'Loading PDFs…' : needsApproval ? 'Review approval' : delivery ? 'Change PDF' : 'Set up email delivery'}
      </button>}
      {delivery && <button disabled={pending !== null} onClick={() => void saveDelivery(null)}>Turn off email delivery</button>}
    </div> : <form className="workspace-form" onSubmit={event => {
      event.preventDefault();
      if (attachment && !pending) void saveDelivery(attachment);
    }}>
      {files.length ? <>
        <label className="workspace-field">
          PDF from the assistant’s Library
          <select value={attachment} onChange={event => setAttachment(event.target.value)} disabled={pending !== null}>
            <option value="">Choose a PDF</option>
            {files.map(file => <option key={file} value={file}>{file}</option>)}
          </select>
        </label>
        <p><strong>Schedule:</strong> {routine.description} ({routine.timezone})</p>
        <p className="muted">Scheduled runs can send eligible new drafts with this PDF attached without asking for each email.</p>
      </> : <p>Save a PDF to this assistant’s Library to set up email delivery.</p>}
      <div className="job-controls">
        {files.length > 0 && <button type="submit" disabled={!attachment || pending !== null}>Approve delivery</button>}
        <button type="button" disabled={pending !== null} onClick={() => { setFiles(null); setError(''); }}>Cancel</button>
      </div>
    </form>}
  </div>;
}
