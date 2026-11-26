import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const root=fileURLToPath(new URL('..',import.meta.url));
const archive=process.argv[2];if(!archive)throw new Error('Usage: node scripts/restore.mjs /path/to/private-backup.tar.gz');
if(fs.existsSync(path.join(root,'data'))||fs.existsSync(path.join(root,'.env')))throw new Error('Refusing to overwrite data or credentials. Restore into a fresh checkout.');
const list=spawnSync('tar',['-tzf',path.resolve(archive)],{encoding:'utf8'});if(list.status!==0)throw new Error('Invalid archive');
for(const name of list.stdout.split('\n').filter(Boolean))if(name.startsWith('/')||name.split('/').includes('..'))throw new Error('Unsafe archive entry');
// Backups are trusted, private artifacts produced by backup.mjs, not files supplied by websites or bots.
process.umask(0o077);const r=spawnSync('tar',['-xzf',path.resolve(archive),'-C',root]);if(r.status!==0)throw new Error('Restore failed');
if(fs.existsSync(path.join(root,'.env')))fs.chmodSync(path.join(root,'.env'),0o600);
console.log('Restored local database, files and app-owned login. Start the server and review interrupted actions before resuming.');
