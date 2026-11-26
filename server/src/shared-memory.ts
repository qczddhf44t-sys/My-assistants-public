import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { containsSecret } from './privacy.js';
import { bm25Search } from './agent/bm25.js';
import { isMemoryEnabled } from './privacy-settings.js';
import { ACCOUNT_PROVIDERS } from './providers/accounts.js';

db.exec(`CREATE TABLE IF NOT EXISTS memory_projects (
 id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,name TEXT NOT NULL,
 providers_json TEXT NOT NULL DEFAULT '[]',created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_project_bots (
 bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,project_id TEXT NOT NULL REFERENCES memory_projects(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS shared_memory_notes (
 id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 project_id TEXT REFERENCES memory_projects(id) ON DELETE CASCADE,text TEXT NOT NULL,
 source TEXT NOT NULL DEFAULT 'user',created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_notes_owner ON shared_memory_notes(user_id,project_id);
`);
export function migrateSharedNotes(userId:string) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='shared_memories'").get())return;
  db.transaction(()=>{
    for(const note of db.prepare('SELECT * FROM shared_memories WHERE user_id=?').all(userId) as any[]) {
      let project=db.prepare('SELECT id FROM memory_projects WHERE user_id=? AND name=?').get(userId,note.project) as any;
      if(!project){project={id:newId('project')};db.prepare('INSERT INTO memory_projects VALUES (?,?,?,?,?)').run(project.id,userId,note.project,'[]',now());}
      db.prepare('INSERT OR IGNORE INTO shared_memory_notes VALUES (?,?,?,?,?,?,?)').run(note.id,userId,project.id,note.text,'user',note.created_at,note.created_at);
      db.prepare('DELETE FROM shared_memories WHERE id=? AND user_id=?').run(note.id,userId);
    }
  })();
}
export function memoryProjects(userId:string) {
  migrateSharedNotes(userId);
  return (db.prepare('SELECT * FROM memory_projects WHERE user_id=? ORDER BY name').all(userId) as any[]).map(p=>({...p,providers:JSON.parse(p.providers_json)}));
}
export function memoryNotes(userId:string) {migrateSharedNotes(userId);return db.prepare('SELECT * FROM shared_memory_notes WHERE user_id=? ORDER BY updated_at DESC').all(userId);}
export function ownedProject(userId:string,id:string) {
  const p=db.prepare('SELECT * FROM memory_projects WHERE id=? AND user_id=?').get(id,userId) as any;
  if(!p)throw new Error('Project not found.');return p;
}
export function saveProject(userId:string,body:any,id?:string) {
  const previous=id?ownedProject(userId,id):null;
  const name=String(body.name ?? previous?.name ?? '').trim().slice(0,100);
  const providers=body.providers ?? (previous?JSON.parse(previous.providers_json):[]);
  if(!name || !Array.isArray(providers) || !providers.every((p:any)=>ACCOUNT_PROVIDERS.some(a=>a.id===p)))throw new Error('Choose a project name and valid providers.');
  const projectId=id || newId('project');
  if(id)db.prepare('UPDATE memory_projects SET name=?,providers_json=? WHERE id=?').run(name,JSON.stringify(providers),id);
  else db.prepare('INSERT INTO memory_projects VALUES (?,?,?,?,?)').run(projectId,userId,name,JSON.stringify(providers),now());
  return projectId;
}
export function assignProject(userId:string,botId:string,projectId:string) {
  if(!db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(botId,userId))throw new Error('Bot not found.');
  if(projectId) {ownedProject(userId,projectId);db.prepare('INSERT OR REPLACE INTO memory_project_bots VALUES (?,?)').run(botId,projectId);}
  else db.prepare('DELETE FROM memory_project_bots WHERE bot_id=?').run(botId);
}
export function saveMemoryNote(userId:string,body:any,id?:string) {
  const existing=id?db.prepare('SELECT * FROM shared_memory_notes WHERE id=? AND user_id=?').get(id,userId) as any:null;
  if(id && !existing)throw new Error('Memory not found.');
  const text=String(body.text ?? existing?.text ?? '').trim();
  const projectId=body.projectId === undefined ? existing?.project_id || null : body.projectId || null;
  if(!text || text.length>3000 || containsSecret(text))throw new Error('Save a fact of up to 3,000 characters without passwords or API keys.');
  if(projectId)ownedProject(userId,projectId);
  const noteId=id || newId('note');
  if(id)db.prepare('UPDATE shared_memory_notes SET text=?,project_id=?,updated_at=? WHERE id=?').run(text,projectId,now(),id);
  else db.prepare('INSERT INTO shared_memory_notes VALUES (?,?,?,?,?,?,?)').run(noteId,userId,projectId,text,'user',now(),now());
  return noteId;
}
export function assertProjectProvider(userId:string,botId:string,provider:string) {
  const project=db.prepare('SELECT p.* FROM memory_projects p JOIN memory_project_bots b ON b.project_id=p.id WHERE p.user_id=? AND b.bot_id=?').get(userId,botId) as any;
  if(project){const allowed=JSON.parse(project.providers_json);if(allowed.length && !allowed.includes(provider))throw new Error(`This project does not allow ${provider}. Choose an allowed account or update its memory sharing settings.`);}
}
export function sharedMemoryContext(userId:string,botId:string,budget=3000):string {
  if(!isMemoryEnabled(botId))return '';
  const project=(db.prepare('SELECT p.* FROM memory_projects p JOIN memory_project_bots b ON b.project_id=p.id WHERE p.user_id=? AND b.bot_id=?').get(userId,botId) as any);
  const notes=db.prepare('SELECT * FROM shared_memory_notes WHERE user_id=? AND (project_id IS NULL OR project_id=?) ORDER BY updated_at DESC LIMIT 500').all(userId,project?.id || '') as any[];
  // Legacy project notes are only used when an explicitly assigned project has that name.
  if(project && db.prepare("SELECT 1 FROM sqlite_master WHERE name='shared_memories'").get()) {
    notes.push(...(db.prepare('SELECT id,text,created_at AS updated_at FROM shared_memories WHERE user_id=? AND project=? ORDER BY created_at DESC LIMIT 100').all(userId,project.name) as any[]));
  }
  const recent=(db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='message' ORDER BY seq DESC LIMIT 8").all(botId) as any[]).map(r=>{try{return JSON.parse(r.body).text || '';}catch{return '';}}).join(' ');
  const hits=bm25Search(recent,notes);const order=new Map(hits.map((h,i)=>[h.id,i]));
  notes.sort((a,b)=>(order.get(a.id) ?? 10000)-(order.get(b.id) ?? 10000));
  const out:string[]=[];let used=0;
  for(const note of notes){const line=`- [${note.project_id || !note.source ? `Project: ${project?.name}`:'Personal'}; user-saved] ${note.text}`;if(used+line.length>budget)continue;out.push(line);used+=line.length;}
  return out.join('\n');
}
export function exportMemoryMarkdown(userId:string) {
  migrateSharedNotes(userId);
  const lines=['# Assistant memory','', 'User-managed memory exported from the app. SQLite remains authoritative.','', '## Personal memory',''];
  const notes=memoryNotes(userId) as any[];
  for(const n of notes.filter(n=>!n.project_id))lines.push(`- ${n.text.replace(/\n/g,'\n  ')}`,'');
  for(const p of memoryProjects(userId)){lines.push(`## Project: ${p.name}`,'',`Allowed providers: ${p.providers.length?p.providers.join(', '):'all'}`,'');for(const n of notes.filter(n=>n.project_id===p.id))lines.push(`- ${n.text.replace(/\n/g,'\n  ')}`,'');}
  const botNotes=db.prepare('SELECT m.text,m.source,b.name FROM memories m JOIN bots b ON b.id=m.bot_id WHERE b.user_id=? ORDER BY b.name,m.created_at').all(userId) as any[];
  if(botNotes.length){lines.push('## Bot memories','');for(const n of botNotes)lines.push(`- **${n.name}** (${n.source || 'saved'}): ${n.text.replace(/\n/g,'\n  ')}`,'');}
  return lines.join('\n');
}
