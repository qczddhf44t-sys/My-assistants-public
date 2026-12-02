import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'assistant-tests-'));
Object.assign(process.env,{SESSION_SECRET:'test-session-secret',DB_PATH:path.join(temp,'test.db'),FILES_PATH:path.join(temp,'files'),ASSISTANT_CODEX_HOME:path.join(temp,'codex'),DEV_LOGIN:'1',HOST:'127.0.0.1',COMPUTER_PROVIDER:'disabled',MODEL_PROVIDER:'codex',JOB_TIMEOUT_MS:'3000',KOKORO_RATE_LIMIT:'5',KOKORO_TIMEOUT_MS:'2000',NODE_ENV:'test'});
const {db,now}=await import('../../server/src/db.js');
const {initSubagents}=await import('../../server/src/agent/subagents.js');initSubagents();
const {initRooms}=await import('../../server/src/agent/rooms.js');initRooms();
const {setTestModel,ProviderError}=await import('../../server/src/providers/model.js');
const {enqueue,startWorker,stopWorker,controlJob,resolveApproval}=await import('../../server/src/agent/loop.js');
const {jobById,activeJob,createJob,recoverJobs}=await import('../../server/src/jobs.js');
const {loadHistory,listRows}=await import('../../server/src/store.js');
const {toolMap,policyFor}=await import('../../server/src/agent/tools.js');
const {initRoutines,runRoutine,unscheduleRoutine}=await import('../../server/src/routines.js');
const {initProactive}=await import('../../server/src/proactive.js');initProactive(enqueue);
const {api}=await import('../../server/src/routes.js');
const {assistantApi}=await import('../../server/src/routes-assistant.js');
const {connectorsApi}=await import('../../server/src/routes-connectors.js');
const {llmApi}=await import('../../server/src/routes-llm.js');
const {privacyApi}=await import('../../server/src/routes-privacy.js');
const {googleApi}=await import('../../server/src/google.js');
const {Hono}=await import('hono');
const {ttsApi,resetTtsLimitsForTests}=await import('../../server/src/tts.js');
const http=await import('node:http');
const kokoroCalls:{input:string;voice:string}[]=[];
let kokoroMode:'ok'|'down'='ok';
const fakeAudio=Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00fake-mp3-audio-bytes');
const kokoro=http.createServer((req,res)=>{
  if(req.url==='/health'){if(kokoroMode==='down'){res.statusCode=503;res.end('no');return;}res.end('ok');return;}
  if(req.method==='POST'&&req.url==='/v1/audio/speech'){
    const chunks:Buffer[]=[];req.on('data',c=>chunks.push(c as Buffer));req.on('end',()=>{
      if(kokoroMode==='down'){res.statusCode=503;res.end('no');return;}
      const body=JSON.parse(Buffer.concat(chunks).toString()) as {input:string;voice:string};
      kokoroCalls.push({input:body.input,voice:body.voice});
      res.setHeader('Content-Type','audio/mpeg');
      res.end(Buffer.concat([fakeAudio,Buffer.from(body.input)]));
    });return;
  }
  res.statusCode=404;res.end();
});
await new Promise<void>(resolve=>kokoro.listen(0,'127.0.0.1',resolve));
process.env.KOKORO_URL=`http://127.0.0.1:${(kokoro.address() as {port:number}).port}`;
const app=new Hono().route('/api/google',googleApi).route('/api',api).route('/api',assistantApi).route('/api/connectors',connectorsApi).route('/api/llm',llmApi).route('/api/privacy',privacyApi).route('/api',ttsApi);
async function login(){const r=await app.request('/api/auth/dev',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'owner@assistant.local',name:'Tester'})});assert.equal(r.status,200);return r.headers.get('set-cookie')!.split(';')[0];}
const cookie=await login();
const user=(db.prepare('SELECT * FROM users').get() as any);
// These workflow tests predate "Only act when I say so"; action-gate.test.ts covers the gate itself.
db.prepare('UPDATE users SET action_gate=0').run();
const primary=(db.prepare('SELECT * FROM bots LIMIT 1').get() as any);
async function request(url:string,method='GET',body?:unknown,session=cookie){return app.request('/api'+url,{method,headers:{cookie:session,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});}
async function bot(name:string){const r=await request('/bots','POST',{name});return (await r.json() as any).bot;}
const output=(text:string,calls:any[]=[])=>({type:'response.completed',response:{output:[...(text?[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]:[]),...calls],usage:{input_tokens:12,output_tokens:8}}});
const call=(name:string,args:any)=>({type:'function_call',call_id:randomUUID(),name,arguments:JSON.stringify(args)});
async function minimalPdf(text:string){const {default:PDFDocument}=await import('pdfkit');return new Promise<Buffer>((resolve,reject)=>{const chunks:Buffer[]=[];const document=new PDFDocument({compress:false});document.on('data',chunk=>chunks.push(Buffer.from(chunk)));document.on('end',()=>resolve(Buffer.concat(chunks)));document.on('error',reject);document.text(text);document.end();});}
let handler:(req:any)=>AsyncGenerator<any>=async function*(){yield output('Done. Nothing unfinished. No decision needed.');};
setTestModel({name:'simulated-test-provider',stream(req){return handler(req);}});
startWorker();
async function until(fn:()=>unknown,limit=7000){const end=Date.now()+limit;while(Date.now()<end){const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,20));}throw new Error('Timed out waiting for workflow');}
async function finished(id:string){await until(()=>['completed','waiting_input','waiting_approval','paused','cancelled','failed'].includes(jobById(id)!.state));return jobById(id)!;}
after(()=>{kokoro.close();stopWorker();setTestModel(undefined);for(const r of db.prepare('SELECT id FROM routines').all() as any[])unscheduleRoutine(r.id);db.close();fs.rmSync(temp,{recursive:true,force:true});});

test('research and downloadable file: simulated model, real job/tools/storage/API',async()=>{
 const b=await bot('Research');let n=0;
 const original=toolMap.get('read_web')!;toolMap.set('read_web',{...original,impl:async()=>({output:JSON.stringify({url:'https://example.org/research',text:'Fixture evidence',trust:'untrusted'})})});
 handler=async function*(){n++;if(n===1)yield output('',[call('read_web',{url:'https://example.org/research'})]);else if(n===2)yield output('',[call('save_file',{filename:'report.md',content:'# Report\nFixture evidence.\nSource: https://example.org/research'})]);else yield output('Created [report.md](/api/bots/'+b.id+'/artifacts/report.md). Nothing unfinished. No decision needed.');};
 const id=enqueue(b.id,{type:'user',text:'Research the fixture and save a sourced report'})!;assert.equal((await finished(id)).state,'completed');
 const r=await request(`/bots/${b.id}/artifacts/report.md`);assert.equal(r.status,200);assert.match(await r.text(),/Source: https:\/\/example.org\/research/);assert.match(r.headers.get('content-disposition')!,/attachment/);
 assert.equal((await request(`/bots/${b.id}/artifacts/report.md`,'GET',undefined,'')).status,401);
 toolMap.set('read_web',original);
});
test('streamed replies persist finalized transcript rows',async()=>{
 const b=await bot('Stream');handler=async function*(){yield {type:'response.output_text.delta',delta:'Hello '};yield {type:'response.output_text.delta',delta:'there.'};yield output('Hello there.');};
 const id=enqueue(b.id,{type:'user',text:'Say hello'})!;assert.equal((await finished(id)).state,'completed');
 const messages=listRows(b.id).filter(r=>r.body.type==='message'&&r.body.role==='assistant');assert.equal(messages.length,1);assert.equal((messages[0].body as any).text,'Hello there.');assert.equal((messages[0].body as any).streaming,false);
});
const testPortrait = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=', 'base64');

test('new assistants preserve Codex-generated images as private downloadable chat attachments', async () => {
  const b = await bot('Portrait creator');
  const { CodexProvider } = await import('../../server/src/providers/model.js');
  let notify: (method: string, value: any) => void = () => {};
  const client = {
    home: temp, start: async () => {}, listModels: async () => [],
    on(listener: typeof notify) { notify = listener; return () => {}; },
    async request(method: string) {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'thread/start') return { thread: { id: 'media-thread' } };
      if (method === 'turn/start') {
        const threadId = 'media-thread';
        notify('item/completed', { threadId, item: { type: 'imageGeneration', id: 'portrait', status: 'completed', result: testPortrait.toString('base64') } });
        notify('item/completed', { threadId, item: { type: 'imageGeneration', id: 'failed-image', status: 'failed' } });
        notify('item/completed', { threadId, item: { type: 'agentMessage', text: JSON.stringify({ text: '', calls: [] }) } });
        notify('turn/completed', { threadId, turn: { status: 'completed' } });
        return { turn: { id: 'media-turn' } };
      }
    },
  };
  const provider = new CodexProvider(null, client as any);
  handler = async function* (req) { yield* provider.stream(req); };
  const id = enqueue(b.id, { type: 'user', text: 'Generate my portrait' })!;
  assert.equal((await finished(id)).state, 'completed');
  const rows = listRows(b.id);
  const media = rows.flatMap(row => row.body.type === 'message' ? row.body.attachments ?? [] : []);
  assert.equal(media.length, 1);
  assert.ok(rows.some(row => row.body.type === 'notice' && row.body.text.includes('could not be attached')));
  const url = media[0].url.slice('/api'.length);
  const image = await request(`${url}?inline=1`);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.match(image.headers.get('content-disposition')!, /^inline/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), testPortrait);
  assert.equal((await request(`${url}?inline=1`, 'GET', undefined, '')).status, 401);
  const opened = await toolMap.get('open_reference_image')!.impl({ filename: media[0].name }, { botId: b.id, userId: user.id, depth: 0, enqueueBotMessage() {} });
  assert.equal((opened.output as any[])[1].image_url, `data:image/png;base64,${testPortrait.toString('base64')}`);
});

test('avatar renders use a private agent key and return captioned MP4 with authenticated range playback', async () => {
  const b = await bot('Pilot creator');
  const { setSecret } = await import('../../server/src/secrets.js');
  const { saveArtifact } = await import('../../server/src/artifacts.js');
  const { functionSchemas } = await import('../../server/src/agent/tools.js');
  assert.equal(functionSchemas(b.id).some(tool => tool.name === 'render_avatar_video'), false);
  setSecret(user.id, b.id, 'HEYGEN_API_KEY', 'Render API', 'fake-heygen-test-key');
  saveArtifact(b.id, 'approved-portrait.png', testPortrait);
  assert.equal(functionSchemas(b.id).some(tool => tool.name === 'render_avatar_video'), true);
  const original = globalThis.fetch;
  const video = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
  const ctx = { botId: b.id, userId: user.id, depth: 0, enqueueBotMessage() {} };
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.hostname === 'files.heygen.ai') {
      assert.equal(headers.has('x-api-key'), false);
      return new Response(new Uint8Array(video));
    }
    assert.equal(headers.get('x-api-key'), 'fake-heygen-test-key');
    if (url.pathname === '/v3/assets') {
      assert.ok((init?.body as FormData).get('file') instanceof Blob);
      return Response.json({ data: { asset_id: 'photo-1' } });
    }
    if (url.pathname === '/v3/videos') {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.image, { type: 'asset_id', asset_id: 'photo-1' });
      assert.equal(body.voice_settings.locale, 'fr-FR');
      assert.equal(body.caption.style, 'default');
      return Response.json({ data: { video_id: 'render-1' } });
    }
    assert.equal(url.pathname, '/v3/videos/render-1');
    return Response.json({ data: { status: 'completed', captioned_video_url: 'https://files.heygen.ai/video/render-1.mp4' } });
  };
  try {
    const submitted = await toolMap.get('render_avatar_video')!.impl({ filename: 'approved-portrait.png', script: 'Bonjour, je suis Sarra.', voice_id: 'fr-voice', locale: 'fr-FR' }, ctx);
    assert.equal(JSON.parse(submitted.output as string).videoId, 'render-1');
    const invalid = { ...ctx, botId: primary.id };
    await assert.rejects(toolMap.get('collect_avatar_video')!.impl({ video_id: 'render-1' }, invalid), /does not belong/);
    const result = await toolMap.get('collect_avatar_video')!.impl({ video_id: 'render-1' }, ctx);
    assert.equal(result.attachment?.mime, 'video/mp4');
    const url = `${result.attachment!.url}?inline=1`;
    const reply = await app.request(url, { headers: { cookie, Range: 'bytes=0-7' } });
    assert.equal(reply.status, 206);
    assert.equal(reply.headers.get('content-range'), `bytes 0-7/${video.length}`);
    assert.deepEqual(Buffer.from(await reply.arrayBuffer()), video.subarray(0, 8));
  } finally { globalThis.fetch = original; }
});

test('steering an active job invalidates unexecuted actions without a new job',async()=>{
 const b=await bot('Steer');let release!:()=>void;const gate=new Promise<void>(r=>release=r);let started=false;let sawInstruction=false;
 handler=async function*(req){if(!started){started=true;await gate;yield output('',[call('save_file',{filename:'obsolete.txt',content:'old'})]);}else{sawInstruction=JSON.stringify(req.input).includes('Use the new title');yield output('Used the new title.');}};
 const id=enqueue(b.id,{type:'user',text:'Prepare a draft'})!;await until(()=>started);
 assert.equal(enqueue(b.id,{type:'user',text:'Use the new title'}),id);release();assert.equal((await finished(id)).state,'completed');assert.equal(sawInstruction,true);
 assert.equal(fs.existsSync(path.join(temp,'files',b.id,'obsolete.txt')),false);
});
test('work limit reports partial results without tools and a chat reply continues the same job', async () => {
  const b = await bot('Bounded research');
  const original = toolMap.get('read_web')!;
  let lookups = 0;
  toolMap.set('read_web', { ...original, impl: async () => { lookups++; return { output: 'Verified result' }; } });
  try {
    const requests: { tools: number; prompt: string }[] = [];
    handler = async function* (req) {
      requests.push({ tools: req.tools.length, prompt: req.input[0].content });
      yield req.tools.length
        ? output('', [call('read_web', { url: 'https://example.org' })])
        : output('One result verified. Reply to continue.', [call('read_web', { url: 'https://example.org/extra' })]);
    };
    const job = createJob(b.id, user.id, { type: 'user', text: 'Find verified results' });
    db.prepare('UPDATE jobs SET checkpoint=? WHERE id=?').run(JSON.stringify({ steps: 38 }), job.id);
    const limited = await finished(job.id);
    assert.equal(limited.state, 'waiting_input');
    assert.equal(limited.error_code, 'step_limit');
    assert.equal(limited.result, 'One result verified. Reply to continue.');
    assert.equal(lookups, 1);
    assert.match(requests[0].prompt, /Rounds with tools remaining: 1/);
    assert.equal(requests[1].tools, 0);
    assert.match(requests[1].prompt, /Write a progress update/);
    assert.doesNotMatch(JSON.stringify(loadHistory(b.id)), /example\.org\/extra/);

    handler = async function* (req) {
      assert.ok(req.tools.length);
      assert.match(JSON.stringify(req.input), /Focus on the verified result/);
      yield output('Finished after the follow-up.');
    };
    assert.equal(enqueue(b.id, { type: 'user', text: 'Focus on the verified result' }), job.id);
    assert.equal((await finished(job.id)).state, 'completed');
  } finally {
    toolMap.set('read_web', original);
  }
});

test('resuming a legacy step-limit pause reports progress and skips unstarted calls', async () => {
  const b = await bot('Previously paused research');
  const job = createJob(b.id, user.id, { type: 'user', text: 'Find verified results' });
  const proposal = call('read_web', { url: 'https://example.org/queued' });
  const { appendHistory, appendRow } = await import('../../server/src/store.js');
  appendHistory(b.id, [proposal]);
  const row = appendRow(b.id, 'tool-call', { type: 'tool-call', callId: proposal.call_id, name: proposal.name, label: 'Read page', status: 'running' });
  const checkpoint = { started: true, steps: 0, batch: { depth: 0, calls: [{ ...proposal, rowSeq: row.seq }] } };
  db.prepare("UPDATE jobs SET state='paused',error_code='step_limit',checkpoint=? WHERE id=?").run(JSON.stringify(checkpoint), job.id);
  handler = async function* (req) {
    assert.deepEqual(req.tools, []);
    yield output('Here is the progress so far.');
  };
  controlJob(job.id, 'resume');
  assert.equal((await finished(job.id)).result, 'Here is the progress so far.');
  assert.equal((db.prepare('SELECT count(*) n FROM job_actions WHERE job_id=?').get(job.id) as { n: number }).n, 0);
  assert.equal((listRows(b.id).find((item) => item.seq === row.seq)?.body as { status: string }).status, 'denied');
});

test('scheduled email delivery is scoped to the approved routine and new drafts with its PDF', async () => {
  const b = await bot('Scheduled drafts');
  const original = toolMap.get('send_email')!;
  const attachment = 'cv.pdf';
  const prompt = 'Send verified new drafts with cv.pdf on the scheduled run';
  const schedule = '0 9 * * *';
  const timezone = 'Europe/Paris';
  const routineId = 'rt_email_delivery_test';
  const sentIds: string[] = [];
  toolMap.set('send_email', { ...original, impl: async (args) => {
    sentIds.push(args.draft_id);
    return { output: 'Mail transport simulated' };
  } });
  try {
    const path = `/routines/${routineId}`;
    const deliveryPath = `${path}/email-delivery`;
    const getDelivery = async () => {
      const { routines } = await (await request(`/bots/${b.id}/routines`)).json() as {
        routines: { id: string; emailDelivery: unknown }[];
      };
      return routines.find(routine => routine.id === routineId)?.emailDelivery;
    };
    const review = { prompt, schedule, timezone };
    db.prepare(`INSERT INTO routines (id,bot_id,name,prompt,schedule,timezone,created_at)
      VALUES (?,?,'Daily',?,?,?,?)`).run(routineId,b.id,prompt,schedule,timezone,now());
    assert.equal(await getDelivery(), null);
    const invalid = await request(deliveryPath, 'PUT', { attachment });
    assert.equal(invalid.status, 400);
    const { saveArtifact } = await import('../../server/src/artifacts.js');
    saveArtifact(b.id, attachment, '%PDF-1.7 fixture');
    const saved = await request(deliveryPath, 'PUT', { attachment, reviewed: review });
    assert.equal(saved.status, 200);
    assert.deepEqual(await getDelivery(), { attachment, status: 'approved' });
    const makeJob = (id: string, scheduled: boolean, filename: string, draftFromThisJob = true) => {
      const job = createJob(b.id,user.id,{type:'routine',routineId,name:'Daily',prompt,scheduled});
      db.prepare(`INSERT INTO email_drafts(id,user_id,bot_id,recipient,subject,body,created_at,attachments_json)
        VALUES(?,?,?,'recipient@example.test','Subject','Draft',?,?)`).run(id,user.id,b.id,now(),JSON.stringify([filename]));
      if (draftFromThisJob) {
        db.prepare(`INSERT INTO job_actions(id,job_id,tool,arguments,status,output,started_at)
          VALUES(?,?,'draft_email','{}','done',?,?)`).run('created-'+id,job.id,JSON.stringify({output:JSON.stringify({id})}),now());
      }
      let step=0;
      handler=async function*(){yield ++step===1 ? output('',[call('send_email',{draft_id:id})]) : output('Finished.');};
      return job;
    };
    for (const [id, scheduled, filename, createdHere] of [
      ['draft_manual', false, attachment, true],
      ['draft_wrong_pdf', true, 'old.pdf', true],
      ['draft_previous_run', true, attachment, false],
      ['draft_scheduled', true, attachment, true],
    ] as const) {
      assert.equal((await finished(makeJob(id,scheduled,filename,createdHere).id)).state,'completed');
    }
    assert.equal((await request(path, 'PATCH', { schedule: '0 10 * * *' })).status, 200);
    assert.deepEqual(await getDelivery(), { attachment, status: 'needs_approval' });
    assert.equal((await request(deliveryPath, 'PUT', { attachment, reviewed: review })).status, 409);
    assert.equal((await finished(makeJob('draft_after_schedule_change',true,attachment).id)).state,'completed');

    assert.equal((await request(path, 'PATCH', { schedule })).status, 200);
    assert.deepEqual(await getDelivery(), { attachment, status: 'needs_approval' });
    assert.equal((await request(deliveryPath, 'PUT', { attachment, reviewed: review })).status, 200);
    assert.deepEqual(await getDelivery(), { attachment, status: 'approved' });
    assert.equal((await finished(makeJob('draft_reapproved',true,attachment).id)).state,'completed');

    assert.equal((await request(path, 'PATCH', { prompt: 'Updated instructions' })).status, 200);
    assert.deepEqual(await getDelivery(), { attachment, status: 'needs_approval' });
    assert.equal((await request(deliveryPath, 'PUT', { attachment: null })).status, 200);
    assert.equal(await getDelivery(), null);
    db.prepare("UPDATE bots SET permission_mode='never_ask' WHERE id=?").run(b.id);
    assert.equal((await finished(makeJob('draft_after_revocation',true,attachment).id)).state,'completed');
    assert.deepEqual(sentIds,['draft_scheduled','draft_reapproved']);
  } finally {
    toolMap.set('send_email',original);
    unscheduleRoutine(routineId);
    db.prepare('DELETE FROM routines WHERE id=?').run(routineId);
  }
});

test('pause waits for the action safe point; resume continues and cancel stops generation',async()=>{
 const b=await bot('Control');const original=toolMap.get('save_file')!;let release!:()=>void;let entered=false;const gate=new Promise<void>(r=>release=r);let n=0;
 toolMap.set('save_file',{...original,impl:async()=>{entered=true;await gate;return {output:'saved once'};}});
 handler=async function*(){yield ++n===1?output('',[call('save_file',{filename:'a',content:'a'})]):output('Finished after resume.');};
 const id=enqueue(b.id,{type:'user',text:'Do work'})!;await until(()=>entered);controlJob(id,'pause');assert.equal(jobById(id)!.state,'running');release();await until(()=>jobById(id)!.state==='paused');assert.equal(n,1);controlJob(id,'resume');assert.equal((await finished(id)).state,'completed');assert.equal(n,2);toolMap.set('save_file',original);
 const c=await bot('Cancel');let generating=false;handler=async function*(req){generating=true;await new Promise<void>(r=>req.signal.addEventListener('abort',()=>r(),{once:true}));yield output('interrupted');};
 const cancel=enqueue(c.id,{type:'user',text:'Long work'})!;await until(()=>generating);controlJob(cancel,'cancel');await until(()=>jobById(cancel)!.state==='cancelled');assert.match(jobById(cancel)!.error!,/cannot automatically be undone/);
});
test('browser and shell approvals fail closed; approval executes once',async()=>{
 for(const name of ['shell','open_browser','computer_click','computer_type','computer_key','computer_drag'])assert.equal(policyFor(user.id,name,{}).decision,'ask');
 const b=await bot('Approval');const original=toolMap.get('shell')!;let writes=0;toolMap.set('shell',{...original,impl:async()=>{writes++;return {output:'message sent once'};}});let n=0;
 handler=async function*(){yield ++n===1?output('',[call('shell',{command:'send message'})]):output('Approved action completed.');};
 const id=enqueue(b.id,{type:'user',text:'Send an external message'})!;assert.equal((await finished(id)).state,'waiting_approval');assert.equal(writes,0);
 recoverJobs();assert.equal(jobById(id)!.state,'waiting_approval');const a=db.prepare("SELECT * FROM approvals WHERE bot_id=? AND status='pending'").get(b.id) as any;
 assert.throws(()=>resolveApproval('other-user',a.id,'allow'));
 resolveApproval(user.id,a.id,'allow');assert.equal((await finished(id)).state,'completed');resolveApproval(user.id,a.id,'allow');assert.equal(writes,1);toolMap.set('shell',original);
});
test('restart recovery preserves checkpoints and never replays an uncertain action',async()=>{
 const b=await bot('Recovery');const c=call('shell',{command:'external write'});const j=createJob(b.id,user.id,{type:'user',text:'Recover action'});const row={type:'tool-call',callId:c.call_id,name:c.name,label:'Shell',status:'running'};
 const {appendHistory,appendRow}=await import('../../server/src/store.js');appendHistory(b.id,[c]);const seq=appendRow(b.id,'tool-call',row as any).seq;
 db.prepare("UPDATE jobs SET state='running',checkpoint=? WHERE id=?").run(JSON.stringify({started:true,batch:{depth:0,calls:[{...c,rowSeq:seq}]}}),j.id);
 db.prepare("INSERT INTO job_actions(id,job_id,tool,arguments,status,started_at) VALUES (?,?,?,?,'started',?)").run(`${j.id}:${c.call_id}`,j.id,c.name,c.arguments,now());recoverJobs();assert.equal(jobById(j.id)!.state,'paused');assert.equal(jobById(j.id)!.error_code,'uncertain_action');
 handler=async function*(){yield output('The external action needs manual verification.');};controlJob(j.id,'resume');assert.equal((await finished(j.id)).state,'completed');assert.equal((db.prepare('SELECT status FROM job_actions WHERE job_id=?').get(j.id) as any).status,'uncertain');assert.match(JSON.stringify(loadHistory(b.id)),/Outcome unknown/);
});
test('private memory persists across conversations and can be inspected, edited and deleted',async()=>{
 const b=await bot('Memory');const other=await bot('Other');let n=0;handler=async function*(){yield ++n===1?output('',[call('remember',{text:'Prefers concise French answers'})]):output('Preference saved.');};
 const id=enqueue(b.id,{type:'user',text:'Remember my preference'})!;await finished(id);
 let m=(await (await request(`/bots/${b.id}/memories`)).json() as any).memories;assert.equal(m.length,1);assert.equal((await (await request(`/bots/${other.id}/memories`)).json() as any).memories.length,0);
 await request(`/memories/${m[0].id}`,'PATCH',{text:'Prefers sourced French answers'});let recalled=false;handler=async function*(req){recalled=JSON.stringify(req.input).includes('Prefers sourced French answers');yield output('Your preference is sourced French answers.');};
 const later=enqueue(b.id,{type:'user',text:'What do I prefer?'})!;await finished(later);assert.equal(recalled,true);
 await request(`/memories/${m[0].id}`,'DELETE');m=(await (await request(`/bots/${b.id}/memories`)).json() as any).memories;assert.equal(m.length,0);
 assert.equal((await request(`/bots/${b.id}/memories`,'POST',{text:'password=secretvalue'})).status,400);
});
test('schedules run, survive scheduler reload and suppress overlaps; Paris DST is respected',async()=>{
 const b=await bot('Schedule');handler=async function*(){yield output('Scheduled work finished.');};initRoutines(enqueue);
 const r=await request(`/bots/${b.id}/routines`,'POST',{name:'Every second (test)',prompt:'Scheduled fixture task',schedule:'* * * * * *'});assert.equal(r.status,200);const routine=(await r.json() as any).routine;
 await until(()=>(db.prepare("SELECT COUNT(*) n FROM jobs WHERE json_extract(trigger,'$.routineId')=?").get(routine.id) as any).n>0);unscheduleRoutine(routine.id);await until(()=>!activeJob(b.id));
 const j=createJob(b.id,user.id,{type:'routine',routineId:routine.id,name:'Test',prompt:'Test'});db.prepare("UPDATE jobs SET state='waiting_input' WHERE id=?").run(j.id);const before=(db.prepare('SELECT COUNT(*) n FROM jobs').get() as any).n;runRoutine(routine.id);assert.equal((db.prepare('SELECT COUNT(*) n FROM jobs').get() as any).n,before);controlJob(j.id,'cancel');
 db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(routine.id);initRoutines(enqueue);assert.ok(db.prepare('SELECT * FROM routines WHERE id=?').get(routine.id));
 const {Cron}=await import('croner');const cron=new Cron('0 9 * * *',{timezone:'Europe/Paris',paused:true});assert.equal(cron.nextRun(new Date('2026-03-28T09:00:00Z'))!.toISOString(),'2026-03-29T07:00:00.000Z');cron.stop();
});
test('usage limit is recoverable and notifications are deduplicated',async()=>{
 const b=await bot('Limits');handler=async function*(){throw new ProviderError('usage_limit','AI usage limit reached. Resume after reset.');};const id=enqueue(b.id,{type:'user',text:'Reach a simulated limit'})!;const j=await finished(id);assert.equal(j.state,'waiting_input');assert.equal(j.error_code,'usage_limit');
 controlJob(id,'resume');await until(()=>jobById(id)!.state==='waiting_input');assert.equal((db.prepare("SELECT COUNT(*) n FROM notifications WHERE job_id=? AND kind='waiting_input'").get(id) as any).n,1);
 handler=async function*(){yield output('Recovered with the same provider, no paid fallback.');};controlJob(id,'resume');assert.equal((await finished(id)).state,'completed');
});
test('push API is authenticated, validates subscriptions and stays disabled without VAPID secrets',async()=>{
 const status=await request('/push/config');assert.equal(status.status,200);assert.deepEqual(await status.json(),{configured:false,publicKey:null,subscriptions:0});
 assert.equal((await request('/push/config','GET',undefined,'')).status,401);
 const invalid=await request('/push/subscribe','POST',{endpoint:'http://not-secure',keys:{p256dh:'x',auth:'y'}});assert.equal(invalid.status,400);
 assert.equal((await request('/push/test','POST')).status,409);
});
test('chat tools create one-off reminders, list/cancel them, and deliver exactly once in app',async()=>{
 const b=await bot('Reminders');
 const created=await toolMap.get('create_reminder')!.impl({message:'Boire de l’eau',delay_minutes:10},{userId:user.id,botId:b.id,depth:0,enqueueBotMessage:()=>{}});
 assert.match(String(created.output),/Boire de l’eau/);
 let upcoming=(await (await request('/reminders')).json() as any).reminders;assert.equal(upcoming.length,1);assert.equal(upcoming[0].message,'Boire de l’eau');
 assert.equal((await request(`/reminders/${upcoming[0].id}`,'DELETE')).status,200);assert.equal((await (await request('/reminders')).json() as any).reminders.length,0);
 const {createReminder,processDueReminders}=await import('../../server/src/reminders.js');const due=createReminder(b.id,user.id,'Appeler le médecin',Date.now()+60_000);
 db.prepare('UPDATE reminders SET run_at=? WHERE id=?').run(Date.now()-1,due.id);assert.equal(await processDueReminders(),1);assert.equal(await processDueReminders(),0);
 const notices=listRows(b.id).filter(r=>r.body.type==='notice'&&r.body.text.includes('Appeler le médecin'));assert.equal(notices.length,1);
});
test('independent sessions see the same persistent history',async()=>{
 const second=await login();assert.notEqual(second,cookie);const first=await (await request(`/bots/${primary.id}/rows`)).json();const other=await (await request(`/bots/${primary.id}/rows`,'GET',undefined,second)).json();assert.deepEqual(first,other);
});
test('two bots delegate bounded work and run serially',async()=>{
 const lead=await bot('Lead');const helper=await bot('Helper');let active=0,max=0;let n=0;
 handler=async function*(){active++;max=Math.max(max,active);try{await new Promise(r=>setTimeout(r,40));yield ++n===1?output('',[call('send_to_bot',{bot_name:'Helper',message:'Research one bounded item'})]):output('Bounded item finished.');}finally{active--;}};
 const id=enqueue(lead.id,{type:'user',text:'Delegate a bounded item'})!;await until(()=>jobById(id)!.state==='completed' && (db.prepare("SELECT COUNT(*) n FROM jobs WHERE parent_id=? AND state='completed'").get(id) as any).n===1);assert.equal(max,1);
 const root=createJob(lead.id,user.id,{type:'user',text:'Bound test'});for(let i=0;i<7;i++)createJob(helper.id,user.id,{type:'bot',text:'Bounded',depth:1},root);assert.throws(()=>createJob(helper.id,user.id,{type:'bot',text:'Extra',depth:1},root),/eight/);assert.throws(()=>createJob(helper.id,user.id,{type:'bot',text:'Too deep',depth:3},root),/depth/);
 db.prepare("UPDATE jobs SET state='cancelled' WHERE root_id=?").run(root.id);
});
test('public source reader rejects private networks and invalid URLs',async()=>{const {publicV4,readWeb}=await import('../../server/src/read-web.js');for(const ip of ['127.0.0.1','10.0.0.1','169.254.169.254','172.16.0.1','192.168.1.1','100.64.1.1'])assert.equal(publicV4(ip),false);assert.equal(publicV4('93.184.216.34'),true);await assert.rejects(()=>readWeb('file:///etc/passwd'));await assert.rejects(()=>readWeb('https://example.org:8443'));});

test('free web search parser returns public result titles and direct URLs',async()=>{
  const {parseDuckResults}=await import('../../server/src/read-web.js');
  const html='<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fguide">A &amp; B guide</a><a class="result__snippet">Useful <b>source</b>.</a></div>';
  assert.deepEqual(parseDuckResults(html),[{title:'A & B guide',url:'https://example.com/guide',snippet:'Useful source.'}]);
});

test('ordinary memory rejects credential-like text in model tools as well as the UI',async()=>{
 const b=await bot('Safe memory');const result=await toolMap.get('remember')!.impl({text:'My password is an example'}, {userId:user.id,botId:b.id,depth:0,enqueueBotMessage:()=>{}});assert.match(String(result.output),/Do not store credentials/);assert.equal((db.prepare('SELECT COUNT(*) n FROM memories WHERE bot_id=?').get(b.id) as any).n,0);
});
test('forget action from chat deletes one exact memory and refuses ambiguous matches',async()=>{
 const b=await bot('Forgetful');db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)').run('mem_a',b.id,'Préfère les réponses courtes',now());db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)').run('mem_b',b.id,'Préfère les réponses en français',now());
 const ctx={userId:user.id,botId:b.id,depth:0,enqueueBotMessage:()=>{}};const ambiguous=await toolMap.get('forget_memory')!.impl({query:'Préfère les réponses'},ctx);assert.match(String(ambiguous.output),/ambiguous/);assert.equal((db.prepare('SELECT COUNT(*) n FROM memories WHERE bot_id=?').get(b.id) as any).n,2);
 const exact=await toolMap.get('forget_memory')!.impl({memory_id:'mem_a'},ctx);assert.match(String(exact.output),/"deleted":true/);assert.equal((db.prepare('SELECT COUNT(*) n FROM memories WHERE bot_id=?').get(b.id) as any).n,1);
});

test('expired login and unavailable models are classified into clear recoverable errors',async()=>{const {providerError}=await import('../../server/src/providers/model.js');assert.equal(providerError({status:401,message:'Unauthorized'}).code,'login_required');assert.equal(providerError({status:429,message:'limit'}).code,'usage_limit');assert.equal(providerError(new Error('model is not supported')).code,'model_unavailable');});
test('client dictation joins speech to an existing draft without duplicated spaces',async()=>{const {mergeDictation}=await import('../../web/src/lib/speech.js');assert.equal(mergeDictation('Rappelle-moi  ',' demain à neuf heures '),'Rappelle-moi demain à neuf heures');assert.equal(mergeDictation('','Bonjour'),'Bonjour');});
test('chat uploads extract PDF/text, reach the model, and download with mobile-safe headers',async()=>{
 const {inspectUpload}=await import('../../server/src/uploads.js');const pdf=await inspectUpload('fixture.pdf','application/pdf',await minimalPdf('Bonjour PDF'));assert.equal(pdf.kind,'pdf');assert.match(pdf.extractedText,/Bonjour PDF/);
 const b=await bot('Files');const form=new FormData();form.append('file',new File(['Notes privées pour la réunion'],'notes.txt',{type:'text/plain'}));const uploaded=await app.request(`/api/bots/${b.id}/uploads`,{method:'POST',headers:{cookie},body:form});assert.equal(uploaded.status,200);const file=await uploaded.json() as any;assert.equal(file.kind,'text');assert.match(file.extractedText,/Notes privées/);
 let sawText=false;handler=async function*(req){sawText=JSON.stringify(req.input).includes('Notes privées pour la réunion');yield output('Fichier lu.');};const sent=await request(`/bots/${b.id}/messages`,'POST',{text:'Lis ce fichier',attachments:[{name:file.name}]});assert.equal(sent.status,200);const job=activeJob(b.id)!;assert.equal((await finished(job.id)).state,'completed');assert.equal(sawText,true);
 const download=await request(`/bots/${b.id}/artifacts/${file.name}`);assert.equal(download.status,200);assert.equal(download.headers.get('content-type'),'text/plain');assert.match(download.headers.get('content-disposition')!,/attachment/);assert.equal(download.headers.get('cache-control'),'private, no-store');assert.ok(Number(download.headers.get('content-length'))>0);
});
test('private calendar and email connectors stay disabled by default and encrypted at rest',async()=>{
 assert.deepEqual(await (await request('/connectors')).json(),{calendar:{configured:false,enabled:false,accounts:[]},email:{configured:false,enabled:false,address:null,accounts:[]},webSearch:{configured:false,enabled:false,provider:null,source:null,accounts:[],envProvider:null},github:{configured:false,enabled:false,login:null,accounts:[]},google:{connected:false,email:null,gmail:false,calendar:false}});
 const calendar='https://calendar.example.test/private-secret/basic.ics';const saved=await request('/connectors/calendar','PUT',{url:calendar,enabled:true});assert.equal(saved.status,200);
 const email={email:'owner@example.test',imapHost:'imap.example.test',imapPort:993,imapSecure:true,smtpHost:'smtp.example.test',smtpPort:465,smtpSecure:true,username:'owner@example.test',password:'app-password-secret',enabled:false};
 assert.equal((await request('/connectors/email','PUT',email)).status,200);
 const rows=db.prepare('SELECT kind,encrypted_config FROM private_connectors WHERE user_id=? ORDER BY kind').all(user.id) as any[];assert.equal(rows.length,2);
 assert.equal(rows.some(r=>r.encrypted_config.includes('private-secret')||r.encrypted_config.includes('app-password-secret')),false);
 const publicStatus=await (await request('/connectors')).text();assert.doesNotMatch(publicStatus,/private-secret|app-password-secret|imap\.example/);
 assert.equal(policyFor(user.id,'send_email',{}).decision,'ask');assert.equal(policyFor(user.id,'draft_email',{}).decision,'allow');
});
test('ICS parser unfolds lines and returns timed and all-day events',async()=>{
 const {parseIcs}=await import('../../server/src/calendar.js');const events=parseIcs('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:one\r\nDTSTART:20261113T090000Z\r\nDTEND:20261113T100000Z\r\nSUMMARY:Réunion\r\n projet\r\nLOCATION:Bureau\\, Paris\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:two\r\nDTSTART;VALUE=DATE:20261114\r\nSUMMARY:Congé\r\nEND:VEVENT\r\nEND:VCALENDAR');
 assert.equal(events.length,2);assert.equal(events[0].title,'Réunionprojet');assert.equal(events[0].location,'Bureau, Paris');assert.equal(events[1].allDay,true);
});
test('first-run onboarding persists, conversation search is scoped, and export is private Markdown',async()=>{
 const initial=await request('/onboarding');assert.deepEqual(await initial.json(),{completed:false});assert.equal((await request('/onboarding/complete','POST')).status,200);assert.deepEqual(await (await request('/onboarding')).json(),{completed:true});
 const b=await bot('Searchable');const {appendRow}=await import('../../server/src/store.js');appendRow(b.id,'message',{type:'message',role:'user',text:'Mot unique hippocampe pour la recherche'});appendRow(b.id,'message',{type:'message',role:'assistant',text:'Je retrouve cet échange.'});
 const found=await (await request('/search/conversations?q=hippocampe')).json() as any;assert.equal(found.results.length,1);assert.equal(found.results[0].botId,b.id);assert.match(found.results[0].text,/hippocampe/);
 const exported=await request(`/bots/${b.id}/export`);assert.equal(exported.status,200);assert.match(exported.headers.get('content-type')!,/text\/markdown/);assert.match(exported.headers.get('content-disposition')!,/attachment/);assert.match(await exported.text(),/# Conversation.*Searchable[\s\S]*hippocampe/);
 assert.equal((await request(`/bots/${b.id}/export`,'GET',undefined,'')).status,401);
});
test('backup restores a consistent database and file into a fresh directory',async()=>{
 const marker=path.join(temp,'files','restore-check.txt');fs.mkdirSync(path.dirname(marker),{recursive:true});fs.writeFileSync(marker,'octets à restaurer');
 const {createBackup}=await import('../../server/src/backups.js');const archive=await createBackup(path.join(os.tmpdir(),`manual-backup-${randomUUID()}.tar.gz`));assert.ok(fs.statSync(archive).size>0);
 const restored=fs.mkdtempSync(path.join(os.tmpdir(),'assistant-restore-test-'));const extract=spawnSync('tar',['-xzf',archive,'-C',restored]);assert.equal(extract.status,0);
 const {default:Database}=await import('better-sqlite3');const restoredDb=new Database(path.join(restored,'data','test.db'),{readonly:true});assert.ok((restoredDb.prepare('SELECT COUNT(*) n FROM users').get() as any).n>0);restoredDb.close();
 assert.equal(fs.readFileSync(path.join(restored,'data','files','restore-check.txt'),'utf8'),'octets à restaurer');fs.rmSync(restored,{recursive:true,force:true});
 const download=await request('/backup/download');assert.equal(download.status,200);assert.equal(download.headers.get('cache-control'),'private, no-store');assert.match(download.headers.get('content-disposition')!,/attachment/);assert.ok((await download.arrayBuffer()).byteLength>0);
 assert.equal((await request('/backup/download','GET',undefined,'')).status,401);fs.unlinkSync(archive);
});
test('bot memories files and tasks are isolated until an approved explicit share',async()=>{
 const owner=await bot('Resource owner');const reader=await bot('Resource reader');const ctx=(botId:string)=>({userId:user.id,botId,depth:0,enqueueBotMessage:()=>{}});
 db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)').run('mem_isolated',owner.id,'Mémoire isolée zéphyr',now());
 const created=JSON.parse(String((await toolMap.get('create_task')!.impl({title:'Tâche isolée'},ctx(owner.id))).output));const taskId=created.task_id;
 const {saveArtifact}=await import('../../server/src/artifacts.js');saveArtifact(owner.id,'isolated.txt','fichier isolé');
 assert.doesNotMatch(String((await toolMap.get('recall')!.impl({query:'zéphyr'},ctx(reader.id))).output),/zéphyr/);
 assert.doesNotMatch(String((await toolMap.get('list_tasks')!.impl({},ctx(reader.id))).output),/Tâche isolée/);
 assert.doesNotMatch(String((await toolMap.get('list_files')!.impl({},ctx(reader.id))).output),/isolated\.txt/);
 await assert.rejects(()=>toolMap.get('read_file')!.impl({filename:'isolated.txt'},ctx(reader.id)),/not shared/);
 assert.equal(policyFor(user.id,'share_with_bot',{}).decision,'ask');
 const {shareResource}=await import('../../server/src/bot-resources.js');shareResource(user.id,owner.id,'memory','mem_isolated',reader.name);shareResource(user.id,owner.id,'task',taskId,reader.name);shareResource(user.id,owner.id,'file','isolated.txt',reader.name);
 assert.match(String((await toolMap.get('recall')!.impl({query:'zéphyr'},ctx(reader.id))).output),/zéphyr/);
 assert.match(String((await toolMap.get('list_tasks')!.impl({},ctx(reader.id))).output),/Tâche isolée/);
 assert.match(String((await toolMap.get('list_files')!.impl({},ctx(reader.id))).output),/isolated\.txt/);
 assert.equal(String((await toolMap.get('read_file')!.impl({filename:'isolated.txt',owner_bot_name:owner.name},ctx(reader.id))).output),'fichier isolé');
 await toolMap.get('update_task')!.impl({task_id:taskId,state:'done',note:'tentative'},ctx(reader.id));assert.equal((db.prepare('SELECT state FROM tasks WHERE id=?').get(taskId) as any).state,'working');
 assert.throws(()=>shareResource(user.id,reader.id,'memory','mem_isolated',owner.name),/doesn’t belong/);
});
test('produced files can be shared by an expiring unguessable link without exposing the token at rest',async()=>{
 const b=await bot('Share files');const {saveArtifact}=await import('../../server/src/artifacts.js');saveArtifact(b.id,'public-result.md','# Résultat partageable');
 const created=await request(`/bots/${b.id}/artifacts/public-result.md/share`,'POST');assert.equal(created.status,200);const share=await created.json() as any;assert.match(share.url,/\/api\/shared\/files\/[a-zA-Z0-9_-]{43}\/public-result\.md$/);assert.ok(share.expiresAt>Date.now());
 const token=new URL(share.url).pathname.split('/')[4];const stored=db.prepare('SELECT token_hash FROM artifact_shares ORDER BY created_at DESC LIMIT 1').get() as any;assert.notEqual(stored.token_hash,token);assert.equal(stored.token_hash.length,64);
 const publicDownload=await app.request(new URL(share.url).pathname);assert.equal(publicDownload.status,200);assert.equal(await publicDownload.text(),'# Résultat partageable');assert.equal(publicDownload.headers.get('x-robots-tag'),'noindex, nofollow');
 db.prepare('UPDATE artifact_shares SET expires_at=? WHERE token_hash=?').run(Date.now()-1,stored.token_hash);assert.equal((await app.request(new URL(share.url).pathname)).status,404);
});
test('quick actions provide the link-summary and weekly-planning prompts',async()=>{const {quickActionTemplates}=await import('../../web/src/lib/quickActions.js');assert.equal(quickActionTemplates.summarizeLink,'Summarize this link: ');assert.match(quickActionTemplates.planWeek,/Google Calendar/i);assert.match(quickActionTemplates.planWeek,/priorities/);});

test('POST /api/tts requires a session, strips markdown, returns audio, and caches', async () => {
  resetTtsLimitsForTests();
  kokoroCalls.length = 0;
  kokoroMode = 'ok';
  assert.equal((await request('/tts', 'POST', { text: 'Hello there.', lang: 'en-US' }, '')).status, 401);
  const res = await request('/tts', 'POST', { text: 'Hello **there**.', lang: 'en-US' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/mpeg');
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.ok(bytes.byteLength > fakeAudio.byteLength);
  assert.equal(kokoroCalls.length, 1);
  assert.equal(kokoroCalls[0].voice, 'af_heart');
  assert.equal(kokoroCalls[0].input, 'Hello there.');
  const cached = await request('/tts', 'POST', { text: 'Hello **there**.', lang: 'en-US' });
  assert.equal(cached.status, 200);
  assert.equal(kokoroCalls.length, 1);
});

test('POST /api/tts uses the French voice and returns 503 when Kokoro is down', async () => {
  resetTtsLimitsForTests();
  kokoroCalls.length = 0;
  kokoroMode = 'ok';
  const french = await request('/tts', 'POST', { text: 'Bonjour.', lang: 'fr-FR' });
  assert.equal(french.status, 200);
  assert.equal(kokoroCalls[0].voice, 'ff_siwis');
  const bella = await request('/tts', 'POST', { text: 'Hello from Bella.', lang: 'en-US', voice: 'af_bella' });
  assert.equal(bella.status, 200);
  assert.equal(kokoroCalls[1].voice, 'af_bella');
  kokoroMode = 'down';
  const missing = await request('/tts', 'POST', { text: 'A brand new sentence for the failure path.', lang: 'en-US' });
  assert.equal(missing.status, 503);
  const body = await missing.json() as { error: string };
  assert.match(body.error, /temporarily unavailable/i);
  kokoroMode = 'ok';
});

test('GET /api/tts/status and the per-user spoken-voice rate limit', async () => {
  resetTtsLimitsForTests();
  kokoroMode = 'ok';
  const status = await request('/tts/status');
  assert.equal(status.status, 200);
  assert.equal((await status.json() as { available: boolean }).available, true);
  assert.equal((await request('/tts/status', 'GET', undefined, '')).status, 401);
  for (let i = 0; i < 5; i++) {
    const res = await request(`/tts`, 'POST', { text: `Unique rate-limit phrase number ${i}.` });
    assert.equal(res.status, 200, await res.text());
  }
  const limited = await request('/tts', 'POST', { text: 'This request should be limited.' });
  assert.equal(limited.status, 429);
});

test('Claude and Gemini keys are encrypted at rest, withheld from the client, and used for per-bot routing', async () => {
  const original = globalThis.fetch;
  const claudeModels = { data: [{ id: 'claude-sonnet-4-5', display_name: 'Sonnet 4.5' }, { id: 'claude-haiku-4-5', display_name: 'Haiku' }] };
  const geminiModels = { models: [
    { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
  ] };
  globalThis.fetch = (async (url: string | URL | Request) => {
    const href = String(url);
    if (href.includes('api.anthropic.com') && href.includes('/models')) return new Response(JSON.stringify(claudeModels), { status: 200 });
    if (href.includes('generativelanguage.googleapis.com') && href.endsWith('/models')) return new Response(JSON.stringify(geminiModels), { status: 200 });
    return new Response('not mocked', { status: 404 });
  }) as typeof fetch;
  try {
    assert.equal((await request('/llm/status', 'GET', undefined, '')).status, 401);
    assert.equal((await request('/llm/claude/connect', 'POST', { apiKey: 'sk-ant-test-key-1234567890' }, '')).status, 401);
    const empty = await (await request('/llm/status')).json() as any;
    assert.equal(empty.claude.connected, false);
    assert.equal(empty.gemini.connected, false);
    assert.equal(empty.showPaidProviders, false);
    const claudeKey = 'sk-ant-test-key-1234567890abcd';
    // Claude is always visible and connectable (opt-in by key + selection), even with "Show paid providers" off.
    assert.equal(empty.claude.selectable, true);
    assert.match(empty.claude.label, /Paid, usage-billed/);
    const saved = await request('/llm/claude/connect', 'POST', { apiKey: claudeKey });
    assert.equal(saved.status, 200);
    const claude = await saved.json() as any;
    assert.equal(claude.connected, true);
    assert.equal(claude.model, 'claude-sonnet-4-5');
    assert.doesNotMatch(JSON.stringify(claude), /sk-ant-test-key/);
    const gemini = await request('/llm/gemini/connect', 'POST', { apiKey: 'AIzaSyTestGeminiKey1234567890' });
    assert.equal(gemini.status, 200);
    const geminiBody = await gemini.json() as any;
    assert.equal(geminiBody.model, 'gemini-2.5-flash');
    assert.ok(geminiBody.models.every((m: any) => !/pro/i.test(m.id)));
    const publicStatus = await (await request('/llm/status')).text();
    assert.doesNotMatch(publicStatus, /sk-ant-test-key|AIzaSyTestGeminiKey/);
    const rows = db.prepare('SELECT provider,encrypted_config FROM llm_connectors WHERE user_id=? ORDER BY provider').all(user.id) as any[];
    assert.equal(rows.length, 2);
    const { decryptConnector } = await import('../../server/src/connector-crypto.js');
    for (const r of rows) {
      assert.doesNotMatch(r.encrypted_config, /sk-ant-test-key|AIzaSyTestGeminiKey/);
      const stored = decryptConnector<{ apiKey: string }>(r.encrypted_config);
      assert.match(stored.apiKey, r.provider === 'claude' ? /sk-ant-test-key/ : /AIzaSyTestGeminiKey/);
    }
    const { resolveModelProvider, setTestModel } = await import('../../server/src/providers/model.js');
    setTestModel(undefined);
    assert.equal((await request('/privacy', 'PATCH', { showPaidProviders: true })).status, 200);
    const b = await bot('Claude Bot');
    assert.equal((await request(`/bots/${b.id}`, 'PATCH', { llmProvider: 'claude', llmModel: 'claude-sonnet-4-5' })).status, 200);
    const routed = resolveModelProvider(user.id, db.prepare('SELECT * FROM bots WHERE id=?').get(b.id) as any);
    assert.equal(routed.provider.name, 'claude');
    assert.equal(routed.didFallback, false);
    assert.equal(routed.model, 'claude-sonnet-4-5');
    assert.equal((await request('/llm/claude', 'DELETE')).status, 200);
    const fallback = resolveModelProvider(user.id, db.prepare('SELECT * FROM bots WHERE id=?').get(b.id) as any);
    assert.equal(fallback.provider.name, 'codex');
    assert.equal(fallback.didFallback, true);
    assert.match(fallback.fallbackMessage ?? '', /not connected/i);
  } finally {
    await request('/privacy', 'PATCH', { showPaidProviders: false });
    globalThis.fetch = original;
  }
});

test('custom OpenAI-compatible key: validated URL, encrypted at rest, default + per-bot routing, disconnect', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const href = String(url);
    if (href === 'https://1.1.1.1/openai/v1/models') return new Response(JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile' }] }), { status: 200 });
    if (href === 'https://1.1.1.1/openai/v1/chat/completions') return new Response(JSON.stringify({ choices: [{ message: { content: 'O' } }] }), { status: 200 });
    return new Response('not mocked', { status: 404 });
  }) as typeof fetch;
  try {
    const key = 'gsk_customTestKey_abcdef123456';
    const internal = await request('/llm/custom/connect', 'POST', { apiKey: key, baseUrl: 'https://169.254.169.254/v1', model: 'x' });
    assert.equal(internal.status, 400);
    assert.match(((await internal.json()) as any).error, /blocked/i);
    const plain = await request('/llm/custom/connect', 'POST', { apiKey: key, baseUrl: 'http://api.example.com/v1', model: 'x' });
    assert.equal(plain.status, 400);
    assert.equal((await request('/llm/default', 'PUT', { provider: 'custom' })).status, 409);
    const saved = await request('/llm/custom/connect', 'POST', { apiKey: key, baseUrl: 'https://1.1.1.1/openai/v1/', model: 'llama-3.3-70b-versatile', displayName: 'Groq' });
    assert.equal(saved.status, 200);
    const body = await saved.json() as any;
    assert.equal(body.connected, true);
    assert.equal(body.baseUrl, 'https://1.1.1.1/openai/v1');
    assert.equal(body.displayName, 'Groq');
    assert.doesNotMatch(JSON.stringify(body), /gsk_customTestKey/);
    const statusText = await (await request('/llm/status')).text();
    assert.doesNotMatch(statusText, /gsk_customTestKey/);
    assert.match(statusText, /api\.groq\.com\/openai\/v1/);
    const r = db.prepare("SELECT encrypted_config FROM llm_connectors WHERE user_id=? AND provider='custom'").get(user.id) as any;
    assert.doesNotMatch(r.encrypted_config, /gsk_customTestKey/);
    const { decryptConnector } = await import('../../server/src/connector-crypto.js');
    assert.equal(decryptConnector<{ apiKey: string }>(r.encrypted_config).apiKey, key);
    // Changing the endpoint without re-entering the key is refused, so the stored key can't be sent to a new host.
    assert.equal((await request('/llm/custom/connect', 'POST', { baseUrl: 'https://8.8.8.8/v1', model: 'x' })).status, 400);
    assert.equal((await request('/llm/custom/test', 'POST', {})).status, 200);
    assert.equal((await request('/llm/default', 'PUT', { provider: 'custom' })).status, 200);
    const { resolveModelProvider, setTestModel } = await import('../../server/src/providers/model.js');
    setTestModel(undefined);
    const b = await bot('Custom Bot');
    const viaDefault = resolveModelProvider(user.id, db.prepare('SELECT * FROM bots WHERE id=?').get(b.id) as any);
    assert.equal(viaDefault.provider.name, 'custom');
    assert.equal(viaDefault.source, 'custom');
    assert.equal((await request(`/bots/${b.id}`, 'PATCH', { llmProvider: 'custom', llmModel: 'llama-3.3-70b-versatile' })).status, 200);
    const routed = resolveModelProvider(user.id, db.prepare('SELECT * FROM bots WHERE id=?').get(b.id) as any);
    assert.equal(routed.provider.name, 'custom');
    assert.equal(routed.model, 'llama-3.3-70b-versatile');
    assert.equal((await request('/llm/custom', 'DELETE')).status, 200);
    const after = await (await request('/llm/status')).json() as any;
    assert.equal(after.custom.connected, false);
    assert.equal(after.defaultProvider, 'chatgpt');
    const fallback = resolveModelProvider(user.id, db.prepare('SELECT * FROM bots WHERE id=?').get(b.id) as any);
    assert.equal(fallback.didFallback, true);
  } finally {
    globalThis.fetch = original;
  }
});


test('Google OAuth (PKCE + state) connects Gmail and Calendar, encrypts tokens, and routes mail/calendar tools', async () => {
  const original = globalThis.fetch;
  const { createHash } = await import('node:crypto');
  const calls: { url: string; method: string; body: string; auth?: string }[] = [];
  let challenge = '';
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const body = init?.body instanceof URLSearchParams ? init.body.toString() : String(init?.body ?? '');
    calls.push({ url: href, method: init?.method ?? 'GET', body, auth: (init?.headers as any)?.authorization });
    if (href === 'https://oauth2.googleapis.com/token') {
      const p = new URLSearchParams(body);
      if (p.get('grant_type') === 'authorization_code') {
        assert.equal(createHash('sha256').update(p.get('code_verifier')!).digest('base64url'), challenge);
        assert.equal(p.get('code'), 'auth-code-1');
        assert.equal(p.get('redirect_uri'), 'http://localhost:5173/api/google/oauth/callback');
        return new Response(JSON.stringify({ access_token: 'ya29.access-AAA', refresh_token: '1//refresh-SECRET-RT', expires_in: 3600, scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar.events' }), { status: 200 });
      }
      return new Response(JSON.stringify({ access_token: 'ya29.access-BBB', expires_in: 3600 }), { status: 200 });
    }
    if (href.startsWith('https://openidconnect.googleapis.com/v1/userinfo')) return new Response(JSON.stringify({ email: 'you@example.com' }), { status: 200 });
    if (href.includes('/gmail/v1/users/me/messages?')) return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), { status: 200 });
    if (href.includes('/gmail/v1/users/me/messages/m1')) return new Response(JSON.stringify({ id: 'm1', internalDate: '1700000000000', labelIds: ['INBOX', 'UNREAD'], snippet: 'Hi', payload: { headers: [{ name: 'Subject', value: 'Internship' }, { name: 'From', value: 'hr@example.com' }] } }), { status: 200 });
    if (href.endsWith('/gmail/v1/users/me/drafts')) return new Response(JSON.stringify({ id: 'gd-1' }), { status: 200 });
    if (href.endsWith('/gmail/v1/users/me/drafts/send')) return new Response(JSON.stringify({ id: 'sent-1' }), { status: 200 });
    if (href.includes('/calendar/v3/calendars/primary/events?')) return new Response(JSON.stringify({ items: [{ id: 'e1', summary: 'Cours de psycho', start: { dateTime: new Date(Date.now() + 3600_000).toISOString() }, end: { dateTime: new Date(Date.now() + 7200_000).toISOString() } }] }), { status: 200 });
    if (href.endsWith('/calendar/v3/calendars/primary/events')) return new Response(JSON.stringify({ id: 'new1', htmlLink: 'https://calendar.google.com/x' }), { status: 200 });
    if (href.startsWith('https://oauth2.googleapis.com/revoke')) return new Response('{}', { status: 200 });
    return new Response('not mocked', { status: 404 });
  }) as typeof fetch;
  try {
    assert.equal((await request('/google/status', 'GET', undefined, '')).status, 401);
    const before = await (await request('/google/status')).json() as any;
    assert.equal(before.connected, false);
    assert.equal(before.redirectUri, 'http://localhost:5173/api/google/oauth/callback');
    assert.equal((await request('/google/oauth/start', 'POST')).status, 400);
    assert.equal((await request('/google/client', 'PUT', { clientId: 'nope', clientSecret: 'GOCSPX-secret-value' })).status, 400);
    const saved = await request('/google/client', 'PUT', { clientId: '1234-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-client-SECRET-xyz' });
    assert.equal(saved.status, 200);
    const savedText = await saved.text();
    assert.doesNotMatch(savedText, /GOCSPX-client-SECRET/);
    const started = await (await request('/google/oauth/start', 'POST')).json() as any;
    const authUrl = new URL(started.url);
    assert.equal(authUrl.origin + authUrl.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(authUrl.searchParams.get('access_type'), 'offline');
    assert.equal(authUrl.searchParams.get('prompt'), 'select_account consent');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.match(authUrl.searchParams.get('scope')!, /gmail\.readonly.*gmail\.compose.*gmail\.send.*calendar\.events/);
    challenge = authUrl.searchParams.get('code_challenge')!;
    const state = authUrl.searchParams.get('state')!;
    // Bad state is refused; the callback needs no session cookie (state is the proof).
    assert.equal((await request(`/google/oauth/callback?state=forged&code=x`, 'GET', undefined, '')).status, 400);
    const cb = await request(`/google/oauth/callback?state=${state}&code=auth-code-1`, 'GET', undefined, '');
    assert.equal(cb.status, 200);
    assert.match(await cb.text(), /Google connected/);
    assert.equal((await request(`/google/oauth/callback?state=${state}&code=auth-code-1`, 'GET', undefined, '')).status, 400, 'state is single-use');
    const status = await (await request('/google/status')).json() as any;
    assert.equal(status.connected, true);
    assert.equal(status.email, 'you@example.com');
    assert.equal(status.gmail, true);
    assert.equal(status.calendar, true);
    assert.doesNotMatch(JSON.stringify(status), /refresh-SECRET|ya29|GOCSPX/);
    const r = db.prepare('SELECT * FROM google_oauth WHERE user_id=?').get(user.id) as any;
    assert.doesNotMatch(r.encrypted_tokens + r.encrypted_client, /refresh-SECRET|GOCSPX/);
    const { readRecentEmail, searchEmail, createEmailDraft, sendEmailDraft, agendaForUser, connectorStatus } = await import('../../server/src/connectors.js');
    assert.equal(connectorStatus(user.id).google.connected, true);
    const recent = await readRecentEmail(user.id, 5);
    assert.equal(recent[0].subject, 'Internship');
    assert.equal(recent[0].unread, true);
    assert.equal((await searchEmail(user.id, 'from:hr@example.com'))[0].from, 'hr@example.com');
    assert.ok(calls.some((c) => c.url.includes('q=from%3Ahr%40example.com')));
    assert.ok(calls.filter((c) => c.url.includes('gmail.googleapis.com')).every((c) => c.auth === 'Bearer ya29.access-AAA'));
    const draft = await createEmailDraft(user.id, primary.id, 'hr@example.com', 'Candidature stage', 'Bonjour,\nVoici ma candidature.');
    assert.equal(draft.savedIn, 'Gmail drafts');
    const draftCall = calls.find((c) => c.url.endsWith('/drafts'))!;
    const raw = Buffer.from(JSON.parse(draftCall.body).message.raw, 'base64url').toString('utf8');
    assert.match(raw, /To: hr@example\.com/);
    assert.match(raw, /From: you@example\.com/);
    const sent = await sendEmailDraft(user.id, draft.id);
    assert.equal(sent.via, 'gmail');
    assert.equal(JSON.parse(calls.find((c) => c.url.endsWith('/drafts/send'))!.body).id, 'gd-1');
    const agenda = await agendaForUser(user.id, 7);
    assert.ok(agenda.some((e) => e.title === 'Cours de psycho'));
    // Sending stays behind an approval card.
    assert.equal(policyFor(user.id, 'send_email', {}).decision, 'ask');
    const disconnected = await (await request('/google', 'DELETE')).json() as any;
    assert.equal(disconnected.connected, false);
    assert.ok(calls.some((c) => c.url.startsWith('https://oauth2.googleapis.com/revoke') && c.body.includes('refresh-SECRET-RT')));
    await assert.rejects(readRecentEmail(user.id, 5), /turned off|not connected/i);
  } finally {
    globalThis.fetch = original;
  }
});

test('memory e2e: vault files mirror SQLite, recall survives a new chat, bots are isolated, idle consolidation learns without "remember", toggle off stops storing', async () => {
  setTestModel({name:'simulated-test-provider',stream(req){return handler(req);}});
  const { vaultRoot } = await import('../../server/src/agent/vault.js');
  const { consolidateBot, botsDueForConsolidation } = await import('../../server/src/agent/memory.js');
  const a = await bot('Memo A'); const other = await bot('Memo B');
  const dir = path.join(vaultRoot(user.id), a.id);
  // Chat 1: explicit remember.
  let n = 0;
  handler = async function*(){ yield ++n === 1 ? output('', [call('remember', { text: 'Prefers replies in French and short bullet points' })]) : output('Noted.'); };
  await finished(enqueue(a.id, { type: 'user', text: 'Remember I prefer replies in French and short bullet points' })!);
  const mems = (await (await request(`/bots/${a.id}/memories`)).json() as any).memories;
  assert.equal(mems.length, 1);
  const files = fs.readdirSync(path.join(dir, 'memories'));
  assert.equal(files.length, 1);
  assert.ok(files[0].startsWith(mems[0].id));
  assert.match(fs.readFileSync(path.join(dir, 'memories', files[0]), 'utf8'), /Prefers replies in French and short bullet points/);
  assert.match(fs.readFileSync(path.join(dir, 'preferences.md'), 'utf8'), /Prefers replies in French/);
  // Chat 2 (new conversation): the preference is in the prompt for this bot, not for the other one.
  assert.equal((await request(`/bots/${a.id}/fresh`, 'POST')).status, 200);
  let prompt = '';
  handler = async function*(req){ prompt = JSON.stringify(req.input); yield output('En français, en puces courtes.'); };
  await finished(enqueue(a.id, { type: 'user', text: 'How do I like replies?' })!);
  assert.match(prompt, /Prefers replies in French and short bullet points/);
  await finished(enqueue(other.id, { type: 'user', text: 'How do I like replies?' })!);
  assert.doesNotMatch(prompt, /Prefers replies in French/);
  assert.equal(fs.existsSync(path.join(vaultRoot(user.id), other.id, 'memories')) ? fs.readdirSync(path.join(vaultRoot(user.id), other.id, 'memories')).length : 0, 0);
  // Edit / delete from the Memory tab updates the vault.
  await request(`/memories/${mems[0].id}`, 'PATCH', { text: 'Prefers replies in French, as short bullet points' });
  const edited = fs.readdirSync(path.join(dir, 'memories'));
  assert.equal(edited.length, 1);
  assert.match(fs.readFileSync(path.join(dir, 'memories', edited[0]), 'utf8'), /as short bullet points/);
  await request(`/memories/${mems[0].id}`, 'DELETE');
  assert.equal(fs.readdirSync(path.join(dir, 'memories')).length, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'preferences.md'), 'utf8'), /French/);
  // French-worded preferences also land in preferences.md.
  assert.equal((await request(`/bots/${a.id}/memories`, 'POST', { text: 'L’utilisateur préfère les réponses en français et en puces courtes.' })).status, 200);
  assert.match(fs.readFileSync(path.join(dir, 'preferences.md'), 'utf8'), /préfère les réponses en français/);
  const frId = (db.prepare('SELECT id FROM memories WHERE bot_id=?').get(a.id) as any).id;
  assert.equal((await request(`/memories/${frId}`, 'DELETE')).status, 200);
  assert.equal(fs.readdirSync(path.join(dir, 'memories')).length, 0);
  // Idle consolidation extracts a preference that was never phrased as "remember", and writes a daily note.
  handler = async function*(){ yield output('Bien sûr.'); };
  assert.equal((await request(`/bots/${a.id}/messages`, 'POST', { text: 'From now on I always want my weekly plan on Sunday evening.' })).status, 200);
  await finished(activeJob(a.id)!.id);
  assert.ok(botsDueForConsolidation(0).some((d) => d.botId === a.id));
  handler = async function*(req){
    const sys = JSON.stringify(req.input[0]);
    if (sys.includes('long-term memory')) yield output('{"memories":[{"text":"Wants the weekly plan every Sunday evening."}]}');
    else yield output('# Weekly planning\n- Wants the weekly plan on Sunday evening');
  };
  const result = await consolidateBot(a.id);
  assert.deepEqual(result.added, ['Wants the weekly plan every Sunday evening.']);
  const learned = db.prepare("SELECT * FROM memories WHERE bot_id=? AND source='learned'").all(a.id) as any[];
  assert.equal(learned.length, 1);
  assert.equal(fs.readdirSync(path.join(dir, 'memories')).length, 1);
  assert.ok(fs.readdirSync(path.join(dir, 'daily')).some((f) => f.endsWith('.md')));
  assert.equal((db.prepare('SELECT COUNT(*) n FROM chat_summaries WHERE bot_id=?').get(a.id) as any).n, 1);
  // Memory off: remember is refused, consolidation and the prompt skip memory.
  assert.equal((await request(`/privacy/bots/${a.id}/memory`, 'PATCH', { enabled: false })).status, 200);
  n = 0;
  handler = async function*(req){ prompt = JSON.stringify(req.input); yield ++n === 1 ? output('', [call('remember', { text: 'Likes green tea' })]) : output('ok'); };
  await finished(enqueue(a.id, { type: 'user', text: 'Remember I like green tea' })!);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM memories WHERE bot_id=?').get(a.id) as any).n, 1);
  assert.doesNotMatch(prompt, /weekly plan every Sunday/);
  assert.deepEqual((await consolidateBot(a.id)).added, []);
  // A message typed while memory is off is never learned, even after memory is switched back on.
  handler = async function*(){ yield output('ok'); };
  assert.equal((await request(`/bots/${a.id}/messages`, 'POST', { text: 'I really like green tea.' })).status, 200);
  await finished(activeJob(a.id)!.id);
  assert.equal((await request(`/privacy/bots/${a.id}/memory`, 'PATCH', { enabled: true })).status, 200);
  const proposeAll = async function*(req: any){
    const sys = JSON.stringify(req.input[0]);
    if (sys.includes('long-term memory')) yield output('{"memories":[{"text":"Likes green tea."},{"text":"Prefers espresso in the morning."}]}');
    else yield output('# Day\n- notes');
  };
  handler = proposeAll;
  assert.deepEqual((await consolidateBot(a.id)).added, []);
  // A memory the user deletes is not re-learned from the conversation it came from.
  handler = async function*(){ yield output('ok'); };
  assert.equal((await request(`/bots/${a.id}/messages`, 'POST', { text: 'I prefer espresso in the morning.' })).status, 200);
  await finished(activeJob(a.id)!.id);
  assert.equal((await request(`/bots/${a.id}/memories`, 'POST', { text: 'Prefers espresso in the morning.' })).status, 200);
  const esp = (db.prepare("SELECT id FROM memories WHERE bot_id=? AND text LIKE '%espresso%'").get(a.id) as any).id;
  assert.equal((await request(`/memories/${esp}`, 'DELETE')).status, 200);
  handler = proposeAll;
  assert.deepEqual((await consolidateBot(a.id)).added, []);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM memories WHERE bot_id=? AND (text LIKE '%espresso%' OR text LIKE '%green tea%')").get(a.id) as any).n, 0);
});

test('privacy: per-provider sharing, secret/PII redaction, retention sweep, voice cache, audit log, export and delete are enforced server-side', async () => {
  setTestModel({name:'simulated-test-provider',stream(req){return handler(req);}});
  const { redactText, filterModelInput } = await import('../../server/src/redact.js');
  const { pruneOldChats, modelPrivacy } = await import('../../server/src/privacy-settings.js');
  // Redaction unit checks.
  const r = redactText('key sk-proj-abcdefghijklmnop1234 and AIzaSyA1234567890abcdefghijklmnopqrstu, password: hunter22, card 4111 1111 1111 1111, ts 1731400000000, mail a@b.fr', { secrets: true, pii: false });
  assert.doesNotMatch(r, /sk-proj-abcdef|AIzaSyA123|hunter22|4111 1111/);
  assert.match(r, /1731400000000/);
  assert.match(r, /a@b\.fr/);
  assert.match(redactText('mail a@b.fr tel +33 6 12 34 56 78', { secrets: false, pii: true }), /\[REDACTED EMAIL\].*\[REDACTED PHONE\]/);
  const filtered = filterModelInput([
    { role: 'user', content: 'my token is ghp_abcdefghijklmnopqrstuvwxyz0123456789' },
    { type: 'function_call', call_id: 'c1', name: 'read_email', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: 'Inbox: 3 messages' },
    { type: 'function_call', call_id: 'c2', name: 'recall', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c2', output: 'Prefers tea' },
  ], { secrets: true, pii: false, shareToolResults: false, providerLabel: 'Gemini', withholdTools: ['recall'] });
  assert.doesNotMatch(JSON.stringify(filtered), /ghp_abc|Inbox: 3|Prefers tea/);
  // Defaults: redact secrets on, PII off, everything shared.
  const defaults = await (await request('/privacy')).json() as any;
  assert.equal(defaults.settings.redactSecrets, true);
  assert.equal(defaults.settings.redactPii, false);
  assert.equal(defaults.settings.providerSharing.gemini.memory, true);
  // Turning ChatGPT memory + tool sharing off is enforced on the real model input.
  const b = await bot('Privacy Bot');
  db.prepare("INSERT INTO memories(id,bot_id,text,created_at,source) VALUES ('mem_priv1',?,?,?,'chat')").run(b.id, 'Prefers jasmine tea', now());
  assert.equal((await request('/privacy', 'PATCH', { providerSharing: { chatgpt: { memory: false, toolResults: false } } })).status, 200);
  assert.equal(modelPrivacy(user.id, 'chatgpt').includeMemory, false);
  let seen = '';
  let step = 0;
  handler = async function*(req){ seen = JSON.stringify(req.input); yield ++step === 1 ? output('', [call('recall', { query: 'tea' })]) : output('done'); };
  await finished(enqueue(b.id, { type: 'user', text: 'what tea do I like? my key is sk-ant-abcdefghijklmnopqrstuvwx' })!);
  assert.doesNotMatch(seen, /jasmine/);
  assert.doesNotMatch(seen, /sk-ant-abcdefghij/);
  assert.match(seen, /withheld/);
  // The stored transcript still has what the user typed (redaction only applies on the way out).
  await request('/privacy', 'PATCH', { providerSharing: { chatgpt: { memory: true, toolResults: true } } });
  handler = async function*(req){ seen = JSON.stringify(req.input); yield output('ok'); };
  await finished(enqueue(b.id, { type: 'user', text: 'and now?' })!);
  assert.match(seen, /jasmine/);
  // Tool audit log lists tool actions.
  const audit = await (await request('/privacy/audit')).json() as any;
  assert.ok(audit.entries.some((e: any) => e.tool === 'recall'));
  // Retention: old rows are removed by the sweep.
  db.prepare("UPDATE rows SET created_at=? WHERE bot_id=?").run(now() - 40 * 86_400_000, b.id);
  assert.equal((await request('/privacy', 'PATCH', { chatRetentionDays: 30 })).status, 200);
  assert.ok(pruneOldChats(user.id) > 0);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM rows WHERE bot_id=?').get(b.id) as any).n, 0);
  await request('/privacy', 'PATCH', { chatRetentionDays: null });
  // Voice cache clear.
  const ttsDir = path.join(process.env.FILES_PATH!, 'tts-cache');
  fs.mkdirSync(ttsDir, { recursive: true });
  fs.writeFileSync(path.join(ttsDir, 'x.mp3'), 'audio');
  const cleared = await (await request('/privacy/clear-voice-cache', 'POST')).json() as any;
  assert.ok(cleared.removed >= 1);
  assert.equal(fs.readdirSync(ttsDir).length, 0);
  // Export contains memories and no secrets; vault zip downloads.
  const exp = await request('/privacy/export');
  assert.equal(exp.status, 200);
  const zip = Buffer.from(await exp.arrayBuffer()).toString('latin1');
  assert.match(zip, /jasmine/);
  assert.doesNotMatch(zip, /GOCSPX|refresh-SECRET|gsk_customTestKey/);
  assert.equal((await request('/privacy/vault.zip')).status, 200);
  // Delete all memories clears SQLite and the vault.
  const del = await (await request('/privacy/delete-memories', 'POST')).json() as any;
  assert.ok(del.memories >= 1);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM memories WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').get(user.id) as any).n, 0);
});

test('per-chat model: override is validated, routes that chat, and clearing it falls back to the global default', async () => {
  const original = globalThis.fetch;
  const claudeModels = { data: [{ id: 'claude-sonnet-4-5', display_name: 'Sonnet 4.5' }] };
  const geminiModels = { models: [
    { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash-Lite', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
  ] };
  globalThis.fetch = (async (url: string | URL | Request) => {
    const href = String(url);
    if (href.includes('api.anthropic.com') && href.includes('/models')) return new Response(JSON.stringify(claudeModels), { status: 200 });
    if (href.includes('generativelanguage.googleapis.com') && href.endsWith('/models')) return new Response(JSON.stringify(geminiModels), { status: 200 });
    return new Response('not mocked', { status: 404 });
  }) as typeof fetch;
  const { resolveModelProvider, setTestModel } = await import('../../server/src/providers/model.js');
  const resolveFor = (id: string) => resolveModelProvider(user.id, db.prepare('SELECT * FROM bots WHERE id=?').get(id) as any);
  const getChat = async (id: string) => ((await (await request('/bots')).json() as any).bots as any[]).find((b) => b.id === id);
  try {
    setTestModel(undefined);
    await request('/llm/gemini', 'DELETE');
    await request('/llm/claude', 'DELETE');
    assert.equal((await request('/llm/default', 'PUT', { provider: 'chatgpt' })).status, 200);
    const pinned = await bot('Pinned chat');
    const follower = await bot('Follower chat');
    assert.equal(pinned.resolvedLlm.inherited, true);
    assert.equal(pinned.resolvedLlm.provider, 'chatgpt');

    // Not connected yet → refused; unknown provider → refused; unauthenticated → 401.
    assert.equal((await request(`/bots/${pinned.id}/model`, 'PUT', { provider: 'gemini', model: 'gemini-2.5-flash' })).status, 409);
    assert.equal((await request(`/bots/${pinned.id}/model`, 'PUT', { provider: 'grok' })).status, 400);
    assert.equal((await request(`/bots/${pinned.id}/model`, 'PUT', { provider: 'chatgpt' }, '')).status, 401);
    assert.equal((await request('/bots/nope/model', 'PUT', { provider: 'chatgpt' })).status, 404);

    assert.equal((await request('/llm/gemini/connect', 'POST', { apiKey: 'AIzaSyTestGeminiKey1234567890' })).status, 200);
    // Free tier only: Gemini Pro is rejected for a chat.
    assert.equal((await request(`/bots/${pinned.id}/model`, 'PUT', { provider: 'gemini', model: 'gemini-2.5-pro' })).status, 400);
    const set = await request(`/bots/${pinned.id}/model`, 'PUT', { provider: 'gemini', model: 'models/gemini-2.5-flash-lite' });
    assert.equal(set.status, 200);
    const setBody = await set.json() as any;
    assert.equal(setBody.bot.llmProvider, 'gemini');
    assert.equal(setBody.bot.llmModel, 'gemini-2.5-flash-lite');
    assert.equal(setBody.bot.resolvedLlm.inherited, false);
    assert.equal(setBody.bot.resolvedLlm.provider, 'gemini');
    assert.equal(resolveFor(pinned.id).provider.name, 'gemini');
    assert.equal(resolveFor(pinned.id).model, 'gemini-2.5-flash-lite');
    // The other chat still follows the global default (ChatGPT).
    assert.equal(resolveFor(follower.id).provider.name, 'codex');
    assert.equal((await getChat(follower.id)).resolvedLlm.inherited, true);

    // Changing the global default moves inheriting chats only.
    assert.equal((await request('/llm/default', 'PUT', { provider: 'gemini' })).status, 200);
    assert.equal(resolveFor(follower.id).provider.name, 'gemini');
    assert.equal((await request(`/bots/${pinned.id}/model`, 'PUT', { provider: 'chatgpt' })).status, 200);
    assert.equal(resolveFor(pinned.id).provider.name, 'codex');
    assert.equal((await getChat(pinned.id)).resolvedLlm.inherited, false);

    // Claude is paid: needs a key AND "Show paid providers".
    assert.equal((await request('/llm/claude/connect', 'POST', { apiKey: 'sk-ant-test-key-1234567890abcd' })).status, 200);
    const blocked = await request(`/bots/${pinned.id}/model`, 'PUT', { provider: 'claude', model: 'claude-sonnet-4-5' });
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json() as any).error, /paid/i);
    assert.equal((await request('/privacy', 'PATCH', { showPaidProviders: true })).status, 200);
    assert.equal((await request(`/bots/${pinned.id}/model`, 'PUT', { provider: 'claude', model: 'claude-sonnet-4-5' })).status, 200);
    assert.equal(resolveFor(pinned.id).provider.name, 'claude');
    assert.equal((await request('/privacy', 'PATCH', { showPaidProviders: false })).status, 200);

    // Clearing the override (Default) inherits the global default again.
    const cleared = await (await request(`/bots/${pinned.id}/model`, 'PUT', { provider: '' })).json() as any;
    assert.equal(cleared.bot.llmProvider, '');
    assert.equal(cleared.bot.resolvedLlm.inherited, true);
    assert.equal(cleared.bot.resolvedLlm.provider, 'gemini');
    assert.equal(resolveFor(pinned.id).provider.name, 'gemini');

    // A chat pinned to a provider that is later disconnected falls back to ChatGPT with a notice.
    assert.equal((await request(`/bots/${pinned.id}/model`, 'PUT', { provider: 'gemini', model: 'gemini-2.5-flash' })).status, 200);
    assert.equal((await request('/llm/gemini', 'DELETE')).status, 200);
    const fallback = resolveFor(pinned.id);
    assert.equal(fallback.provider.name, 'codex');
    assert.equal(fallback.didFallback, true);
    assert.equal(resolveFor(follower.id).provider.name, 'codex');
  } finally {
    globalThis.fetch = original;
    await request('/llm/claude', 'DELETE');
    await request('/llm/default', 'PUT', { provider: 'chatgpt' });
    setTestModel({ name: 'simulated-test-provider', stream(req: any) { return handler(req); } });
  }
});
test('per-Bot permission modes: API, policy and real approval flow for always_ask, ask_risky and never_ask',async()=>{
 const b=await bot('Perms');assert.equal(b.permissionMode,'ask_risky');
 assert.equal((await request(`/bots/${b.id}`,'PATCH',{permissionMode:'bogus'})).status,400);
 for(const m of ['always_ask','never_ask','ask_risky']){const r=await request(`/bots/${b.id}`,'PATCH',{permissionMode:m});assert.equal(r.status,200);assert.equal(((await r.json()) as any).bot.permissionMode,m);}
 const listed=((await (await request('/bots')).json()) as any).bots.find((x:any)=>x.id===b.id);assert.equal(listed.permissionMode,'ask_risky');
 const created=((await (await request('/bots','POST',{name:'Careful',permissionMode:'always_ask'})).json()) as any).bot;assert.equal(created.permissionMode,'always_ask');
 // Policy matrix (global defaults: save_file allowed, send_email/shell ask).
 const set=(m:string)=>db.prepare('UPDATE bots SET permission_mode=? WHERE id=?').run(m,b.id);
 set('ask_risky');assert.equal(policyFor(user.id,'save_file',{},b.id).decision,'allow');assert.equal(policyFor(user.id,'send_email',{},b.id).decision,'ask');assert.equal(policyFor(user.id,'read_file',{},b.id).decision,'allow');
 set('always_ask');assert.equal(policyFor(user.id,'save_file',{},b.id).decision,'ask');assert.equal(policyFor(user.id,'send_email',{},b.id).decision,'ask');assert.equal(policyFor(user.id,'read_file',{},b.id).decision,'allow');
 set('never_ask');assert.equal(policyFor(user.id,'send_email',{},b.id).decision,'allow');assert.equal(policyFor(user.id,'shell',{},b.id).decision,'allow');assert.equal(policyFor(user.id,'shell',{},b.id).autoApproved,true);
 // A global "Always allow" does not bypass always_ask; a global "Never allowed" still blocks never_ask.
 db.prepare("INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow')").run(user.id,'create_reminder');
 db.prepare("INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,'blocked')").run(user.id,'computer_drag');
 set('always_ask');assert.equal(policyFor(user.id,'create_reminder',{},b.id).decision,'ask');
 set('never_ask');assert.equal(policyFor(user.id,'computer_drag',{},b.id).decision,'block');
 db.prepare("DELETE FROM policies WHERE user_id=? AND tool IN ('create_reminder','computer_drag')").run(user.id);
 // Real job flow with a stubbed shell tool.
 const original=toolMap.get('shell')!;let writes=0;toolMap.set('shell',{...original,impl:async()=>{writes++;return {output:'ran',summary:'Ran a command'};}});
 const run=async(m:string)=>{set(m);let n=0;handler=async function*(){yield ++n===1?output('',[call('shell',{command:'echo hi'})]):output('Done.');};const id=enqueue(b.id,{type:'user',text:`run in ${m}`})!;return {id,job:await finished(id)};};
 const never=await run('never_ask');assert.equal(never.job.state,'completed');assert.equal(writes,1);
 assert.equal((db.prepare("SELECT COUNT(*) n FROM approvals WHERE bot_id=?").get(b.id) as any).n,0);
 assert.match((db.prepare("SELECT summary FROM tool_audit WHERE bot_id=? AND tool='shell' ORDER BY created_at DESC LIMIT 1").get(b.id) as any).summary,/ran without asking \(Never ask\)/);
 const risky=await run('ask_risky');assert.equal(risky.job.state,'waiting_approval');assert.equal(writes,1);
 const a=db.prepare("SELECT * FROM approvals WHERE bot_id=? AND status='pending'").get(b.id) as any;resolveApproval(user.id,a.id,'deny');assert.equal((await finished(risky.id)).state,'completed');assert.equal(writes,1);
 // always_ask asks even for save_file, which ask_risky runs directly.
 set('always_ask');let n=0;handler=async function*(){yield ++n===1?output('',[call('save_file',{filename:'careful.txt',content:'x'})]):output('Saved.');};
 const careful=enqueue(b.id,{type:'user',text:'save a file'})!;assert.equal((await finished(careful)).state,'waiting_approval');assert.equal(fs.existsSync(path.join(temp,'files',b.id,'careful.txt')),false);
 const a2=db.prepare("SELECT * FROM approvals WHERE bot_id=? AND status='pending'").get(b.id) as any;assert.equal(a2.tool,'save_file');resolveApproval(user.id,a2.id,'allow');assert.equal((await finished(careful)).state,'completed');assert.equal(fs.existsSync(path.join(temp,'files',b.id,'careful.txt')),true);
 toolMap.set('shell',original);set('ask_risky');
});

test('multi-step tool turn sticks to the fallback model and emits only one Switched-to notice', async () => {
  const originalFetch = globalThis.fetch;
  let primaryCalls = 0;
  let backupCalls = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const auth = String((init?.headers as Record<string, string>)?.authorization ?? (init?.headers as Record<string, string>)?.Authorization ?? '');
    if (href.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'test-model' }] }), { status: 200 });
    }
    if (href.endsWith('/chat/completions')) {
      if (auth === 'Bearer key-primary-limit-12345') {
        primaryCalls++;
        return new Response(JSON.stringify({ error: { message: 'Rate limit reached for requests' } }), { status: 429 });
      }
      if (auth === 'Bearer key-backup-ok-12345') {
        backupCalls++;
        const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
        if (backupCalls <= 2) {
          return new Response(
            sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${backupCalls}`, function: { name: 'list_files', arguments: '{}' } }] } }] }) + 'data: [DONE]\n\n',
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        return new Response(
          sse({ choices: [{ delta: { content: 'Completed across three steps on backup.' } }] }) + 'data: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
    }
    return new Response('not mocked', { status: 404 });
  }) as typeof fetch;

  const accounts = await import('../../server/src/providers/accounts.js');
  const primaryAcc = await accounts.createAccount(user.id, { provider: 'custom', label: 'Primary Custom', apiKey: 'key-primary-limit-12345', baseUrl: 'https://1.1.1.1/v1' });
  const backupAcc = await accounts.createAccount(user.id, { provider: 'custom', label: 'Backup Custom', apiKey: 'key-backup-ok-12345', baseUrl: 'https://1.1.1.1/v1' });
  const b = await bot('Sticky Fallback Bot');
  db.prepare('UPDATE bots SET llm_provider=?, llm_model=?, llm_account_id=? WHERE id=?').run('custom', 'test-model', primaryAcc.id, b.id);
  db.prepare('INSERT INTO bot_model_fallbacks(bot_id, priority, account_id, model) VALUES (?, 1, ?, ?)').run(b.id, backupAcc.id, 'test-model');

  try {
    setTestModel(undefined);
    primaryCalls = 0;
    backupCalls = 0;
    const jobId = enqueue(b.id, { type: 'user', text: 'Check files twice then answer' })!;
    const done = await finished(jobId);
    assert.equal(done.state, 'completed');
    assert.equal(primaryCalls, 1, 'rate-limited primary model should only be tried once on step 1');
    assert.equal(backupCalls, 3, 'backup model should handle step 1 recovery plus steps 2 and 3 directly');
    const switchNotices = listRows(b.id).filter((r) => r.body.type === 'notice' && String((r.body as any).text).startsWith('Switched to'));
    assert.equal(switchNotices.length, 1, 'only one Switched-to notice should be posted for the turn');
  } finally {
    globalThis.fetch = originalFetch;
    setTestModel({ name: 'simulated-test-provider', stream(req: any) { return handler(req); } });
  }
});

test('per-Bot Mac Control access defaults to allowed on new Bots and can be toggled off and on', async () => {
  const { functionSchemas } = await import('../../server/src/agent/tools.js');
  const created = await bot('Mac Control Bot');
  assert.equal(created.macControl, true, 'newly created Bot should allow Mac Control by default');
  assert.ok(functionSchemas(created.id).some((t) => t.name === 'mac_background_launch'));
  assert.notEqual(policyFor(user.id, 'mac_status', {}, created.id).decision, 'block');

  const offRes = await request(`/bots/${created.id}`, 'PATCH', { macControl: false });
  assert.equal(offRes.status, 200);
  const offBot = (await offRes.json() as any).bot;
  assert.equal(offBot.macControl, false);
  assert.equal(functionSchemas(created.id).some((t) => t.name.startsWith('mac_')), false);
  assert.equal(policyFor(user.id, 'mac_status', {}, created.id).decision, 'block');
  assert.equal(policyFor(user.id, 'mac_background_launch', {}, created.id).decision, 'block');
  await assert.rejects(
    () => toolMap.get('mac_status')!.impl({}, { userId: user.id, botId: created.id, depth: 0, enqueueBotMessage: () => {} }),
    /Mac Control is disabled for this Bot/,
  );

  const onRes = await request(`/bots/${created.id}`, 'PATCH', { macControl: true });
  assert.equal(onRes.status, 200);
  const onBot = (await onRes.json() as any).bot;
  assert.equal(onBot.macControl, true);
  assert.ok(functionSchemas(created.id).some((t) => t.name === 'mac_background_launch'));
  assert.equal(policyFor(user.id, 'mac_status', {}, created.id).decision, 'allow');
});
