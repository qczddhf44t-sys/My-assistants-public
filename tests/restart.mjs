// Real HTTP server/process restart with disabled model services. No simulated AI success.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'assistant-restart-'));const base='http://127.0.0.1:18788';let server;
const env={...process.env,PORT:'18788',HOST:'127.0.0.1',APP_URL:base,SERVER_URL:base,DB_PATH:path.join(dir,'app.db'),FILES_PATH:path.join(dir,'files'),ASSISTANT_CODEX_HOME:path.join(dir,'codex'),SESSION_SECRET:'restart-test-only-secret',OWNER_PASSWORD:'restart-test-owner-password',DEV_LOGIN:'1',MODEL_PROVIDER:'grok',ENABLE_PAID_PROVIDERS:'0',COMPUTER_PROVIDER:'disabled'};
async function start(){server=spawn(process.execPath,['server/dist/index.js'],{env,stdio:['ignore','pipe','pipe']});server.stdout.on('data',()=>{});server.stderr.on('data',()=>{});for(let i=0;i<100;i++){try{if((await fetch(base+'/api/health')).ok)return;}catch{}await new Promise(r=>setTimeout(r,50));}throw new Error('Test server did not start');}
async function login(){const r=await fetch(base+'/api/auth/dev',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'owner@assistant.local'})});assert.equal(r.status,200);return r.headers.get('set-cookie').split(';')[0];}
async function req(cookie,p,method='GET',body){const r=await fetch(base+'/api'+p,{method,headers:{cookie,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});assert.equal(r.ok,true,await r.clone().text());return r.json();}
async function stop(){if(server){server.kill('SIGKILL');await new Promise(r=>server.once('exit',r));server=undefined;}}
try{
 await start();const a=await login();const b=await login();const bot=(await req(a,'/bots')).bots[0];
 await req(a,`/bots/${bot.id}/memories`,'POST',{text:'Restart verification preference'});
 await req(a,`/bots/${bot.id}/messages`,'POST',{text:'Persist this task and conversation through restart'});
 let job;for(let i=0;i<80;i++){job=(await req(a,'/jobs')).jobs[0];if(job?.state==='waiting_input')break;await new Promise(r=>setTimeout(r,40));}assert.equal(job.state,'waiting_input');assert.match(job.error,/disabled/);
 fs.mkdirSync(path.join(dir,'files',bot.id),{recursive:true});fs.writeFileSync(path.join(dir,'files',bot.id,'restart.txt'),'Persistent file fixture');
 const before=await req(a,`/bots/${bot.id}/rows`);await stop();await start();
 const persisted=(await req(a,'/jobs')).jobs[0];assert.equal(persisted.id,job.id);assert.equal(persisted.state,'waiting_input');assert.deepEqual(await req(a,`/bots/${bot.id}/rows`),before);assert.deepEqual(await req(b,`/bots/${bot.id}/rows`),before);
 assert.equal((await req(a,`/bots/${bot.id}/memories`)).memories[0].text,'Restart verification preference');
 const file=await fetch(base+`/api/bots/${bot.id}/artifacts/restart.txt`,{headers:{cookie:a}});assert.equal(await file.text(),'Persistent file fixture');
 const denied=await fetch(base+'/api/jobs');assert.equal(denied.status,401);
 const csrf=await fetch(base+'/api/auth/dev',{method:'POST',headers:{Origin:'https://evil.example','Content-Type':'application/json'},body:JSON.stringify({email:'intruder@example.org'})});assert.equal(csrf.status,403);
 console.log(JSON.stringify({serverRestart:'passed (SIGKILL, fresh process)',jobs:'persisted',history:'persisted',memories:'persisted',files:'persisted and downloaded',sessions:'two independent sessions retained the same history',authentication:'unauthenticated denied',crossSiteWrites:'denied',modelServices:'disabled; no AI completion claimed'},null,2));
}finally{await stop();fs.rmSync(dir,{recursive:true,force:true});}
