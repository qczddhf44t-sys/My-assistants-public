import { AsyncLocalStorage } from 'node:async_hooks';
import { orgo, type OrgoComputer } from '../orgo.js';
import { env } from '../env.js';

const actionContext = new AsyncLocalStorage<{jobId?:string;signal?:AbortSignal}>();
export async function withComputerContext<T>(jobId:string|undefined,signal:AbortSignal|undefined,fn:()=>Promise<T>):Promise<T> {
  let cancel:Promise<unknown>|undefined;
  const abort=()=>{
    if (jobId) {
      import('../mac-relay.js').then(({ cancelMacActionsForJob }) => cancelMacActionsForJob(jobId)).catch(() => {});
    }
    if(env.computerProvider==='self-hosted' && jobId) cancel=fetch(`${env.desktopUrl}/cancel`,{method:'POST',headers:{Authorization:`Bearer ${env.desktopToken}`,'Content-Type':'application/json'},body:JSON.stringify({jobId}),signal:AbortSignal.timeout(5000)}).catch(()=>{});
  };
  signal?.addEventListener('abort',abort,{once:true});
  try {return await actionContext.run({jobId,signal},fn);} finally {signal?.removeEventListener('abort',abort);if(cancel)await cancel;}
}
/** Provider boundary preserves the upstream Orgo contract, including optional hosted support. */
export type ComputerProvider = typeof orgo;
async function desktopCall<T = any>(screen: string | undefined, action: string, args: unknown = {}): Promise<T> {
  if (!env.desktopToken) throw new Error('The Linux desktop is not configured. Set DESKTOP_TOKEN.');
  const r = await fetch(`${env.desktopUrl}/action`, { method:'POST', headers: { Authorization: `Bearer ${env.desktopToken}`, 'Content-Type':'application/json' }, body:JSON.stringify({screen: screen ?? 'default', action, args, jobId:actionContext.getStore()?.jobId}), signal: AbortSignal.any([AbortSignal.timeout(330000),...(actionContext.getStore()?.signal ? [actionContext.getStore()!.signal!] : [])]) });
  if (!r.ok) throw new Error(`Linux desktop: ${r.status} ${String((await r.json() as any).error ?? 'unavailable')}`);
  return r.json() as Promise<T>;
}
export async function macCompanionCall<T = any>(
  action: string,
  args: unknown = {},
  ctx?: { userId?: string; botId?: string; jobId?: string; signal?: AbortSignal },
): Promise<T> {
  if (ctx?.botId) {
    const { getBotRow } = await import('../store.js');
    if (getBotRow(ctx.botId)?.mac_control === 0) {
      throw new Error('Mac Control is disabled for this Bot in Settings → Mac Control.');
    }
  }
  const { requestMacAction } = await import('../mac-relay.js');
  const store = actionContext.getStore();
  const result = (await requestMacAction(action, args, {
    userId: ctx?.userId,
    jobId: ctx?.jobId ?? store?.jobId,
    signal: ctx?.signal ?? store?.signal,
  })) as T & { error?: string };
  if (result?.error) throw new Error(result.error);
  return result;
}
const localComputer = (id:string): OrgoComputer => ({id,status:'running',name:'Self-hosted Linux desktop'});
export const SELF_HOSTED_SCREEN_SIZE = { width: 1280, height: 800 };
const local: ComputerProvider = {
  workspaces: async () => [{id:'self-hosted'}],
  createComputer: async (id) => { await desktopCall('default','health'); return localComputer(id); },
  getComputer: async (id) => { await desktopCall('default','health'); return localComputer(id); },
  start: async () => ({ok:true}), resume: async () => ({ok:true}), suspend: async () => {throw new Error('The self-hosted desktop stays running. Stop it with the deployment controls.');},
  vncPassword: async () => ({password:'',desktop_api_token:''}),
  listScreens: async () => [],
  createScreen: async () => { throw new Error('Use screenFor for a dedicated bot display'); },
  getScreen: async (_id, screen) => { await desktopCall(screen,'ensure'); return {id:screen,display:':99',...SELF_HOSTED_SCREEN_SIZE,default:false}; },
  deleteScreen: async (_id,screen) => { await desktopCall(screen,'reset'); },
  screenshot: (_id,s) => desktopCall(s,'screenshot'),
  click: (_id,s,args) => desktopCall(s,'click',args),
  move: (_id,s,args) => desktopCall(s,'move',args),
  drag: (_id,s,args) => desktopCall(s,'drag',args),
  type: (_id,s,text) => desktopCall(s,'type',{text}),
  key: (_id,s,key) => desktopCall(s,'key',{key}),
  scroll: (_id,s,args) => desktopCall(s,'scroll',args),
  bash: (_id,s,command,timeout=120) => desktopCall(s,'shell',{command,timeout}),
  exportFile: async () => { throw new Error('Use save_file to publish deliverables to the application library'); },
};
const disabled = new Proxy({} as ComputerProvider, {get: () => async () => {throw new Error('Computer is not connected. Configure self-hosted Linux in Settings.');}});
export const computer: ComputerProvider = env.computerProvider === 'self-hosted' ? local : env.computerProvider === 'orgo' && env.paidEnabled && env.orgoKey ? orgo : disabled;
export const desktopRequest = desktopCall;
