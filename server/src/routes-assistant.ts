import { containsSecret } from './privacy.js';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { Cron } from 'croner';
import { db, now } from './db.js';
import { env } from './env.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { activeJob, addInstruction, jobById } from './jobs.js';
import { desktopRequest } from './providers/computer.js';
import { clipboardScreen, validClipboardSession } from './takeover.js';
import { controlJob } from './agent/loop.js';
import { codex } from './providers/codex.js';
import { cachedChatgptModels, loadChatgptModels, setChatgptModelCache } from './providers/codex-models.js';
import { listArtifacts, readArtifact, saveArtifact } from './artifacts.js';
import { syncArtifactToDesktopBestEffort } from './desktop-files.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { getBotRow, toRoutine } from './store.js';
import { scheduleRoutine } from './routines.js';
import { fireCheckin, getCheckins, setCheckins } from './proactive.js';
import { pushConfig, removePushSubscription, savePushSubscription, sendPush } from './push.js';
import { cancelReminder, listReminders } from './reminders.js';
import { inspectUpload, mimeForArtifact } from './uploads.js';
import { agendaForUser } from './connectors.js';
import fs from 'node:fs';
import path from 'node:path';
import { createBackup } from './backups.js';
import { addUserMemory, updateUserMemory } from './agent/memory.js';

export const assistantApi = new Hono<AuthVars>();
assistantApi.use('/*',requireUser);
const ownBot = (user:string,id:string) => { const b=getBotRow(id); return b?.user_id === user ? b : null; };
const ownJob = (user:string,id:string) => { const j=jobById(id); return j?.user_id === user ? j : null; };
assistantApi.get('/jobs',c => c.json({jobs:db.prepare('SELECT * FROM jobs WHERE user_id=? ORDER BY created_at DESC LIMIT 200').all(c.get('user').id)}));
assistantApi.get('/jobs/:id', c => {
  const j=ownJob(c.get('user').id,c.req.param('id')); if (!j) return c.json({error:'Not found'},404);
  return c.json({job:j,actions:db.prepare('SELECT * FROM job_actions WHERE job_id=? ORDER BY started_at').all(j.id),instructions:db.prepare('SELECT * FROM job_instructions WHERE job_id=? ORDER BY id').all(j.id)});
});
assistantApi.post('/jobs/:id/control',async c => {
  const j=ownJob(c.get('user').id,c.req.param('id')); if (!j) return c.json({error:'Not found'},404);
  const {action}=await c.req.json(); if (!['pause','resume','cancel'].includes(action)) return c.json({error:'Invalid control'},400);
  try { controlJob(j.id,action); return c.json({job:jobById(j.id)}); } catch(e:any) {return c.json({error:e.message},409);}
});
assistantApi.post('/jobs/:id/instructions',async c => {
  const j=ownJob(c.get('user').id,c.req.param('id')); if (!j) return c.json({error:'Not found'},404);
  if (['completed','cancelled','failed'].includes(j.state)) return c.json({error:'This job has ended'},409);
  const {text}=await c.req.json(); if (typeof text !== 'string' || !text.trim()) return c.json({error:'Instruction required'},400);
  addInstruction(j.id,text); return c.json({ok:true,delivery:'next safe point'});
});
assistantApi.get('/bots/:id/active-job',c => ownBot(c.get('user').id,c.req.param('id')) ? c.json({job:activeJob(c.req.param('id')) ?? null}) : c.json({error:'Not found'},404));
assistantApi.get('/status',async c => {
  let ai:any; try { ai=env.modelProvider === 'codex' ? await codex.status() : {configured:env.paidEnabled && env.xaiKey !== 'disabled'}; } catch { ai={account:null,error:'Codex is unavailable. Check the installed CLI and its connection.'}; }
  if (env.modelProvider === 'codex' && ai && 'models' in ai) { setChatgptModelCache({ connected: ai.account?.type === 'chatgpt', models: ai.models }); ai = { ...ai, models: cachedChatgptModels().models }; }
  const usage=db.prepare('SELECT provider,SUM(input_tokens) inputTokens,SUM(output_tokens) outputTokens,COUNT(*) calls FROM provider_usage WHERE user_id=? GROUP BY provider').all(c.get('user').id);
  return c.json({modelProvider:env.modelProvider,computerProvider:env.computerProvider,model:env.codexModel ?? null,ai,usage,voice:env.voiceEnabled,appsConfigured:!!env.composioKey,paidEnabled:env.paidEnabled,concurrency:1,timezone:'Europe/Paris',remainingAllowance:ai?.limits ? 'See reported provider windows' : 'Unavailable from provider'});
});
assistantApi.post('/codex/login',async c => {
  if (env.modelProvider !== 'codex') return c.json({error:'Codex is not selected'},409);
  try { return c.json(await codex.login()); } catch { return c.json({error:'Could not start the official Codex login. Check connectivity or run codex login --device-auth with this app’s ASSISTANT_CODEX_HOME.'},503); }
});
assistantApi.post('/codex/logout',async c => { await codex.start(); await codex.request('account/logout'); setChatgptModelCache(null); return c.json({ok:true}); });
assistantApi.put('/codex/model',async c => {
  const {model}=await c.req.json().catch(()=>({})) as {model?:unknown};
  // '' = follow the account default that Codex reports.
  if (model === '' || model == null) { env.codexModel=undefined; db.prepare("DELETE FROM assistant_settings WHERE key='model'").run(); hub.emit(c.get('user').id,{type:'roster'}); return c.json({ok:true}); }
  const {models}=await loadChatgptModels(true);
  if (typeof model !== 'string' || !models.some(m => m.id === model)) return c.json({error:'Choose a GPT model reported by your ChatGPT account'},400);
  env.codexModel=model;
  db.prepare("INSERT OR REPLACE INTO assistant_settings(key,value) VALUES ('model',?)").run(model); hub.emit(c.get('user').id,{type:'roster'}); return c.json({ok:true});
});
db.exec('CREATE TABLE IF NOT EXISTS assistant_settings (key TEXT PRIMARY KEY,value TEXT NOT NULL)');
db.exec('CREATE TABLE IF NOT EXISTS user_preferences (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(user_id,key))');
const selected = db.prepare("SELECT value FROM assistant_settings WHERE key='model'").get() as any;
if (selected) env.codexModel=selected.value;
assistantApi.get('/notifications',c => c.json({notifications:db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 100').all(c.get('user').id)}));
assistantApi.get('/onboarding',c => c.json({completed:(db.prepare("SELECT value FROM user_preferences WHERE user_id=? AND key='onboarding_completed'").get(c.get('user').id) as any)?.value==='1'}));
assistantApi.post('/onboarding/complete',c => {db.prepare("INSERT OR REPLACE INTO user_preferences(user_id,key,value) VALUES (?,'onboarding_completed','1')").run(c.get('user').id);return c.json({ok:true});});
assistantApi.get('/search/conversations',c => {
  const query=(c.req.query('q')??'').trim().slice(0,100);if(query.length<2)return c.json({results:[]});
  const like=`%${query.replace(/[\\%_]/g,'\\$&')}%`;
  const results=db.prepare(`SELECT r.bot_id botId,b.name botName,r.seq,r.created_at createdAt,json_extract(r.body,'$.text') text
    FROM rows r JOIN bots b ON b.id=r.bot_id AND b.generation=r.generation
    WHERE b.user_id=? AND r.kind IN ('message','event','notice') AND json_extract(r.body,'$.text') LIKE ? ESCAPE '\\'
    ORDER BY r.created_at DESC LIMIT 40`).all(c.get('user').id,like) as any[];
  return c.json({results:results.map(r=>({...r,text:String(r.text??'').slice(0,280)}))});
});
assistantApi.get('/bots/:id/export',c => {
  const bot=ownBot(c.get('user').id,c.req.param('id'));if(!bot)return c.json({error:'Not found'},404);
  const rows=db.prepare("SELECT kind,body,created_at FROM rows WHERE bot_id=? AND generation=? ORDER BY seq").all(bot.id,bot.generation) as any[];
  const lines=[`# Conversation — ${bot.name}`,'',`Exported on ${new Date().toISOString()}.`,''];
  for(const row of rows){const body=JSON.parse(row.body);const date=new Date(row.created_at).toISOString();if(body.type==='message')lines.push(`## ${body.role==='user'?'Vous':bot.name} — ${date}`,'',String(body.text??''),'');else if(body.type==='event'||body.type==='notice')lines.push(`> ${date} — ${String(body.text??'')}`,'');else if(body.type==='card')lines.push(`> ${date} — Carte ${String(body.card??'')}: ${String(body.title??body.question??'')}`,'');}
  const markdown=lines.join('\n');const filename=`conversation-${bot.name.replace(/[^a-zA-Z0-9_-]+/g,'-').toLowerCase()||'bot'}.md`;
  return c.body(markdown,200,{'Content-Type':'text/markdown; charset=utf-8','Content-Disposition':`attachment; filename="${filename}"`,'Cache-Control':'private, no-store'});
});
assistantApi.get('/backup/download',async c => {
  try { const archive=await createBackup();const body=fs.readFileSync(archive);return c.body(body,200,{'Content-Type':'application/gzip','Content-Length':String(body.length),'Content-Disposition':`attachment; filename="${path.basename(archive)}"`,'Cache-Control':'private, no-store'}); }
  catch { return c.json({error:'The backup couldn’t be created.'},500); }
});
assistantApi.post('/notifications/read',c => {db.prepare('UPDATE notifications SET read=1 WHERE user_id=?').run(c.get('user').id); return c.json({ok:true});});
assistantApi.get('/push/config',c => c.json(pushConfig(c.get('user').id)));
assistantApi.post('/push/subscribe',async c => {
  try { savePushSubscription(c.get('user').id, await c.req.json()); return c.json(pushConfig(c.get('user').id)); }
  catch (error) { return c.json({error:(error as Error).message},400); }
});
assistantApi.delete('/push/subscribe',async c => { const {endpoint}=await c.req.json();removePushSubscription(c.get('user').id,endpoint);return c.json(pushConfig(c.get('user').id)); });
assistantApi.post('/push/test',async c => {
  const delivered=await sendPush(c.get('user').id,{title:'My Assistants',body:'Notifications are working on this device.',url:'/',tag:'push-test'});
  return delivered ? c.json({ok:true,delivered}) : c.json({error:'No subscribed device received the test.'},409);
});
assistantApi.get('/reminders',c => c.json({reminders:listReminders(c.get('user').id)}));
assistantApi.delete('/reminders/:id',c => cancelReminder(c.get('user').id,c.req.param('id')) ? c.json({ok:true}) : c.json({error:'Reminder not found.'},404));
assistantApi.get('/daily-summary',async c => {
  const userId=c.get('user').id;
  const openTasks=db.prepare("SELECT title,state,updated_at FROM tasks WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?) AND state!='done' ORDER BY CASE state WHEN 'needs_input' THEN 0 ELSE 1 END,updated_at DESC LIMIT 8").all(userId);
  const recentResults=db.prepare("SELECT title,result,updated_at FROM jobs WHERE user_id=? AND state='completed' AND updated_at>? ORDER BY updated_at DESC LIMIT 5").all(userId,now()-24*3600_000);
  const routines=db.prepare("SELECT r.name,r.last_run_at,b.name bot FROM routines r JOIN bots b ON b.id=r.bot_id WHERE b.user_id=? AND r.enabled=1 ORDER BY r.name LIMIT 8").all(userId);
  const reminders=(db.prepare("SELECT COUNT(*) n FROM jobs WHERE user_id=? AND state IN ('waiting_approval','waiting_input')").get(userId) as {n:number}).n;
  const agenda=await agendaForUser(userId,2).catch(()=>[]);
  return c.json({summary:getCheckins(userId),overview:{openTasks,recentResults,routines,reminders,agenda}});
});
assistantApi.put('/daily-summary',async c => {const {enabled}=await c.req.json();return c.json({summary:setCheckins(c.get('user').id,{enabled:!!enabled,times:['08:00'],timezone:'Europe/Paris'})});});
assistantApi.post('/daily-summary/run',c => {fireCheckin(c.get('user').id,0,true);return c.json({ok:true});});
assistantApi.get('/bots/:id/artifacts',c => ownBot(c.get('user').id,c.req.param('id')) ? c.json({files:listArtifacts(c.req.param('id'))}) : c.json({error:'Not found'},404));
assistantApi.get('/bots/:id/artifacts/:name',c => {
  if (!ownBot(c.get('user').id,c.req.param('id'))) return c.json({error:'Not found'},404);
  try {
    const name = c.req.param('name');
    const body = readArtifact(c.req.param('id'), name);
    const mime = mimeForArtifact(name, body);
    const video = mime === 'video/mp4' || mime === 'video/webm';
    const inline = c.req.query('inline') === '1' && (video || ['image/png','image/jpeg','image/webp','image/gif'].includes(mime));
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'Content-Length': String(body.length),
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${name}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (inline && video) {
      headers['Accept-Ranges'] = 'bytes';
      const range = c.req.header('Range');
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        const start = match?.[1] ? Number(match[1]) : Math.max(0, body.length - Number(match?.[2]));
        const end = match?.[1] && match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
        if (!match || !Number.isSafeInteger(start) || start > end) return c.body(null, 416, { 'Content-Range': `bytes */${body.length}` });
        return c.body(body.subarray(start, end + 1), 206, { ...headers, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${body.length}` });
      }
    }
    return c.body(body, 200, headers);
  } catch { return c.json({error:'File not found'},404); }
});
assistantApi.post('/bots/:id/uploads',async c => {
  const bot=ownBot(c.get('user').id,c.req.param('id'));if(!bot)return c.json({error:'Not found'},404);
  try {
    const form=await c.req.formData();const file=form.get('file');
    const isVideoLike = file instanceof File && (file.type.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(file.name));
    const maxBytes = isVideoLike ? 25_000_000 : 5_000_000;
    if(!(file instanceof File)||file.size===0||file.size>maxBytes)return c.json({error:isVideoLike?'Pick a video clip of 25 MB or less.':'Pick a file of 5 MB or less.'},400);
    const buffer=Buffer.from(await file.arrayBuffer());const inspected=await inspectUpload(file.name,file.type,buffer);const saved=saveArtifact(bot.id,file.name,buffer,maxBytes);
    syncArtifactToDesktopBestEffort(bot.id,saved.name,buffer);
    return c.json({...saved,mime:inspected.mime,kind:inspected.kind,extractedText:inspected.extractedText});
  } catch(error){return c.json({error:(error as Error).message},400);}
});
const secretLike=containsSecret;
assistantApi.post('/bots/:id/memories',async c => {
  const bot=ownBot(c.get('user').id,c.req.param('id')); if(!bot)return c.json({error:'Not found'},404);
  const {text}=await c.req.json(); if(typeof text!=='string'||!text.trim()||secretLike(text))return c.json({error:'Save a fact or preference without secrets'},400);
  try { addUserMemory(bot.id, text, 'saved'); return c.json({ok:true}); }
  catch (e: any) { return c.json({error: e?.message ?? 'Could not save this memory.'}, 409); }
});
assistantApi.patch('/memories/:id',async c => {
  const {text}=await c.req.json(); if(typeof text!=='string'||!text.trim()||secretLike(text))return c.json({error:'Save a fact or preference without secrets'},400);
  try {
    return updateUserMemory(c.get('user').id, c.req.param('id'), text) ? c.json({ok:true}) : c.json({error:'Not found'},404);
  } catch (e: any) { return c.json({error: e?.message ?? 'Could not update this memory.'}, 409); }
});
assistantApi.get('/project-memories',c=>c.json({memories:db.prepare('SELECT * FROM shared_memories WHERE user_id=? ORDER BY created_at DESC').all(c.get('user').id)}));
assistantApi.post('/project-memories',async c=>{const {project,text}=await c.req.json();if(typeof text!=='string'||!text.trim()||secretLike(text)||typeof project!=='string'||!project.trim())return c.json({error:'A project and a fact without secrets are required'},400);db.prepare('INSERT INTO shared_memories(id,user_id,project,text,created_at) VALUES (?,?,?,?,?)').run(newId('mem'),c.get('user').id,project.slice(0,100),text.slice(0,3000),now());return c.json({ok:true});});
assistantApi.patch('/project-memories/:id',async c=>{const {text}=await c.req.json();if(typeof text!=='string'||!text.trim()||secretLike(text))return c.json({error:'Fact required without secrets'},400);db.prepare('UPDATE shared_memories SET text=? WHERE id=? AND user_id=?').run(text.slice(0,3000),c.req.param('id'),c.get('user').id);return c.json({ok:true});});
assistantApi.delete('/project-memories/:id',c=>{db.prepare('DELETE FROM shared_memories WHERE id=? AND user_id=?').run(c.req.param('id'),c.get('user').id);return c.json({ok:true});});
assistantApi.put('/policies/:tool',async c => {
  const {mode}=await c.req.json(); if(!['always_allow','needs_approval','blocked'].includes(mode))return c.json({error:'Invalid permission'},400);
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(c.get('user').id,c.req.param('tool'),mode); return c.json({ok:true});
});
assistantApi.post('/bots/:id/routines',async c => {
  const bot=ownBot(c.get('user').id,c.req.param('id')); if(!bot)return c.json({error:'Not found'},404);
  const b=await c.req.json();if(!b.name?.trim()||!b.prompt?.trim())return c.json({error:'Name and instructions required'},400);
  try {const check=new Cron(b.schedule,{paused:true,timezone:'Europe/Paris'});check.stop();}catch{return c.json({error:'Invalid schedule'},400);}
  const id=newId('rt');db.prepare("INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,'Europe/Paris',1,?)").run(id,bot.id,b.name,b.prompt,b.schedule,now());
  const routine=toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id));scheduleRoutine(routine);hub.emit(bot.user_id,{type:'routines',botId:bot.id});return c.json({routine});
});

assistantApi.post('/bots/:id/desktop/paste', bodyLimit({ maxSize: 400_000 }), async c => {
  const userId = c.get('user').id;
  const bot = ownBot(userId, c.req.param('id'));
  if (!bot) return c.json({ error: 'Not found' }, 404);
  if (env.computerProvider !== 'self-hosted') return c.json({ error: 'Native paste requires the self-hosted desktop' }, 409);
  if (!c.req.header('Content-Type')?.toLowerCase().startsWith('application/json')) return c.json({ error: 'Expected JSON' }, 415);
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body.session !== 'string' || !validClipboardSession(body.session) || typeof body.text !== 'string'
      || !body.text || body.text.includes('\0') || Buffer.byteLength(body.text, 'utf8') > 65536) {
    return c.json({ error: 'Paste between 1 byte and 64 KB of plain text' }, 400);
  }
  const screenId = clipboardScreen(body.session, userId, bot.id);
  if (!screenId) return c.json({ error: 'Take control of this computer again before pasting' }, 409);
  try {
    await desktopRequest(screenId, 'paste', { text: body.text, terminal: body.terminal === true });
    return c.json({ ok: true });
  } catch {
    return c.json({ error: 'The remote desktop could not paste the text. Reconnect and try again.' }, 502);
  }
});

assistantApi.post('/bots/:id/desktop/upload',async c=>{
 const bot=ownBot(c.get('user').id,c.req.param('id'));if(!bot)return c.json({error:'Not found'},404);
 if(env.computerProvider!=='self-hosted')return c.json({error:'File transfer requires the self-hosted desktop'},409);
 const {name,base64}=await c.req.json();if(typeof name!=='string'||typeof base64!=='string'||base64.length>7000000)return c.json({error:'Choose a file of at most 5 MB'},400);
 try{await desktopRequest(bot.id,'write_file',{name,base64});return c.json({ok:true});}catch(e:any){return c.json({error:e.message},400);}
});
assistantApi.post('/bots/:id/desktop/download',async c=>{
 const bot=ownBot(c.get('user').id,c.req.param('id'));if(!bot)return c.json({error:'Not found'},404);
 if(env.computerProvider!=='self-hosted')return c.json({error:'File transfer requires the self-hosted desktop'},409);
 const {path}=await c.req.json();if(typeof path!=='string')return c.json({error:'A relative workspace path is required'},400);
 try{const file=await desktopRequest(bot.id,'read_file',{path});return c.json(saveArtifact(bot.id,file.name,Buffer.from(file.base64,'base64')));}catch(e:any){return c.json({error:e.message},400);}
});
