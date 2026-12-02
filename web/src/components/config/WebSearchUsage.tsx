import { useEffect, useId, useState, type FormEvent } from 'react';
import { configApi, type ConnectorAccount, type WebSearchBudget } from '../../lib/configApi';
import { Field } from './ui';

const creditFormat = new Intl.NumberFormat();
const resetFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const names = { tavily: 'Tavily', serper: 'Serper' };

function CreditUsage({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  const credits = creditFormat.format(used);
  const value = limit === null ? `${credits} credits used` : `${credits} of ${creditFormat.format(limit)} credits used`;
  return <div className="search-credit-meter">
    <div className="cfg-row__sub">{label} · {value}</div>
    {limit !== null && limit > 0 && <progress aria-label={label} aria-valuetext={value} max={limit} value={Math.min(used, limit)} />}
  </div>;
}

export function TavilyPlanUsage({ account }: { account?: ConnectorAccount }) {
  const [request, setRequest] = useState(0);
  const [state, setState] = useState<{ usage?: { used: number; limit: number }; error?: string }>({});
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    configApi.tavilyPlanUsage(account?.id, controller.signal)
      .then(usage => { if (!controller.signal.aborted) setState({ usage }); })
      .catch(() => { if (!controller.signal.aborted) setState({ error: 'Tavily account usage is unavailable.' }); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [account, request]);
  const label = account ? 'Tavily account plan' : 'Tavily account plan (server key)';
  return <div className="search-account-usage">
    <div role="status">
      {state.usage ? <CreditUsage label={label} {...state.usage} /> : <div className="cfg-row__sub">{state.error ?? 'Loading Tavily account usage…'}</div>}
    </div>
    <button type="button" className="link-btn" disabled={loading} onClick={() => { setLoading(true); setRequest(request + 1); }}>Refresh Tavily usage</button>
  </div>;
}

export function WebSearchBudgets() {
  const [budgets, setBudgets] = useState<WebSearchBudget[]>([]);
  const [request, setRequest] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    configApi.webSearchBudgets(controller.signal)
      .then(result => { if (!controller.signal.aborted) setBudgets(result); })
      .catch(e => { if (!controller.signal.aborted) setError((e as Error).message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [request]);
  async function save(provider: WebSearchBudget['provider'], limit: number | null) {
    setSaving(true);
    try { setBudgets(await configApi.setWebSearchBudget(provider, limit)); }
    finally { setSaving(false); }
  }
  return <div className="connector-editor search-budgets">
    <div className="connector-account__header">
      <strong>Assistant search budgets</strong>
      <button type="button" className="link-btn" disabled={loading || saving} onClick={() => {
        setLoading(true); setError(''); setRequest(request + 1);
      }}>Refresh assistant usage</button>
    </div>
    <p className="cfg-field__hint">Each provider’s limit is shared by all your assistants and connections. Usage is tracked here from the time this feature is enabled.</p>
    {error ? <p className="cfg-field__hint" role="alert">{error}</p> : loading && budgets.length === 0 ? <p className="cfg-field__hint" role="status">Loading assistant usage…</p> : null}
    <div className="cfg-grid">
      {budgets.map(budget => <BudgetForm key={budget.provider} budget={budget} busy={loading || saving} save={save} />)}
    </div>
    {budgets.length > 0 && <p className="cfg-field__hint">Assistant budgets reset {resetFormat.format(budgets[0].resetsAt)} at 00:00 UTC. Check your prepaid balance in the <a href="https://serper.dev/dashboard" target="_blank" rel="noreferrer">Serper dashboard</a>.</p>}
  </div>;
}

function BudgetForm({ budget, busy, save }: {
  budget: WebSearchBudget;
  busy: boolean;
  save: (provider: WebSearchBudget['provider'], limit: number | null) => Promise<void>;
}) {
  const inputId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const { provider, monthlyLimit, used } = budget;
  const text = draft ?? monthlyLimit?.toString() ?? '';
  const limit = text === '' ? null : Number(text);
  const valid = limit === null || (/^\d+$/.test(text) && Number.isSafeInteger(limit));
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid || limit === monthlyLimit || busy) return;
    try {
      await save(provider, limit);
      setDraft(null);
      setMessage({ text: 'Limit saved.' });
    } catch (e) { setMessage({ text: (e as Error).message, error: true }); }
  }
  return <form className="connector-editor search-budget" onSubmit={submit}>
    <strong>{names[provider]}</strong>
    <CreditUsage label={`${names[provider]} assistant usage`} used={used} limit={monthlyLimit} />
    {monthlyLimit !== null && <p className="cfg-field__hint">
      {monthlyLimit === 0 ? 'Assistant search paused.' : used >= monthlyLimit ? 'Monthly limit reached.' : `${creditFormat.format(monthlyLimit - used)} credits available to assistants.`}
    </p>}
    <Field label={`${names[provider]} monthly limit`} htmlFor={inputId} hint="Blank for no cap. Enter 0 to pause.">
      <input className="text-input" id={inputId} inputMode="numeric" pattern="[0-9]*" maxLength={16} placeholder="No cap" value={text} disabled={busy}
        onChange={event => { setDraft(event.target.value); setMessage(undefined); }} />
    </Field>
    <div className="connector-actions">
      <button className="cfg-btn cfg-btn--secondary" disabled={busy || !valid || limit === monthlyLimit}>Save limit</button>
      {message && <p className="cfg-field__hint" role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    </div>
  </form>;
}
