import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'accounts-memory-'));
const fixtureBin=path.join(temp,'fake-codex');
fs.writeFileSync(fixtureBin,`#!${process.execPath}\n`+fs.readFileSync(new URL('../fixtures/codex-account.mjs',import.meta.url),'utf8'),{mode:0o700});
Object.assign(process.env,{NODE_ENV:'test',SESSION_SECRET:'accounts-test-secret',DB_PATH:path.join(temp,'db.sqlite'),FILES_PATH:path.join(temp,'files'),ASSISTANT_CODEX_HOME:path.join(temp,'codex'),ASSISTANT_CODEX_BIN:fixtureBin,HOST:'127.0.0.1',DEV_LOGIN:'1',OWNER_EMAIL:'u1@example.test'});
const {db,now}=await import('../../server/src/db.js');
await import('../../server/src/db-config.js');
const accounts=await import('../../server/src/providers/accounts.js');
const {codex}=await import('../../server/src/providers/codex.js');
const memory=await import('../../server/src/shared-memory.js');
const {resolveModelProvider}=await import('../../server/src/providers/model.js');
const {setChatModel}=await import('../../server/src/chat-model.js');
const {setPrivacySettings,deleteAllMemories}=await import('../../server/src/privacy-settings.js');
const {connectLlmProvider}=await import('../../server/src/providers/llm-connect.js');
const {Hono}=await import('hono');
const {accountsApi}=await import('../../server/src/routes-accounts.js');
const {memoryApi}=await import('../../server/src/routes-memory.js');
for(const id of ['u1','u2']) db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id,`${id}@example.test`,id,now());
for(const id of ['b1','b2']) db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id,'u1',id,now(),now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('foreign','u2','foreign',now(),now());
const calls:{key:string;model:string}[]=[];
let rejectKey='';
const catalogByKey = new Map<string, string[]>();
const originalFetch=globalThis.fetch;
globalThis.fetch=async (input:any,init:any={})=>{
 const url=String(input),key=String(init.headers?.authorization || init.headers?.Authorization || '');
 if(key===`Bearer ${rejectKey}` && rejectKey)return new Response(JSON.stringify({error:{message:'Invalid API key'}}),{status:401});
 if(url.includes('oauth2.googleapis.com/token')){
  const params=new URLSearchParams(String(init.body||''));
  const code=params.get('code')||params.get('refresh_token')||'tok';
  return new Response(JSON.stringify({access_token:`goog-access-${code}`,refresh_token:`goog-refresh-${code}`,expires_in:3600}),{headers:{'Content-Type':'application/json'}});
 }
 if(url.includes('googleapis.com/oauth2/v2/userinfo')){
  const email=key.includes('second')?'second.gemini@gmail.com':'first.gemini@gmail.com';
  return new Response(JSON.stringify({email}),{headers:{'Content-Type':'application/json'}});
 }
 if(url.includes('cloudcode-pa.googleapis.com/v1internal:loadCodeAssist')){
  return new Response(JSON.stringify({currentTier:{id:'free-tier'},cloudaicompanionProject:'gemini-proj-123'}),{headers:{'Content-Type':'application/json'}});
 }
 if(url.includes('cloudcode-pa.googleapis.com/v1internal:streamGenerateContent')){
  const payload=JSON.parse(init.body);calls.push({key,model:payload.model});
  return new Response('data: '+JSON.stringify({response:{candidates:[{content:{parts:[{text:'OK from Gemini OAuth'}]}}]}})+'\n\n',{headers:{'Content-Type':'text/event-stream'}});
 }
 if(url.endsWith('/models'))return new Response(JSON.stringify({data:(catalogByKey.get(key) ?? ['test-model']).map(id=>({id}))}),{headers:{'Content-Type':'application/json'}});
 const payload=JSON.parse(init.body);calls.push({key,model:payload.model});
 return new Response('data: '+JSON.stringify({choices:[{delta:{content:'OK'}}]})+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
};
const baseUrl='http://127.0.0.1:9876/v1';
after(()=>{codex.close();accounts.closeAccountClients();globalThis.fetch=originalFetch;db.close();fs.rmSync(temp,{recursive:true,force:true});});
let first:any,second:any;
test('migrate once, preserve existing key and never give legacy ChatGPT to another user',async()=>{
 await connectLlmProvider('u1','custom','legacy-key-123456','test-model',{baseUrl});
 const initial=accounts.listAccounts('u1');assert.equal(initial.length,2);assert.equal(accounts.listAccounts('u1').length,2);
 assert.equal(accounts.listAccounts('u2').length,0);
 assert.equal(initial.filter(a=>a.kind==='chatgpt').length,1);
});
test('two accounts retain independent encrypted keys and route concurrent replies correctly',async()=>{
 first=await accounts.createAccount('u1',{provider:'custom',label:'Account one',apiKey:'key-one-12345678',baseUrl});
 second=await accounts.createAccount('u1',{provider:'custom',label:'Account two',apiKey:'key-two-12345678',baseUrl});
 assert.notEqual(first.id,second.id);
 assert.doesNotMatch(JSON.stringify(accounts.listAccounts('u1')),/key-one|key-two/);
 assert.doesNotMatch(accounts.accountRow('u1',first.id).encrypted_config!,/key-one/);
 setChatModel('u1','b1','custom','test-model',first.id);setChatModel('u1','b2','custom','test-model',second.id);
 calls.length=0;
 await Promise.all(['b1','b2'].map(async id=>{const resolved=resolveModelProvider('u1',db.prepare('SELECT * FROM bots WHERE id=?').get(id) as any);for await(const _ of resolved.provider.stream({input:[{role:'user',content:'Hi'}],tools:[],signal:AbortSignal.timeout(2000)})){};}));
 assert.deepEqual(new Set(calls.map(c=>c.key)),new Set(['Bearer key-one-12345678','Bearer key-two-12345678']));
});
test('foreign accounts cannot be read, selected, renamed, or used by another user',async()=>{
 assert.throws(()=>accounts.accountRow('u2',first.id),/not found/);
 assert.throws(()=>accounts.selectDefaultAccount('u2',first.id),/not found/);
 assert.throws(()=>accounts.updateAccount('u2',first.id,{label:'bad'}),/not found/);
 assert.throws(()=>setChatModel('u2','foreign','custom','test-model',first.id),/not found/);
});
test('default routing uses selected account; disconnecting another does not clear it',async()=>{
 accounts.selectDefaultAccount('u1',second.id);
 assert.equal(resolveModelProvider('u1',{}).accountId,second.id);
 await accounts.disconnectAccount('u1',first.id);
 assert.equal(accounts.accountRow('u1',second.id).state,'connected');
 assert.throws(()=>resolveModelProvider('u1',db.prepare('SELECT * FROM bots WHERE id=?').get('b1') as any),/Reconnect/);
 assert.equal(resolveModelProvider('u1',{}).accountId,second.id);
});
test('response verification uses a real completion, rejection invalidates status',async()=>{
 const verified=await accounts.testAccount('u1',second.id);assert.equal(verified.state,'verified');assert.ok(verified.lastTestedAt);
 rejectKey='key-two-12345678';await assert.rejects(accounts.testAccount('u1',second.id));assert.equal(accounts.accountRow('u1',second.id).state,'error');rejectKey='';
});
test('separate ChatGPT accounts have isolated credential homes',async()=>{
 const a=await accounts.createAccount('u1',{provider:'chatgpt',label:'GPT one'}),b=await accounts.createAccount('u1',{provider:'chatgpt',label:'GPT two'});
 const ca=accounts.accountClient(accounts.accountRow('u1',a.id)),cb=accounts.accountClient(accounts.accountRow('u1',b.id));
 assert.notEqual(ca,cb);assert.notEqual(ca.home,cb.home);assert.ok(ca.home.includes(a.id));assert.ok(cb.home.includes(b.id));
});
test('two device sign-ins survive process restart; logging one out leaves the other authenticated',async()=>{
 const a=await accounts.createAccount('u1',{provider:'chatgpt',label:'GPT A'}),b=await accounts.createAccount('u1',{provider:'chatgpt',label:'GPT B'});
 const logins=await Promise.all([accounts.startAccountLogin('u1',a.id),accounts.startAccountLogin('u1',b.id)]);
 assert.notEqual(logins[0].loginId,logins[1].loginId);
 assert.equal((await accounts.refreshAccount('u1',a.id)).state,'connected');
 assert.equal((await accounts.testAccount('u1',b.id)).state,'verified');
 const home=accounts.accountClient(accounts.accountRow('u1',b.id)).home;
 const {CodexClient}=await import('../../server/src/providers/codex.js');
 const restarted=new CodexClient(home);
 try {assert.equal((await restarted.status()).account.type,'chatgpt');}finally{restarted.close();}
 await accounts.disconnectAccount('u1',a.id);
 assert.equal((await accounts.refreshAccount('u1',a.id)).state,'disconnected');
 assert.equal((await accounts.refreshAccount('u1',b.id)).state,'connected');
});
test('project memory is scoped, personal notes shared, and restriction blocks model routing',()=>{
 const project=memory.saveProject('u1',{name:'Private project',providers:['gemini']});
 memory.assignProject('u1','b1',project);
 memory.saveMemoryNote('u1',{text:'Prefers concise answers'});
 memory.saveMemoryNote('u1',{projectId:project,text:'Private project decision'});
 assert.match(memory.sharedMemoryContext('u1','b1'),/Private project decision/);
 assert.doesNotMatch(memory.sharedMemoryContext('u1','b2'),/Private project decision/);
 assert.match(memory.sharedMemoryContext('u1','b2'),/Prefers concise/);
 assert.throws(()=>memory.assignProject('u2','foreign',project),/not found/);
 assert.throws(()=>memory.saveMemoryNote('u2',{projectId:project,text:'intrusion'}),/not found/);
 assert.throws(()=>memory.assertProjectProvider('u1','b1','custom'),/does not allow/);
 assert.doesNotThrow(()=>memory.assertProjectProvider('u1','b1','gemini'));
 setPrivacySettings('u1',{incognito:true});assert.equal(memory.sharedMemoryContext('u1','b1'),'');setPrivacySettings('u1',{incognito:false});
});
test('export contains durable notes without keys; editing and deleting affect retrieval',()=>{
 const id=memory.saveMemoryNote('u1',{text:'A fact to edit'});memory.saveMemoryNote('u1',{text:'A corrected fact'},id);
 const md=memory.exportMemoryMarkdown('u1');assert.match(md,/A corrected fact/);assert.doesNotMatch(md,/A fact to edit|key-one|key-two/);
 assert.doesNotMatch(memory.exportMemoryMarkdown('u2'),/Private project decision|Prefers concise/);
 deleteAllMemories('u1');assert.equal(memory.memoryNotes('u1').length,0);assert.equal(memory.sharedMemoryContext('u1','b1'),'');
});
test('account and memory HTTP routes require authentication',async()=>{
 const app=new Hono().route('/accounts',accountsApi).route('/memory',memoryApi);
 for(const url of ['/accounts','/memory','/memory/export'])assert.equal((await app.request(url)).status,401);
});

test('authenticated HTTP account controls and memory export work together',async()=>{
 const app=new Hono().route('/accounts',accountsApi).route('/memory',memoryApi);
 db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('test-session','u1',now(),now()+60_000);
 const request=(url:string,method='GET',body?:any)=>app.request(url,{method,headers:{cookie:'grokbot_session=test-session','Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 const created=await request('/accounts','POST',{provider:'custom',label:'HTTP account',apiKey:'http-key-123456789',baseUrl});assert.equal(created.status,201);
 const account=(await created.json() as any).account;
 assert.equal((await request(`/accounts/${account.id}`,'PATCH',{label:'Renamed'})).status,200);
 assert.equal((await request('/accounts/default','PUT',{accountId:account.id})).status,200);
 assert.equal((await request(`/accounts/${account.id}/test`,'POST')).status,200);
 const project=(await (await request('/memory/projects','POST',{name:'HTTP project'})).json() as any).id;
 assert.equal((await request('/memory/bots/b2/project','PUT',{projectId:project})).status,200);
 assert.equal((await request('/memory/notes','POST',{projectId:project,text:'HTTP remembered decision'})).status,200);
 const exported=await request('/memory/export');assert.equal(exported.status,200);assert.match(exported.headers.get('content-disposition')!,/assistant-memory.md/);assert.match(await exported.text(),/HTTP remembered decision/);
 assert.equal((await request(`/accounts/${account.id}`,'DELETE')).status,200);
 assert.equal(accounts.accountRow('u1',account.id).encrypted_config,null);
});

test('NVIDIA is a connectable preset and failed custom connects return a clear error',async()=>{
 const app=new Hono().route('/accounts',accountsApi);
 db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('nvidia-session','u1',now(),now()+60_000);
 const request=(url:string,method='GET',body?:any)=>app.request(url,{method,headers:{cookie:'grokbot_session=nvidia-session','Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 const listed=await (await request('/accounts')).json() as any;
 assert.ok(listed.providers.some((p:any)=>p.id==='nvidia' && p.baseUrl==='https://integrate.api.nvidia.com/v1'));
 assert.ok(listed.providers.some((p:any)=>p.id==='zai' && p.baseUrl==='https://api.z.ai/api/paas/v4' && p.model==='glm-4.7-flash'));
 assert.ok(listed.providers.some((p:any)=>p.id==='cohere' && p.baseUrl==='https://api.cohere.ai/compatibility/v1' && p.model==='command-a-plus-05-2026'));
 const missingUrl=await request('/accounts','POST',{provider:'custom',label:'Incomplete',apiKey:'http-key-123456789'});
 assert.equal(missingUrl.status,400);
 const missingBody=await missingUrl.json() as any;
 assert.match(missingBody.error,/base URL/i);
 assert.doesNotMatch(JSON.stringify(missingBody),/http-key-123456789/);
 rejectKey='nvapi-fake-key-12345678';
 try {
  const denied=await request('/accounts','POST',{provider:'nvidia',label:'NVIDIA test',apiKey:rejectKey});
  assert.equal(denied.status,400);
  const deniedBody=await denied.json() as any;
  assert.match(deniedBody.error,/API key was rejected/i);
  assert.doesNotMatch(JSON.stringify(deniedBody),/nvapi-fake-key-12345678/);
 } finally {rejectKey='';}
});

test('multiple Gemini accounts can sign in with Google email OAuth and stream responses',async()=>{

 const g1=await accounts.createAccount('u1',{provider:'gemini',label:'Gemini Personal',authMode:'oauth'});
 const g2=await accounts.createAccount('u1',{provider:'gemini',label:'Gemini Work',authMode:'oauth'});
 assert.equal(g1.state,'disconnected');assert.equal(g1.authMode,'oauth');
 const l1=await accounts.startAccountLogin('u1',g1.id);
 const l2=await accounts.startAccountLogin('u1',g2.id);
 assert.equal(l1.provider,'gemini');assert.match(l1.verificationUrl,/accounts\.google\.com/);
 assert.equal((l1 as any).codeVerifier,undefined);
 const c1=await accounts.completeAccountLogin('u1',g1.id,'4/0A-first-code');
 const c2=await accounts.completeAccountLogin('u1',g2.id,'https://codeassist.google.com/authcode?code=4/0A-second-code&scope=email');
 assert.equal(c1.state,'connected');assert.equal(c1.identity,'first.gemini@gmail.com');assert.equal(c1.authMode,'oauth');
 assert.equal(c2.state,'connected');assert.equal(c2.identity,'second.gemini@gmail.com');
 const verified=await accounts.testAccount('u1',g1.id);
 assert.equal(verified.state,'verified');
 const refreshed=await accounts.refreshAccount('u1',g2.id);
 assert.equal(refreshed.state,'connected');assert.equal(refreshed.identity,'second.gemini@gmail.com');
});

test('refresh discovers paginated models for the selected account and keeps the last list if a page fails', async () => {
  const alpha = await accounts.createAccount('u1', { provider: 'chatgpt', label: 'Alpha GPT' });
  const beta = await accounts.createAccount('u1', { provider: 'chatgpt', label: 'Beta GPT' });
  await accounts.startAccountLogin('u1', alpha.id);
  await accounts.startAccountLogin('u1', beta.id);
  await Promise.all([accounts.refreshAccount('u1', alpha.id), accounts.refreshAccount('u1', beta.id)]);
  const catalog = path.join(accounts.accountClient(accounts.accountRow('u1', alpha.id)).home, 'fixture-models.json');
  fs.writeFileSync(catalog, JSON.stringify([
    { model: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra' },
    { model: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' },
  ]));

  const app = new Hono().route('/accounts', accountsApi);
  db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('refresh-session', 'u1', now(), now() + 60_000);
  const request = () => app.request('/accounts/refresh', {
    method: 'POST',
    headers: { cookie: 'grokbot_session=refresh-session', 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: alpha.id }),
  });
  const response = await request();
  assert.equal(response.status, 200);
  const result = await response.json() as { accounts: (typeof alpha)[]; failedAccounts: string[] };
  assert.deepEqual(result.failedAccounts, []);
  assert.deepEqual(result.accounts.find((account) => account.id === alpha.id)?.models.map((model) => model.id), ['test-gpt', 'gpt-6.2-astra', 'gpt-6.2-sol']);
  assert.deepEqual(result.accounts.find((account) => account.id === beta.id)?.models.map((model) => model.id), ['test-gpt']);

  fs.writeFileSync(catalog, 'null');
  const failed = await (await request()).json() as typeof result;
  assert.deepEqual(failed.failedAccounts, ['Alpha GPT']);
  assert.equal(failed.accounts.find((account) => account.id === alpha.id)?.models.length, 3);
});

test('bulk refresh bypasses the model cache for connected API accounts', async () => {
  const apiKey = 'refresh-model-key-12345';
  const account = await accounts.createAccount('u1', { provider: 'custom', label: 'Refresh API', apiKey, baseUrl });
  await accounts.syncAccountModelLists('u1');
  try {
    catalogByKey.set(`Bearer ${apiKey}`, ['test-model', 'gemini-4-carbon']);
    const failures = await accounts.refreshAccounts('u1');
    assert.ok(!failures.includes(account.label));
    const refreshed = accounts.listAccounts('u1').find((entry) => entry.id === account.id);
    assert.equal(refreshed?.model, 'test-model');
    assert.equal(refreshed?.models.find((model) => model.id === 'gemini-4-carbon')?.available, true);
  } finally {
    catalogByKey.delete(`Bearer ${apiKey}`);
  }
});
