import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
const root=fileURLToPath(new URL('..',import.meta.url));
const dest=path.resolve(process.argv[2] ?? path.join(root,'backups',`assistant-${new Date().toISOString().replace(/[:.]/g,'-')}.tar.gz`));
const data=path.resolve(process.env.DB_PATH ? path.dirname(process.env.DB_PATH) : path.join(root,'data'));
if(!fs.existsSync(data))throw new Error('No local data to back up');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'assistant-backup-'));process.umask(0o077);
try{
 fs.cpSync(data,path.join(temp,'data'),{recursive:true,filter:p=>!p.endsWith('.db-wal')&&!p.endsWith('.db-shm')&&!p.endsWith('.db')});
 const source=process.env.DB_PATH || path.join(data,'grokbot.db');const db=new Database(source,{readonly:true});await db.backup(path.join(temp,'data',path.basename(source)));db.close();
 const envFile=path.join(root,'.env');if(fs.existsSync(envFile))fs.copyFileSync(envFile,path.join(temp,'.env'));
 fs.writeFileSync(path.join(temp,'BACKUP-INFO.json'),JSON.stringify({version:1,createdAt:new Date().toISOString(),database:path.basename(source),containsCredentials:true}));
 fs.mkdirSync(path.dirname(dest),{recursive:true});const result=spawnSync('tar',['-czf',dest,'-C',temp,'.']);if(result.status!==0)throw new Error('Archive failed');fs.chmodSync(dest,0o600);
 console.log('Private backup saved:',dest);console.log('Includes credentials. Keep it private. Desktop browser files are in the separate Docker volume; see docs/OPERATIONS.md.');
}finally{fs.rmSync(temp,{recursive:true,force:true});}
