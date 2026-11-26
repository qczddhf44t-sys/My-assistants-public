import { spawnSync } from 'node:child_process';
const base=process.env.SERVER_URL ?? 'http://localhost:8787';
try {const r=await fetch(base+'/api/health',{signal:AbortSignal.timeout(5000)});console.log('Web app:',r.ok?'healthy':'unhealthy');}catch{console.log('Web app: unreachable');}
const r=spawnSync('docker',['stats','--no-stream','--format','{{.Name}} · {{.CPUPerc}} CPU · {{.MemUsage}} RAM · {{.BlockIO}} disk'],{encoding:'utf8'});if(r.status===0)console.log(r.stdout);else console.log('Docker monitoring unavailable.');
