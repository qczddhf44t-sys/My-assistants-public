import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'secrets-tests-'));
Object.assign(process.env,{SESSION_SECRET:'secrets-test-secret',DB_PATH:path.join(temp,'test.db'),FILES_PATH:path.join(temp,'files'),ASSISTANT_CODEX_HOME:path.join(temp,'codex'),DEV_LOGIN:'1',HOST:'127.0.0.1',COMPUTER_PROVIDER:'disabled',MODEL_PROVIDER:'codex',JOB_TIMEOUT_MS:'3000',NODE_ENV:'test'});
const {db}=await import('../../server/src/db.js');
const {initSubagents}=await import('../../server/src/agent/subagents.js');initSubagents();
const {initRooms}=await import('../../server/src/agent/rooms.js');initRooms();
const {setTestModel}=await import('../../server/src/providers/model.js');
const {startWorker,stopWorker}=await import('../../server/src/agent/loop.js');
const {jobById,activeJob}=await import('../../server/src/jobs.js');
const {listRows}=await import('../../server/src/store.js');
const {toolMap,functionSchemas}=await import('../../server/src/agent/tools.js');
const {systemPrompt}=await import('../../server/src/agent/prompt.js');
const secrets=await import('../../server/src/secrets.js');
const {api}=await import('../../server/src/routes.js');
const {Hono}=await import('hono');

const app=new Hono().route('/api',api);
const login=await app.request('/api/auth/dev',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'owner@assistant.local',name:'Tester'})});
const cookie=login.headers.get('set-cookie')!.split(';')[0];
db.prepare('UPDATE users SET action_gate=0').run(); // predates the action gate
const request=(url:string,method='GET',body?:unknown)=>app.request('/api'+url,{method,headers:{cookie,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
const output=(text:string,calls:any[]=[])=>({type:'response.completed',response:{output:[...(text?[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]:[]),...calls],usage:{input_tokens:5,output_tokens:5}}});
const call=(name:string,args:any)=>({type:'function_call',call_id:randomUUID(),name,arguments:JSON.stringify(args)});
let handler:(req:any)=>AsyncGenerator<any>=async function*(){yield output('ok');};
setTestModel({name:'simulated-test-provider',stream(req){return handler(req);}});
// A harmless tool that echoes its argument, standing in for shell/HTTP output that leaks a value.
toolMap.set('echo_test',{name:'echo_test',description:'echo',parameters:{type:'object',properties:{text:{type:'string'}}},activity:'working',label:'Echo',impl:async(a:any)=>({output:`echo: ${a.text}`,summary:`echo ${a.text}`})} as any);
startWorker();
async function until(fn:()=>unknown,limit=7000){const end=Date.now()+limit;while(Date.now()<end){const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,20));}throw new Error('Timed out');}
after(()=>{stopWorker();setTestModel(undefined);db.close();fs.rmSync(temp,{recursive:true,force:true});});

const VALUE='AIza'+'SyTEST_value_0123456789abcdefghijklmn';
const bot=(await (await request('/bots','POST',{name:'Quinn'})).json() as any).bot;
const everywhere=()=>JSON.stringify([db.prepare('SELECT * FROM rows').all(),db.prepare('SELECT * FROM llm_items').all(),db.prepare('SELECT * FROM job_actions').all(),db.prepare('SELECT * FROM job_instructions').all(),db.prepare('SELECT * FROM jobs').all(),db.prepare('SELECT * FROM bot_secrets').all()]);

test('secret names normalize to ENV style',()=>{
  assert.equal(secrets.normalizeSecretName('gemini api key'),'GEMINI_API_KEY');
  assert.equal(secrets.normalizeSecretName('1password'),'S_1PASSWORD');
  assert.equal(secrets.normalizeSecretName('  '),'');
});

test('request_secret is offered to every bot and the prompt forbids secrets in chat',async()=>{
  assert.ok(functionSchemas().some((t:any)=>t.name==='request_secret'));
  const prompt=await systemPrompt(bot.user_id ?? (db.prepare('SELECT user_id FROM bots WHERE id=?').get(bot.id) as any).user_id,bot.id);
  assert.match(prompt,/NEVER ask the user to paste a secret in a chat message/);
  assert.match(prompt,/request_secret/);
});

test('secure card: value goes to the encrypted store, bot resumes with a hidden note, output is redacted',async()=>{
  const seen:any[]=[];
  let step=0;
  handler=async function*(req){
    seen.push(JSON.stringify(req.input));
    step++;
    if(step===1){yield output('',[call('request_secret',{label:'Gemini API key (khaki)',name:'gemini_api_key',description:'Needed to connect Gemini.'})]);return;}
    if(step===2){yield output('',[call('echo_test',{text:'key={{secret:GEMINI_API_KEY}}'})]);return;}
    yield output('Connected. Nothing else needed.');
  };
  const sent=await request(`/bots/${bot.id}/messages`,'POST',{text:'Connect Gemini please'});
  assert.equal(sent.status,200);
  const card:any=await until(()=>listRows(bot.id).find((r:any)=>r.body.type==='card'&&r.body.card==='secret'));
  assert.equal(card.body.name,'GEMINI_API_KEY');
  assert.equal(card.body.status,'pending');
  await until(()=>activeJob(bot.id)?.state==='waiting_input');

  const r=await request(`/bots/${bot.id}/cards/${card.seq}/secret`,'POST',{value:`  ${VALUE}  `});
  assert.equal(r.status,200);
  assert.equal(((await request(`/bots/${bot.id}/cards/${card.seq}/secret`,'POST',{value:'again'})).status),409);
  const job=await until(()=>{const j=db.prepare("SELECT * FROM jobs WHERE bot_id=? ORDER BY created_at DESC LIMIT 1").get(bot.id) as any;return j?.state==='completed'?j:null;}) as any;
  assert.ok(jobById(job.id));
  assert.equal((listRows(bot.id).find((x:any)=>x.seq===card.seq) as any).body.status,'saved');
  assert.equal(secrets.getSecretValue(job.user_id,bot.id,'GEMINI_API_KEY'),VALUE);

  // The hidden note reached the model; the value never did.
  assert.ok(seen.some(s=>s.includes('The user securely provided Gemini API key (khaki); available as secret GEMINI_API_KEY; never print it.')));
  for(const s of seen)assert.ok(!s.includes(VALUE),'value leaked into model input');
  // The echo tool really received the value but its output was scrubbed.
  assert.ok(seen.at(-1)!.includes('echo: key=[REDACTED]'));
  // Nowhere in chat rows, history, job log or instructions (bot_secrets holds only ciphertext).
  assert.ok(!everywhere().includes(VALUE));
  assert.ok(!listRows(bot.id).some((x:any)=>x.body.type==='message'&&x.body.role==='user'&&String(x.body.text).includes('securely provided')),'note must be hidden from chat');
});

test('shell commands get referenced secrets as env vars; unknown names fail clearly',()=>{
  const userId=(db.prepare('SELECT user_id FROM bots WHERE id=?').get(bot.id) as any).user_id;
  const out=secrets.resolveSecretRefs(userId,bot.id,'shell',{command:'curl -H "x-goog-api-key: $GEMINI_API_KEY" https://example.test'});
  assert.ok(out.command.startsWith("export GEMINI_API_KEY='"));
  const untouched=secrets.resolveSecretRefs(userId,bot.id,'shell',{command:'ls'});
  assert.equal(untouched.command,'ls');
  assert.throws(()=>secrets.resolveSecretRefs(userId,bot.id,'echo_test',{text:'{{secret:NOPE}}'}),/No saved secret named NOPE/);
  assert.deepEqual(secrets.redactSecretValues(userId,bot.id,{a:[`x ${VALUE} y`]}),{a:['x [REDACTED] y']});
});

test('bot settings list names only and can delete',async()=>{
  const list=await (await request(`/bots/${bot.id}/secrets`)).json() as any;
  assert.deepEqual(list.secrets.map((s:any)=>s.name),['GEMINI_API_KEY']);
  assert.ok(!JSON.stringify(list).includes(VALUE));
  const del=await (await request(`/bots/${bot.id}/secrets/GEMINI_API_KEY`,'DELETE')).json() as any;
  assert.deepEqual(del.secrets,[]);
});

test('a key pasted into chat is hidden and the secure card is offered',async()=>{
  handler=async function*(){yield output('Hidden that for you.');};
  const pasted='AIza'+'SyPASTED_9876543210zyxwvutsrqponmlkj';
  const r=await request(`/bots/${bot.id}/messages`,'POST',{text:`here is my key ${pasted}`});
  assert.equal(r.status,200);
  const rows=listRows(bot.id) as any[];
  const offered=rows.find(x=>x.body.type==='card'&&x.body.card==='secret'&&x.body.offered);
  assert.ok(offered);
  assert.equal(offered.body.name,'GEMINI_API_KEY');
  assert.ok(rows.some(x=>x.body.type==='notice'&&/hidden from the chat/.test(x.body.text)));
  await until(()=>!activeJob(bot.id));
  assert.ok(!everywhere().includes(pasted));
  assert.equal(secrets.detectPastedSecret('just a normal message'),null);
});
