import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { hub } from './lib/hub.js';
import { ACCOUNT_PROVIDERS, listAccounts, defaultAccountId, createAccount, refreshAccount, refreshAccounts, startAccountLogin, completeAccountLogin, accountLoginState, cancelAccountLogin, testAccount, updateAccount, selectDefaultAccount, disconnectAccount, reconnectKeyAccount, syncAccountModelLists } from './providers/accounts.js';
import { usageForUser } from './llm-usage.js';
export const accountsApi = new Hono<AuthVars>();
accountsApi.use('/*',requireUser);
function publicAccountError(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : '';
  const generic = 'Could not complete this connection request. Check the base URL, API key and model name, then retry.';
  if (!message || message.length > 400) return generic;
  if (/ECONNREFUSED|EAI_AGAIN|EACCES|EPERM|sqlite|TypeError/i.test(message) && !/Could not find |base URL|API key|model/i.test(message)) return generic;
  return message;
}
accountsApi.onError((error,c)=>c.json({error: publicAccountError(error)},400));
accountsApi.get('/',async c=>{void syncAccountModelLists(c.get('user').id).catch(()=>{});return c.json({accounts:listAccounts(c.get('user').id),defaultAccountId:defaultAccountId(c.get('user').id),providers:ACCOUNT_PROVIDERS});});
accountsApi.post('/',async c=>{const account=await createAccount(c.get('user').id,await c.req.json());return c.json({account},201);});
accountsApi.post('/refresh', async (c) => {
  const userId = c.get('user').id;
  const { accountId } = await c.req.json<{ accountId?: string }>();
  if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) throw new Error('Choose an AI account to refresh.');
  const failedAccounts = await refreshAccounts(userId, accountId);
  hub.emit(userId, { type: 'roster' });
  const usage = await usageForUser(userId, true);
  return c.json({ accounts: listAccounts(userId), usage, failedAccounts });
});
accountsApi.put('/default',async c=>{const {accountId}=await c.req.json();selectDefaultAccount(c.get('user').id,String(accountId));hub.emit(c.get('user').id,{type:'roster'});return c.json({ok:true});});
accountsApi.get('/:id/login',c=>c.json({login:accountLoginState(c.get('user').id,c.req.param('id'))}));
accountsApi.post('/:id/login',async c=>c.json({login:await startAccountLogin(c.get('user').id,c.req.param('id'))}));
accountsApi.post('/:id/login/complete',async c=>{const {code}=await c.req.json();const account=await completeAccountLogin(c.get('user').id,c.req.param('id'),String(code||''));hub.emit(c.get('user').id,{type:'roster'});return c.json({account});});
accountsApi.delete('/:id/login',async c=>{await cancelAccountLogin(c.get('user').id,c.req.param('id'));return c.json({ok:true});});
accountsApi.post('/:id/refresh',async c=>c.json({account:await refreshAccount(c.get('user').id,c.req.param('id'))}));
accountsApi.post('/:id/test',async c=>c.json({account:await testAccount(c.get('user').id,c.req.param('id'))}));
accountsApi.post('/:id/reconnect',async c=>c.json({account:await reconnectKeyAccount(c.get('user').id,c.req.param('id'),await c.req.json())}));
accountsApi.patch('/:id',async c=>{const account=updateAccount(c.get('user').id,c.req.param('id'),await c.req.json());hub.emit(c.get('user').id,{type:'roster'});return c.json({account});});
accountsApi.delete('/:id',async c=>{await disconnectAccount(c.get('user').id,c.req.param('id'));hub.emit(c.get('user').id,{type:'roster'});return c.json({ok:true});});
