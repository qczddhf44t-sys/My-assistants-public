// Offline JSONL fixture: each process persists only in its supplied CODEX_HOME.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const file=path.join(process.env.CODEX_HOME,'fixture-account.json');
const reply=(id,result)=>process.stdout.write(JSON.stringify({id,result})+'\n');
const event=(method,params)=>process.stdout.write(JSON.stringify({method,params})+'\n');
readline.createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line);
 if(id===undefined)return;
 if(method==='account/login/start'){
  const loginId=path.basename(process.env.CODEX_HOME);
  reply(id,{type:'chatgptDeviceCode',loginId,verificationUrl:'https://auth.openai.com/codex/device',userCode:'TEST-ONLY'});
  fs.writeFileSync(file,JSON.stringify({type:'chatgpt',email:`${loginId}@example.test`}));
  event('account/login/completed',{loginId,success:true});
 }else if(method==='account/read')reply(id,{account:fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null});
 else if(method==='model/list'){
  const catalog=path.join(process.env.CODEX_HOME,'fixture-models.json');
  const data=[{id:'test-gpt',model:'test-gpt',displayName:'Test GPT',isDefault:true}];
  if (!fs.existsSync(catalog)) reply(id,{data});
  else if (params.cursor==='new-models') {
   const models=JSON.parse(fs.readFileSync(catalog,'utf8'));
   if (models) reply(id,{data:models}); else process.stdout.write(JSON.stringify({id,error:{message:'Catalog unavailable'}})+'\n');
  } else reply(id,{data,nextCursor:'new-models'});
 }
 else if(method==='account/logout'){fs.rmSync(file,{force:true});reply(id,{});}
 else if(method==='thread/start')reply(id,{thread:{id:'thread'}});
 else if(method==='turn/start'){
  reply(id,{turn:{id:'turn'}});
  event('item/completed',{threadId:'thread',item:{type:'agentMessage',text:JSON.stringify({text:'OK',calls:[]})}});
  event('turn/completed',{threadId:'thread',turn:{status:'completed'}});
 }else reply(id,{});
});
