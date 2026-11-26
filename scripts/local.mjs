// Keep dependencies on a local disk on macOS (Documents may offload package files).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
let runtime;
const root=fileURLToPath(new URL('..',import.meta.url));
function run(cmd,args,options={}){const r=spawnSync(cmd,args,{cwd:root,stdio:'inherit',...options});if(r.status!==0)throw new Error(`${cmd} failed`);}
run(process.execPath,['scripts/setup-local.mjs']);
if(process.platform==='darwin'){
 const cache=path.join('/private/tmp','personal-assistant-'+crypto.createHash('sha256').update(root).digest('hex').slice(0,12));
 fs.mkdirSync(cache,{recursive:true});
 const hash=crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'package-lock.json'))).digest('hex');
 let stamp='';try{stamp=fs.readFileSync(path.join(cache,'.lock-hash'),'utf8');}catch{}
 if(stamp!==hash || !fs.existsSync(path.join(cache,'node_modules/.bin/tsx'))){
  for(const name of ['package.json','package-lock.json','server/package.json','web/package.json']){fs.mkdirSync(path.dirname(path.join(cache,name)),{recursive:true});fs.copyFileSync(path.join(root,name),path.join(cache,name));}
  const ci=spawnSync('npm',['ci','--prefer-offline','--cache','/private/tmp/personal-assistant-npm-cache'],{cwd:cache,stdio:'inherit'});
  if(ci.status===0){fs.writeFileSync(path.join(cache,'.lock-hash'),hash);runtime=cache;}
  else if(fs.existsSync(path.join(cache,'node_modules/.bin/tsx'))){runtime=cache;}
  else if(!fs.existsSync(path.join(root,'node_modules/.bin/tsx'))){throw new Error('npm ci failed and local node_modules is missing');}
 } else {
  runtime=cache;
 }
 if(runtime){
  for(const rel of ['node_modules','server/node_modules','web/node_modules']){
   const dest=path.join(root,rel);{try{const stat=fs.lstatSync(dest);if(stat.isSymbolicLink())fs.unlinkSync(dest);else fs.renameSync(dest,dest+'.previous-'+Date.now());}catch(e){if(e.code!=='ENOENT')throw e;}}
   fs.symlinkSync(path.join(cache,rel),dest,'dir');
  }
 }
}
if(runtime){
 for(const dir of ['server','web','scripts','tests','deploy'])fs.cpSync(path.join(root,dir),path.join(runtime,dir),{recursive:true,filter:p=>!p.split(path.sep).some(part=>part.startsWith('node_modules')||part==='dist')});
 for(const file of ['package.json','package-lock.json','eslint.config.mjs'])fs.copyFileSync(path.join(root,file),path.join(runtime,file));
}
run('npm',['run','build'],runtime?{cwd:runtime}:{});
const docker=spawnSync('docker',['info'],{stdio:'ignore'});
if(docker.status===0)run('docker',['compose','--env-file','.env','-f','deploy/compose.local.yml','up','-d']);
else console.log('Docker is not running. Chat will open; start Docker Desktop to connect the Linux computer.');
console.log('Open http://localhost:8787 · Ctrl+C stops the web app.');
process.loadEnvFile(path.join(root,'.env'));
const appEnv={...process.env,DB_PATH:process.env.DB_PATH||path.join(root,'data/grokbot.db'),FILES_PATH:process.env.FILES_PATH||path.join(root,'data/files'),ASSISTANT_CODEX_HOME:process.env.ASSISTANT_CODEX_HOME||path.join(root,'data/codex'),ASSISTANT_CODEX_BIN:runtime?path.join(runtime,'node_modules/.bin/codex'):process.env.ASSISTANT_CODEX_BIN};
const child=spawn(process.execPath,['server/dist/index.js'],{cwd:runtime||root,stdio:'inherit',env:appEnv});
for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>child.kill(sig));child.on('exit',code=>process.exit(code ?? 0));
