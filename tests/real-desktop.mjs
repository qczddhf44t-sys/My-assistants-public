// Real desktop smoke test. No model calls, messages or paid services.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WebSocket } from 'ws';
import { desktopRequest, withComputerContext } from '../server/dist/providers/computer.js';
import { readWeb } from '../server/dist/read-web.js';
import { codex } from '../server/dist/providers/codex.js';
const base=process.env.TEST_APP_URL ?? 'http://localhost:8787';
const auth=await fetch(base+'/api/auth/dev',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'owner@assistant.local'})});assert.equal(auth.status,200);const cookie=auth.headers.get('set-cookie').split(';')[0];
async function api(p,method='GET',body){const r=await fetch(base+'/api'+p,{method,headers:{cookie,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});assert.equal(r.ok,true,await r.clone().text());return r.json();}
const existing=(await api('/bots')).bots.filter(b=>b.name==='Desktop verification');
const bot=existing[0] ?? (await api('/bots','POST',{name:'Desktop verification',label:'Local verification only'})).bot;
for(const extra of existing.slice(1))await api('/bots/'+extra.id,'DELETE');
const health=await desktopRequest(bot.id,'health');assert.equal(health.ok,true);
await desktopRequest(bot.id,'ensure');await desktopRequest(bot.id,'reset');await desktopRequest(bot.id,'ensure');await desktopRequest(bot.id,'browser',{url:'https://example.com'});
let title;
for(let i=0;i<30;i++){title=await desktopRequest(bot.id,'shell',{command:'xdotool search --onlyvisible --class chromium getwindowname %@',timeout:3});if(/Example Domain/.test(title.output))break;await new Promise(r=>setTimeout(r,300));}
assert.match(title.output,/Example Domain/,'The real browser must show the expected public page');
const shot=await desktopRequest(bot.id,'screenshot');assert.equal(shot.width,1280);assert.equal(shot.height,800);fs.mkdirSync('tests/out',{recursive:true});fs.writeFileSync('tests/out/real-desktop.jpg',Buffer.from(shot.image,'base64'));
for (const [action,args] of [['click',{x:400,y:300}],['move',{x:450,y:300}],['key',{key:'ctrl+l'}],['type',{text:'https://example.com'}],['key',{key:'Return'}],['scroll',{x:640,y:500,direction:'down',amount:2}],['drag',{start_x:100,start_y:100,end_x:150,end_y:110}]])assert.equal((await desktopRequest(bot.id,action,args)).ok,true);
const shell=await desktopRequest(bot.id,'shell',{command:'printf "desktop-command-ok"; uname -m',timeout:5});assert.equal(shell.exit_code,0);assert.match(shell.output,/desktop-command-ok/);
// The desktop worker environment never inherits its controller token.
const secrets=await desktopRequest(bot.id,'shell',{command:'test -z "$DESKTOP_TOKEN" && test -z "$OPENAI_API_KEY" && echo isolated',timeout:5});assert.match(secrets.output,/isolated/);
const transferName=`transfer-${Date.now()}.txt`;
await api(`/bots/${bot.id}/desktop/upload`,'POST',{name:transferName,base64:Buffer.from('Real file transfer fixture').toString('base64')});
const transferred=await api(`/bots/${bot.id}/desktop/download`,'POST',{path:transferName});
const download=await fetch(base+transferred.url,{headers:{cookie}});assert.equal(await download.text(),'Real file transfer fixture');
await assert.rejects(()=>desktopRequest(bot.id,'read_file',{path:'../outside.txt'}));
const ctrl=new AbortController();const start=Date.now();const cancelled=withComputerContext('real-cancel-smoke',ctrl.signal,()=>desktopRequest(bot.id,'shell',{command:'sleep 60; touch should-not-exist',timeout:65}));setTimeout(()=>ctrl.abort(),200);await assert.rejects(()=>cancelled);assert.ok(Date.now()-start<6000);const absent=await desktopRequest(bot.id,'shell',{command:'test ! -e should-not-exist && echo cancelled',timeout:5});assert.match(absent.output,/cancelled/);
const view=await new Promise((resolve,reject)=>{const ws=new WebSocket(`ws://localhost:8787/api/bots/${bot.id}/screen?mode=watch`,['binary'],{headers:{Cookie:cookie,Origin:base}});const t=setTimeout(()=>{ws.terminate();reject(new Error('VNC relay timeout'));},8000);ws.on('message',b=>{if(b.toString().startsWith('RFB')){clearTimeout(t);ws.close();resolve(true);}});ws.on('error',reject);});assert.equal(view,true);
const denied=await new Promise(resolve=>{const ws=new WebSocket(`ws://localhost:8787/api/bots/${bot.id}/screen?mode=watch`,{headers:{Origin:base}});ws.on('unexpected-response',(_r,res)=>{res.resume();ws.terminate();resolve(res.statusCode);});ws.on('error',()=>{});});assert.equal(denied,401);
let source;try{const r=await readWeb('https://example.com');assert.match(r.text,/Example Domain/);source={status:'passed',url:r.url};}catch(e){source={status:'blocked',reason:e.message};}
let ai;try{const r=await codex.status();ai={status:r.account?'connected':'blocked',reason:r.account?'Account connected':'Fresh app-owned Codex login required',models:(r.models??[]).map(m=>m.model)};}catch(e){ai={status:'blocked',reason:e.message};}finally{codex.close();}
const result={testedAt:new Date().toISOString(),desktop:{status:'passed',architecture:health.architecture,screenshot:'tests/out/real-desktop.jpg',browser:true,keyboard:true,mouse:true,terminal:true,fileTransfer:true,visiblePageTitle:title.output.trim(),cancellation:true,authenticatedViewer:true,unauthenticatedViewerDenied:true},publicSourceReader:source,realAI:ai};fs.writeFileSync('tests/out/real-desktop-result.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
