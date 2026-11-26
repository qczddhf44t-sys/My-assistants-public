import { useCallback,useEffect,useState } from 'react';
import { assistantRequest as request } from '../AssistantWorkspace';
import { DownloadButton } from '../DownloadButton';
import { ConfirmButton, Segmented } from './ui';
import { configApi } from '../../lib/configApi';
import { MEMORY_BACKEND_LABEL, MEMORY_BACKEND_OPTIONS, normalizeMemoryBackend } from '../../lib/memoryBackends';
import { useStore } from '../../store';
const providers=['chatgpt','gemini','claude','mistral','kimi','deepseek','groq','openrouter','custom'];
export function SharedMemoryPanel(){
  const [data,setData]=useState<any>({projects:[],notes:[],bots:[],honcho:null}),[note,setNote]=useState(''),[busy,setBusy]=useState(false);
  const [project,setProject]=useState(''),[name,setName]=useState(''),[text,setText]=useState('');
  const load=useCallback(async()=>setData(await request('/shared-memory')),[]);
  useEffect(()=>{void load().catch(e=>setNote(e.message));},[load]);
  const act=async(fn:()=>Promise<unknown>)=>{setBusy(true);setNote('');try{await fn();await load();}catch(e){setNote((e as Error).message);}finally{setBusy(false);}};
  return <section className="accounts-intro accounts-panel"><div><h2>Shared memory &amp; Honcho</h2><p>Memory belongs to this app. Switch each Agent and Conversation between Obsidian &amp; Local and Honcho. Personal notes are available to your bots; project notes are limited to bots assigned to that project.</p></div>
    {data.honcho && <p className="muted">Honcho v3: {data.honcho.reachable ? `Connected (${data.honcho.url})` : data.honcho.configured ? `Configured (${data.honcho.url}) · unreachable` : 'Not configured (using local storage)'}</p>}
    {note && <p role="status">{note}</p>}
    <div style={{display:'grid',gap:8,marginBottom:12}}>
      {data.bots.map((b:any)=>{
        const agentBackend = normalizeMemoryBackend(b.memoryBackend);
        const convoBackend = normalizeMemoryBackend(b.conversationMemoryBackend ?? agentBackend);
        return (
          <div key={b.id} className="account-row" style={{display:'flex',flexWrap:'wrap',alignItems:'center',justifyContent:'space-between',gap:8}}>
            <div>
              <strong>{b.name}</strong>
              <small style={{display:'block'}}>Agent: {MEMORY_BACKEND_LABEL[agentBackend]} · Convo #{b.generation ?? 1}: {MEMORY_BACKEND_LABEL[convoBackend]}</small>
            </div>
            <div style={{display:'flex',flexWrap:'wrap',gap:8,alignItems:'center'}}>
              <Segmented label={`Agent memory for ${b.name}`} value={agentBackend} options={MEMORY_BACKEND_OPTIONS} onChange={(val)=>void act(async()=>{const res=await configApi.setMemoryBackend(b.id,val,'agent',b.generation);if(res.bot)useStore.setState(s=>({bots:s.bots.map(x=>x.id===res.bot.id?res.bot:x)}));})} />
              <Segmented label={`Convo memory for ${b.name}`} value={convoBackend} options={MEMORY_BACKEND_OPTIONS} onChange={(val)=>void act(async()=>{const res=await configApi.setMemoryBackend(b.id,val,'convo',b.generation);if(res.bot)useStore.setState(s=>({bots:s.bots.map(x=>x.id===res.bot.id?res.bot:x)}));})} />
            </div>
          </div>
        );
      })}
    </div>
    <form className="account-actions" onSubmit={e=>{e.preventDefault();void act(async()=>{await request('/shared-memory/projects','POST',{name});setName('');});}}><input aria-label="New project name" required placeholder="New project name" value={name} onChange={e=>setName(e.target.value)}/><button disabled={busy}>Create project</button></form>
    <label>Memory scope<select value={project} onChange={e=>setProject(e.target.value)}><option value="">Personal · shared across your bots</option>{data.projects.map((p:any)=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    <form className="account-form" onSubmit={e=>{e.preventDefault();void act(async()=>{await request('/shared-memory/notes','POST',{text,projectId:project});setText('');});}}><label>Fact or decision<textarea required maxLength={3000} rows={3} value={text} onChange={e=>setText(e.target.value)} placeholder="Save a preference, decision, or useful fact…"/></label><button className="cfg-btn cfg-btn--primary" disabled={busy}>Save memory</button></form>
    {data.notes.filter((n:any)=>(n.project_id || '')===project).map((n:any)=><MemoryNote key={n.id} note={n} busy={busy} save={text=>act(()=>request(`/shared-memory/notes/${n.id}`,'PATCH',{text}))} remove={()=>act(()=>request(`/shared-memory/notes/${n.id}`,'DELETE'))}/>)}
    {!data.notes.some((n:any)=>(n.project_id || '')===project) && <p>No saved notes in this scope.</p>}
    {project && data.projects.filter((p:any)=>p.id===project).map((p:any)=><div key={p.id}><h3>Providers allowed for {p.name}</h3><p>All providers are allowed when none are selected. Restrictions apply to the whole chat while it belongs to this project.</p><div className="account-actions">{providers.map(id=><label key={id} style={{display:'flex',alignItems:'center'}}><input style={{width:'auto'}} type="checkbox" checked={p.providers.includes(id)} disabled={busy} onChange={e=>void act(()=>request(`/shared-memory/projects/${p.id}`,'PATCH',{providers:e.target.checked?[...p.providers,id]:p.providers.filter((x:string)=>x!==id)}))}/>{id}</label>)}</div><ConfirmButton disabled={busy} confirmLabel="Delete project and its notes" onConfirm={()=>act(async()=>{await request(`/shared-memory/projects/${p.id}`,'DELETE');setProject('');})}>Delete project</ConfirmButton></div>)}
    <details><summary>Assign bots to projects</summary>{data.bots.map((b:any)=><label key={b.id} style={{marginTop:12}}>{b.name}<select disabled={busy} value={b.projectId || ''} onChange={e=>void act(()=>request(`/shared-memory/bots/${b.id}/project`,'PUT',{projectId:e.target.value}))}><option value="">Personal memory only</option>{data.projects.map((p:any)=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>)}</details>
    <DownloadButton href="/api/shared-memory/export" filename="assistant-memory.md">Export notes for Obsidian</DownloadButton><small>Export is a readable Markdown snapshot. Editing it in Obsidian does not change app memory. Bot-specific memories remain available in each bot’s settings. Nightly backups include the SQLite memory store while the server is running.</small>
  </section>;
}
function MemoryNote({note,busy,save,remove}:{note:any;busy:boolean;save:(text:string)=>Promise<void>;remove:()=>Promise<void>}){
 const [draft,setDraft]=useState(note.text);
 return <div className="account-row"><textarea aria-label="Saved memory" rows={3} value={draft} onChange={e=>setDraft(e.target.value)}/><small>User-saved · updated {new Date(note.updated_at).toLocaleString()}</small><div className="account-actions"><button disabled={busy || !draft.trim() || draft===note.text} onClick={()=>void save(draft)}>Save edit</button><ConfirmButton disabled={busy} confirmLabel="Delete memory" onConfirm={remove}>Delete</ConfirmButton></div></div>;
}
