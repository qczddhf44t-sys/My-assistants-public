import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
const dest = new URL('../.env',import.meta.url);
if(fs.existsSync(dest)){console.log('Existing local configuration preserved.');process.exit(0);}
let codex='codex';try{codex=execFileSync('/usr/bin/which',['codex'],{encoding:'utf8'}).trim();}catch{}
const text=`HOST=127.0.0.1\nPORT=8787\nAPP_URL=http://localhost:8787\nSERVER_URL=http://localhost:8787\nSESSION_SECRET=${crypto.randomBytes(32).toString('hex')}\nOWNER_EMAIL=owner@assistant.local\nDEV_LOGIN=1\nMODEL_PROVIDER=codex\nASSISTANT_CODEX_BIN=${codex}\nCOMPUTER_PROVIDER=self-hosted\nDESKTOP_TOKEN=${crypto.randomBytes(32).toString('hex')}\nDESKTOP_URL=http://127.0.0.1:8090\nDESKTOP_WS=ws://127.0.0.1:6080\nENABLE_PAID_PROVIDERS=0\nENABLE_VOICE=0\n`;
fs.writeFileSync(dest,text,{mode:0o600});console.log('Local configuration created. Paid services are disabled. Open http://localhost:8787 after starting the app.');
