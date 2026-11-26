import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { downloadFile } from '../../web/src/lib/download.js';
// HTTP/DOM contract fixtures. Browser saves are tested separately with synthetic archives.
const originalFetch=globalThis.fetch,originalTimer=globalThis.setTimeout;
const locationDescriptor=Object.getOwnPropertyDescriptor(globalThis,'location');
const documentDescriptor=Object.getOwnPropertyDescriptor(globalThis,'document');
const made: {href:string;download:string;clicked:boolean;removed:boolean}[]=[];
let calls: {url:string;options?:RequestInit}[]=[];
Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'https://assistant.test/',origin:'https://assistant.test'}});
Object.defineProperty(globalThis,'document',{configurable:true,value:{body:{appendChild:()=>{}},createElement:()=>{const item={href:'',download:'',clicked:false,removed:false,click(){this.clicked=true;},remove(){this.removed=true;}};made.push(item);return item;}}});
globalThis.setTimeout=((fn:()=>void)=>{fn();return 0;}) as any;
function reply(body:BodyInit|null,status=200,headers:Record<string,string>={}) {
 calls=[];made.length=0;globalThis.fetch=(async(url:unknown,options?:RequestInit)=>{calls.push({url:String(url),options});return new Response(body,{status,headers});}) as typeof fetch;
}
after(()=>{globalThis.fetch=originalFetch;globalThis.setTimeout=originalTimer;if(locationDescriptor)Object.defineProperty(globalThis,'location',locationDescriptor);else delete (globalThis as any).location;if(documentDescriptor)Object.defineProperty(globalThis,'document',documentDescriptor);else delete (globalThis as any).document;});
test('downloads reject foreign origins and non-API addresses before transmitting credentials',async()=>{reply('ignored');await assert.rejects(downloadFile('https://other.test/file'),/not an assistant/);await assert.rejects(downloadFile('/sign-in'),/not an assistant/);assert.equal(calls.length,0);});
test('expired sign-in and server errors produce actionable messages without saving error bodies',async()=>{reply('private error body',401);await assert.rejects(downloadFile('/api/backup/download'),/sign-in expired/);assert.equal(made.length,0);reply('private error body',503);await assert.rejects(downloadFile('/api/privacy/export'),/503/);assert.equal(made.length,0);});
test('login pages and JSON error responses are never saved as archives',async()=>{for(const type of ['text/html','application/json']){reply('not a file',200,{'content-type':type});await assert.rejects(downloadFile('/api/privacy/export'),/instead of a file/);assert.equal(made.length,0);}});
test('empty archive responses are rejected',async()=>{reply('',200,{'content-type':'application/zip'});await assert.rejects(downloadFile('/api/privacy/export'),/empty file/);assert.equal(made.length,0);});
test('a binary attachment uses authenticated fetch, sanitizes its filename and requests one save',async()=>{reply(new Uint8Array([31,139,8,0]),200,{'content-type':'application/gzip','content-disposition':'attachment; filename="folder/backup.tar.gz"'});await downloadFile('/api/backup/download');assert.equal(calls[0].options?.credentials,'same-origin');assert.equal(calls[0].options?.redirect,'error');assert.equal(made.length,1);assert.equal(made[0].download,'backup.tar.gz');assert.equal(made[0].clicked,true);assert.equal(made[0].removed,true);});
test('legitimate JSON and HTML file attachments remain downloadable',async()=>{for(const type of ['application/json','text/html']){reply('fixture content',200,{'content-type':type,'content-disposition':'attachment; filename="file.txt"'});await downloadFile('/api/bots/bot/artifacts/file.txt');assert.equal(made[0].clicked,true);}});
