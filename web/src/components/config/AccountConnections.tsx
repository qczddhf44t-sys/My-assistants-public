import { useCallback, useEffect, useState } from 'react';
import { assistantRequest as request } from '../AssistantWorkspace';
import { UsageRing } from '../ChatModelPicker';
import { formatExpiry, formatReset, usageRefreshTooltip, type UsageReportLike } from '../../lib/chatModels';
import { configApi, type AiAccount } from '../../lib/configApi';
import { ConfirmButton } from './ui';
import '../../styles/accounts.css';
interface Provider {id:string;name:string;kind:string;baseUrl?:string;docsUrl?:string;hint?:string;model?:string}
const stateLabel = (state:string) => ({
  connected:'Connected', verified:'Response verified', saved:'Sign-in needed', disconnected:'Disconnected',
  unavailable:'Unavailable', error:'Needs attention',
} as Record<string,string>)[state] || state;
export function AccountConnections() {
  const [accounts,setAccounts]=useState<AiAccount[]>([]), [providers,setProviders]=useState<Provider[]>([]);
  const [adding,setAdding]=useState<string|null>(null), [replacing,setReplacing]=useState<string|null>(null), [label,setLabel]=useState(''), [key,setKey]=useState(''),[model,setModel]=useState(''),[baseUrl,setBaseUrl]=useState('');
  const [geminiSignInMode,setGeminiSignInMode]=useState<'oauth'|'api_key'>('oauth');
  const [googleCode,setGoogleCode]=useState('');
  const [busy,setBusy]=useState(false),[note,setNote]=useState(''),[login,setLogin]=useState<any>(null),[copied,setCopied]=useState(false);
  const [usage,setUsage]=useState<UsageReportLike|null>(null);
  const load=useCallback(async()=>{
    const [data,usageReport]=await Promise.all([
      request('/ai-accounts'),
      request('/llm/usage').catch(()=>null),
    ]);
    setAccounts(data.accounts);
    setProviders(data.providers);
    if(usageReport)setUsage(usageReport);
  },[]);
  useEffect(()=>{void load().catch(e=>setNote(e.message));},[load]);
  const act=async(fn:()=>Promise<void>)=>{setBusy(true);setNote('');try{await fn();await load();}catch(e){setNote((e as Error).message);}finally{setBusy(false);}};
  const refreshAccountUsage=async(a?:AiAccount)=>{
    setBusy(true);
    setNote('');
    try {
      const result = await configApi.refreshAiAccounts(a?.id);
      setAccounts(result.accounts);
      setUsage(result.usage);
      if (result.failedAccounts.length) {
        setNote(`Could not refresh models for ${result.failedAccounts.join(', ')}. Try again in a moment.`);
      } else if(a){
        const au = result.usage.accounts?.[a.id];
        const rc=au?.resetCredits;
        const rcText=rc?` · ${rc.availableCount} usage refresh${rc.availableCount===1?'':'es'} available`:'';
        setNote(`Connected models and usage refreshed for ${a.label}${au?.remainingPercent!=null?`: ${au.remainingPercent}% left`:''}${rcText}.`);
      }else{
        setNote('Connected models and usage refreshed for all accounts.');
      }
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const consumeUsageRefresh=async(a:AiAccount)=>{
    await act(async()=>{
      const res=await request('/llm/usage/reset','POST',{accountId:a.id});
      if(res?.usage)setUsage(res.usage);
      setNote(res?.message || `Connected usage reset for ${a.label}.`);
    });
  };
  useEffect(()=>{
    if(!login || login.provider==='gemini' || login.provider==='antigravity' || login.authMode==='google_code')return;
    let active=true, running=false;
    const tick=async()=>{if(running)return;running=true;try{
      const status=await request(`/ai-accounts/${login.accountId}/login`);
      if (!active) return;
      if (!status.login || ['failed','expired'].includes(status.login.state)) {
        setNote(status.login?.error || (status.login?.state==='expired'?'Sign-in expired. Start again to get a new code.':'Sign-in was interrupted. Start again to get a new code.'));
        setLogin(null); await load(); return;
      }
      if (status.login?.state==='completed') setLogin((current:any)=>current?.accountId===login.accountId?{...current,state:'completed'}:current);
      const refreshed=await request(`/ai-accounts/${login.accountId}/refresh`,'POST');
      if(!active)return;
      if(['connected','verified'].includes(refreshed.account.state)){setLogin(null);setCopied(false);setNote(`Connected ${refreshed.account.identity ? `as ${refreshed.account.identity}` : 'successfully'}.`);await load();return;}
      if(status.login?.state==='completed') { setNote('Sign-in completed, but the account is not ready yet. Checking again…'); }
    }catch(e){if(active)setNote(`Still checking sign-in status. ${(e as Error).message}`);}finally{running=false;}};
    const timer=setInterval(()=>void tick(),3000);return()=>{active=false;clearInterval(timer);};
  },[login,load]);
  const signIn=async(id:string)=>{const result=await request(`/ai-accounts/${id}/login`,'POST');setCopied(false);setGoogleCode('');setLogin({...result.login,accountId:id});};
  const completeGoogleSignIn=async()=>{
    if(!login?.accountId || !googleCode.trim())return;
    await act(async()=>{
      const res=await request(`/ai-accounts/${login.accountId}/login/complete`,'POST',{code:googleCode.trim()});
      setLogin(null);setGoogleCode('');
      setNote(`Connected ${res.account?.identity ? `as ${res.account.identity}` : 'Google account'}.`);
    });
  };
  const copyCode=async()=>{try{await navigator.clipboard.writeText(login.userCode);setCopied(true);}catch{setNote('Clipboard access is unavailable. Select and copy the code manually.');}};
  const begin=(p:Provider,account?:AiAccount,mode:'oauth'|'api_key'='oauth')=>{setAdding(p.id);setReplacing(account?.id || null);setGeminiSignInMode(p.kind==='gemini'?(account? 'api_key':mode):'api_key');setLabel(account?.label || `${p.name} ${accounts.filter(a=>a.provider===p.id).length+1}`);setKey('');setModel(account?.model || p.model || '');setBaseUrl(p.baseUrl || '');};
  const isGoogleLogin = login && (login.provider==='gemini' || login.provider==='antigravity' || login.authMode==='google_code');
  return <div className="accounts-panel">
    <div className="accounts-intro">
      <div className="accounts-intro__copy"><h2>Your AI accounts</h2><p>Add more than one account from the same provider. Each account has its own sign-in or API key, and each bot can use a specific account.</p></div>
      <div className="accounts-intro__actions">
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} title="Check all connected accounts for new models and update their usage" onClick={()=>void refreshAccountUsage()}>
          {busy?'↻ Refreshing…':'↻ Refresh all models & usage'}
        </button>
      </div>
    </div>
    {note && <p role={/^Connected |returned a real response|is working|Nothing to reset|Used 1 usage refresh/i.test(note)?"status":"alert"} className={`accounts-note${/^Connected |returned a real response|is working|Nothing to reset|Used 1 usage refresh/i.test(note)?"":" accounts-note--error"}`}>{note}</p>}
    {login && !isGoogleLogin && <section className="accounts-login" aria-labelledby="accounts-login-title">
      <div className="accounts-login__heading"><span className="accounts-login__step">CHATGPT ACCOUNT</span><h3 id="accounts-login-title">Connect in your browser</h3><p>This opens the provider sign-in in a new tab on this device. You won’t need the remote computer or its terminal.</p></div>
      <ol className="accounts-login__steps"><li><span>1</span><div><strong>Open the secure sign-in page</strong><small>Sign in to the ChatGPT account you want this assistant to use.</small><a className="accounts-login__link" href={login.verificationUrl} target="_blank" rel="noreferrer">Open OpenAI sign-in <span aria-hidden="true">↗</span></a></div></li>
        <li><span>2</span><div><strong>Enter this one-time code</strong><small>OpenAI will ask for it on the sign-in page.</small><div className="accounts-login__code"><code>{login.userCode}</code><button type="button" className="cfg-btn cfg-btn--secondary" onClick={()=>void copyCode()}>{copied?'Copied':'Copy code'}</button></div></div></li>
      </ol>
      <p className="accounts-login__waiting" role="status"><span className="accounts-login__pulse" />{login.state==='completed'?'Sign-in complete. Confirming your account…':'Waiting for approval in your browser…'}</p>
      <button type="button" className="accounts-login__cancel" disabled={busy} onClick={()=>void act(async()=>{await request(`/ai-accounts/${login.accountId}/login`,'DELETE');setLogin(null);setCopied(false);})}>Cancel sign-in</button>
    </section>}
    {login && isGoogleLogin && <section className="accounts-login" aria-labelledby="accounts-google-login-title">
      <div className="accounts-login__heading"><span className="accounts-login__step">{login.provider==='antigravity'?'ANTIGRAVITY GOOGLE ACCOUNT':'GEMINI GOOGLE ACCOUNT'}</span><h3 id="accounts-google-login-title">Sign in with your Google email</h3><p>{login.provider==='antigravity'?'Connect any Google AI Pro / Ultra subscription account in your browser — each account gets its own isolated session.':'Connect any Google / Gemini account in your browser — no API key needed.'}</p></div>
      <ol className="accounts-login__steps">
        <li><span>1</span><div><strong>Open Google sign-in and pick your email</strong><small>Choose the Google account you want this assistant to use and approve access.</small><a className="accounts-login__link" href={login.verificationUrl} target="_blank" rel="noreferrer">Open Google sign-in <span aria-hidden="true">↗</span></a></div></li>
        <li><span>2</span><div><strong>Paste the authorization code from Google</strong><small>After you approve, Google shows a one-time code. Copy and paste it below.</small><div className="accounts-login__code" style={{width:'100%'}}><input aria-label="Google authorization code" value={googleCode} onChange={e=>setGoogleCode(e.target.value)} placeholder="Paste authorization code here (e.g. 4/0A...)" style={{flex:1,minWidth:'220px'}}/><button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || !googleCode.trim()} onClick={()=>void completeGoogleSignIn()}>{busy?'Connecting…':'Complete sign-in'}</button></div></div></li>
      </ol>
      <button type="button" className="accounts-login__cancel" disabled={busy} onClick={()=>void act(async()=>{await request(`/ai-accounts/${login.accountId}/login`,'DELETE');setLogin(null);setGoogleCode('');})}>Cancel sign-in</button>
    </section>}
    <div className="accounts-grid">{providers.map(p=>{const providerAccounts=accounts.filter(a=>a.provider===p.id);const connectedCount=providerAccounts.filter(a=>a.connected).length;const supportsSignIn=p.kind==='chatgpt'||p.kind==='gemini'||p.kind==='antigravity';return <section className="account-provider" key={p.id} aria-labelledby={`provider-${p.id}`}>
      <header><div><h3 id={`provider-${p.id}`}>{p.name}</h3><small>{p.kind==='chatgpt'?'ChatGPT sign-in · plan limits apply':p.kind==='antigravity'?'Antigravity CLI (agy) · Google AI subscription':p.kind==='gemini'?'Google email sign-in or AI Studio API key':'API key · provider billing and limits apply'}</small><span className="account-count">{providerAccounts.length?`${connectedCount} of ${providerAccounts.length} connected`:'No accounts connected'}</span></div><button className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={()=>begin(p,undefined,'oauth')}>+ {providerAccounts.length?'Add another account':'Add account'}</button></header>
      {providerAccounts.map(a=>{
        const u = usage?.accounts?.[a.id];
        const resetCount = u?.resetCredits?.availableCount;
        const tip = usageRefreshTooltip(u);
        return <div className="account-row" key={a.id}>
        <div className="account-title">
          <label>Account name<input aria-label={`Name for ${a.label}`} defaultValue={a.label} key={a.label} maxLength={80} onBlur={e=>{const value=e.target.value.trim();if(value && value!==a.label)void act(async()=>{await request(`/ai-accounts/${a.id}`,'PATCH',{label:value});});}}/></label>
          <div className="account-title__meta">
            {a.connected && <UsageRing usage={u} />}
            <span className={`account-state account-state--${a.state}`}>{stateLabel(a.state)}</span>
          </div>
        </div>
        {a.identity && <small>Signed in as {a.identity}</small>}
        {a.models.length>0 && <select aria-label={`Model for ${a.label}`} title={tip} disabled={busy} value={a.model} onChange={e=>void act(async()=>{await request(`/ai-accounts/${a.id}`,'PATCH',{model:e.target.value});})}>{a.models.map(m=><option value={m.id} key={m.id} disabled={m.available===false}>{m.displayName}{m.available===false?` · ${m.hint || 'Not on your plan'}`:''}</option>)}</select>}
        {a.connected && u && (u.windows.length > 0 || u.resetCredits) && (
          <div className="account-usage-summary" title={tip}>
            {u.windows.map((w, idx) => (
              <small key={`${w.label}-${idx}`} className="account-usage-window">
                {w.label}: <strong>{100 - w.usedPercent}% left</strong>{w.resetsAt ? ` · ${formatReset(w.resetsAt)}` : ''}
              </small>
            ))}
            {u.resetCredits && (
              <div className="account-usage-credits">
                <small className="account-usage-credits__head">
                  <strong>{u.resetCredits.availableCount} usage refresh{u.resetCredits.availableCount === 1 ? '' : 'es'} available</strong>
                </small>
                {u.resetCredits.credits.map((c, idx) => (
                  <small key={c.id || idx} className="account-usage-credits__item">
                    Refresh #{idx + 1}: {c.title || 'Full reset'}{c.expiresAt ? ` · ${formatExpiry(c.expiresAt)}` : ''}
                  </small>
                ))}
              </div>
            )}
          </div>
        )}
        {a.error && (() => {
          const urlMatch = a.error.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i);
          if (!urlMatch) return <p className="accounts-error">{a.error}</p>;
          const url = urlMatch[0].replace(/[),.;]+$/, '');
          const text = a.error.replace(urlMatch[0], '').replace(/\s{2,}/g, ' ').trim();
          return <p className="accounts-error">{text}{' '}<a href={url} target="_blank" rel="noreferrer noopener" style={{ color: 'inherit', textDecoration: 'underline', fontWeight: 600 }}>Verify Google account</a></p>;
        })()}
        {a.entitlement && <small>{p.kind==='gemini'?`${a.entitlement}. Google AI Pro (the Gemini app plan) does not include AI Studio API keys, and this app will not turn on Cloud billing.`:a.entitlement}</small>}{a.lastTestedAt && <small>Last verified {new Date(a.lastTestedAt).toLocaleString()}</small>}
        <div className="account-actions">
          {p.kind==='chatgpt' && <button disabled={busy || !!login} onClick={()=>void act(()=>signIn(a.id))}>{a.connected?'Reconnect':'Sign in'}</button>}
          {(p.kind==='gemini' || p.kind==='antigravity') && <button disabled={busy || !!login} onClick={()=>void act(()=>signIn(a.id))}>{a.connected || a.hasGoogleSignIn || a.authMode==='oauth' || a.authMode==='both'?'Reconnect Google':'Sign in with Google'}</button>}
          {p.kind!=='chatgpt' && p.kind!=='antigravity' && <button disabled={busy} onClick={()=>begin(p,a,'api_key')}>{p.kind==='gemini'?(a.hasApiKey || a.authMode==='api_key' || a.authMode==='both'?'Replace key':'Use API key'):'Replace key'}</button>}
          {(p.kind==='chatgpt' || p.kind==='gemini' || p.kind==='antigravity') && <button disabled={busy} onClick={()=>void act(async()=>{await request(`/ai-accounts/${a.id}/refresh`,'POST');})}>Refresh status</button>}
          <button className="has-usage-tip" disabled={busy} title={tip} data-tooltip={tip} onClick={()=>void refreshAccountUsage(a)}>
            ↻ Refresh models & usage{resetCount != null ? ` (${resetCount})` : ''}
          </button>
          {resetCount != null && resetCount > 0 && (
            <ConfirmButton
              disabled={busy}
              className="cfg-btn cfg-btn--secondary has-usage-tip"
              confirmLabel={`Confirm reset (${resetCount} left)`}
              title={tip}
              onConfirm={()=>consumeUsageRefresh(a)}
            >
              Use usage refresh ({resetCount} left)
            </ConfirmButton>
          )}
          <button disabled={busy || !a.connected} onClick={()=>void act(async()=>{await request(`/ai-accounts/${a.id}/test`,'POST',undefined,30_000);setNote(`${a.label} returned a real response.`);})}>Test response</button>
          <ConfirmButton disabled={busy} confirmLabel="Disconnect this account" onConfirm={()=>act(async()=>{await request(`/ai-accounts/${a.id}`,'DELETE');})}>Disconnect</ConfirmButton>
        </div>
      </div>;})}
      {!providerAccounts.length && <p className="account-empty">Add an account to make {p.name} available to your bots.</p>}
      {adding===p.id && <form className="account-form" onSubmit={e=>{e.preventDefault();void act(async()=>{
        const useOAuth = p.kind==='chatgpt' || p.kind==='antigravity' || (p.kind==='gemini' && geminiSignInMode==='oauth' && !replacing);
        const body={provider:p.id,label,apiKey:useOAuth?'':key,model,baseUrl,authMode:useOAuth?'oauth':'api_key'};
        const data=await request(replacing?`/ai-accounts/${replacing}/reconnect`:'/ai-accounts','POST',body,30_000);
        setKey('');setAdding(null);setReplacing(null);if(useOAuth)await signIn(data.account.id);
        else setNote(data.account?.warning ? `Connected ${data.account.label}. ${data.account.warning}` : `Connected ${data.account?.label || label}.`);
      });}}>
        <label>Account name<input required value={label} onChange={e=>setLabel(e.target.value)} maxLength={80}/></label>
        {p.kind==='gemini' && !replacing && <div className="account-actions" role="group" aria-label="Gemini connection method">
          <button type="button" className={geminiSignInMode==='oauth'?'cfg-btn cfg-btn--primary':'cfg-btn cfg-btn--secondary'} onClick={()=>setGeminiSignInMode('oauth')}>Sign in with Google (email)</button>
          <button type="button" className={geminiSignInMode==='api_key'?'cfg-btn cfg-btn--primary':'cfg-btn cfg-btn--secondary'} onClick={()=>setGeminiSignInMode('api_key')}>Use API key instead</button>
        </div>}
        {p.kind==='antigravity' && <small>Each Antigravity account gets its own isolated Google AI Pro/Ultra sign-in right in your browser — no Terminal or API key needed.</small>}
        {(p.kind!=='chatgpt' && p.kind!=='antigravity' && (p.kind!=='gemini' || geminiSignInMode==='api_key' || !!replacing)) && <><label>API key<input type="password" autoComplete="off" required value={key} onChange={e=>setKey(e.target.value)} placeholder={p.id==='nvidia'?'nvapi-…':'Paste the key here'}/></label>{(p.id==='custom' || p.baseUrl) && <label>API base URL<input type="url" required={p.id==='custom'} value={baseUrl} onChange={e=>setBaseUrl(e.target.value)} placeholder="https://integrate.api.nvidia.com/v1" readOnly={!!p.baseUrl && p.id!=='custom'}/></label>}<label>Model (optional)<input value={model} onChange={e=>setModel(e.target.value)} placeholder="Leave blank to use a current chat model"/></label>{p.docsUrl && <p className="account-empty"><a href={p.docsUrl} target="_blank" rel="noreferrer noopener">Get an API key for {p.name}</a></p>}{p.hint && <small>{p.hint}</small>}<small>A website or Gemini app subscription may not include API usage. Google AI Pro does not cover AI Studio API keys. A short test request is sent to check the key; some providers may count that against a free-tier limit. If this account already has a Google sign-in, the key is added alongside it rather than replacing it.</small></>}
        {p.kind==='gemini' && geminiSignInMode==='oauth' && !replacing && <small>Connects your Google account in the browser. Google discontinued Code Assist sign-in for Google AI Pro on 18 June 2026, so this may not add Pro quota. A key already on this account is kept and used if sign-in cannot be used. This app will not turn on Cloud billing.</small>}
        <div className="account-actions"><button className="cfg-btn cfg-btn--primary" disabled={busy}>{busy?'Connecting…':(supportsSignIn && (p.kind==='chatgpt' || p.kind==='antigravity' || (geminiSignInMode==='oauth' && !replacing)))?'Continue to sign-in':replacing?'Replace key':'Connect account'}</button><button type="button" onClick={()=>{setAdding(null);setKey('');setReplacing(null);}}>Cancel</button></div>
      </form>}
    </section>})}</div>
  </div>;
}
