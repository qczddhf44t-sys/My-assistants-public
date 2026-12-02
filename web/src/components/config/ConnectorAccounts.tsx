import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { configApi, type ConnectorAccount, type ConnectorKind, type ConnectorStatus, type WebSearchProvider } from '../../lib/configApi';
import { useStore } from '../../store';
import { EmailConnectionForm } from './EmailConnectionForm';
import { ConfirmButton, Field, Switch } from './ui';
import { TavilyPlanUsage, WebSearchBudgets } from './WebSearchUsage';

const names: Record<WebSearchProvider, string> = { tavily: 'Tavily', serper: 'Serper', brave: 'Brave Search', searxng: 'SearXNG' };
const sections = {
  web_search: { title: 'Web search', item: 'search connector', hint: 'Search uses the primary connector unless you choose another.' },
  email: { title: 'Email accounts', item: 'email account', hint: 'Read across enabled inboxes. Ask to send from a specific address or use your primary Gmail or email account.' },
  github: { title: 'GitHub accounts', item: 'GitHub account', hint: 'Connect a personal or work account to access its repositories, issues and pull requests.' },
  calendar: { title: 'Calendar subscriptions', item: 'calendar', hint: 'Your agenda includes every enabled ICS subscription. Each link provides read-only access.' },
};

async function testAccount(kind: ConnectorKind, id: string) {
  switch (kind) {
    case 'calendar': return `Calendar is reachable. Upcoming events: ${(await configApi.testCalendar(undefined, id)).events}.`;
    case 'github': return `GitHub verified as @${(await configApi.testGitHub(undefined, id)).login}.`;
    case 'email': return `Mailbox verified for ${(await configApi.testEmail(id)).address}.`;
    case 'web_search': return `Search verified with ${(await configApi.testWebSearch({ accountId: id })).results} results.`;
  }
}

export function ConnectorAccounts({ onlyKind, autoOpenWhenEmpty = false, onStatusChange }: {
  onlyKind?: ConnectorKind;
  autoOpenWhenEmpty?: boolean;
  onStatusChange?: (status: ConnectorStatus) => void;
} = {}) {
  const [status, setStatusState] = useState<ConnectorStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const setStatus = useCallback((next: ConnectorStatus) => {
    setStatusState(next);
    onStatusChange?.(next);
  }, [onStatusChange]);
  const load = useCallback(async () => {
    setError('');
    try { setStatus(await configApi.connectors()); }
    catch (e) { setError((e as Error).message); }
  }, [setStatus]);
  useEffect(() => { void load(); }, [load]);
  if (!status) return <div className="cfg-card connector-form" role="status">{error || 'Loading connections…'}{error && <button className="cfg-btn cfg-btn--secondary connector-save" onClick={() => void load()}>Retry</button>}</div>;
  const kinds = onlyKind ? [onlyKind] : (Object.keys(sections) as ConnectorKind[]);
  return <>{kinds.map(kind =>
    <ConnectorSection key={kind} kind={kind} accounts={status[kind === 'web_search' ? 'webSearch' : kind].accounts} envProvider={kind === 'web_search' ? status.webSearch.envProvider : null} autoOpenWhenEmpty={autoOpenWhenEmpty} busy={busy} setBusy={setBusy} setStatus={setStatus} />
  )}</>;
}

interface SectionProps {
  kind: ConnectorKind; accounts: ConnectorAccount[]; envProvider: WebSearchProvider | null;
  autoOpenWhenEmpty?: boolean;
  busy: boolean; setBusy: (busy: boolean) => void; setStatus: (status: ConnectorStatus) => void;
}
function ConnectorSection({ kind, accounts, envProvider, autoOpenWhenEmpty = false, busy, setBusy, setStatus }: SectionProps) {
  const bots = useStore((s) => s.bots);
  const [editing, setEditing] = useState<string | null>(() => (autoOpenWhenEmpty && accounts.length === 0 ? 'new' : null));
  const [accessOpen, setAccessOpen] = useState<string | null>(null);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof configApi.emailServerSettings>>>();
  const [note, setNote] = useState('');
  const [failed, setFailed] = useState(false);
  const account = accounts.find(a => a.id === editing);
  const { title, item, hint } = sections[kind];
  async function run(task: () => Promise<string>) {
    setBusy(true); setNote(''); setFailed(false);
    try { setNote(await task()); }
    catch (e) { setFailed(true); setNote((e as Error).message); }
    finally { setBusy(false); }
  }
  function openEditor(a?: ConnectorAccount) {
    setNote('');
    if (kind === 'email' && a && a.authType !== 'microsoft') {
      void run(async () => { setSettings(await configApi.emailServerSettings(a.id)); setEditing(a.id); return ''; });
    } else { setSettings(undefined); setEditing(a?.id ?? 'new'); }
  }
  function save(result: () => Promise<ConnectorStatus>) {
    void run(async () => {
      setStatus(await result()); setEditing(null);
      return account ? 'Changes saved.' : 'Connection added.';
    });
  }
  const onMicrosoftConnected = useCallback((address: string) => {
    setEditing(null);
    configApi.connectors().then(s => { setStatus(s); setFailed(false); setNote(`Connected ${address}.`); })
      .catch(e => { setFailed(true); setNote(e.message); });
  }, [setStatus]);
  return <section className="cfg-section" aria-labelledby={`${kind}-heading`}>
    <h2 className="cfg-section__label" id={`${kind}-heading`}>{title}</h2>
    <div className="cfg-card connector-form">
      <p className="cfg-field__hint">{hint}</p>
      {accounts.map(a => {
        const identity = a.address || (a.login ? `@${a.login}` : a.provider ? names[a.provider] : '');
        const restricted = Array.isArray(a.allowedBotIds);
        const allowedCount = restricted ? a.allowedBotIds!.length : null;
        const accessChip = !restricted ? null : allowedCount === 0 ? 'No bots' : `${allowedCount} bot${allowedCount === 1 ? '' : 's'}`;
        return <div className="connector-account" key={a.id}>
          <div className="connector-account__header">
            <div className="cfg-row__text"><div className="cfg-row__title">{a.label}</div>{identity && ![identity, a.login].includes(a.label) && <div className="cfg-row__sub">{identity}</div>}</div>
            {a.primary && <span className="cfg-chip cfg-chip--muted">Primary</span>}
            {accessChip && <span className="cfg-chip cfg-chip--muted">{accessChip}</span>}
            <Switch label={`Enable ${a.label}`} on={a.enabled} disabled={busy} onChange={enabled => void run(async () => { setStatus(await configApi.toggleConnector(kind, a.id, enabled)); return `${a.label} ${enabled ? 'enabled' : 'disabled'}.`; })} />
          </div>
          {a.provider === 'tavily' && <TavilyPlanUsage account={a} />}
          <div className="connector-actions">
            {!a.primary && a.enabled && <button className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void run(async () => { setStatus(await configApi.primaryConnector(kind, a.id)); return `${a.label} is now primary.`; })}>Make primary</button>}
            <button className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => setAccessOpen(accessOpen === a.id ? null : a.id)}>{accessOpen === a.id ? 'Hide bot access' : 'Bot access'}</button>
            <button className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void run(() => testAccount(kind, a.id))}>Test</button>
            <button className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => openEditor(a)}>{a.authType === 'microsoft' ? 'Reconnect' : 'Edit'}</button>
            <ConfirmButton disabled={busy} confirmLabel="Confirm removal" onConfirm={() => run(async () => { setStatus(await configApi.deleteConnector(kind, a.id)); if (editing === a.id) setEditing(null); return `Removed ${a.label}.`; })}>Remove</ConfirmButton>
          </div>
          {accessOpen === a.id && (
            <div className="connector-editor" style={{ marginTop: 10 }}>
              <div className="connector-actions">
                <button type="button" className={`cfg-btn ${!restricted ? 'cfg-btn--primary' : 'cfg-btn--secondary'}`} disabled={busy}
                  onClick={() => void run(async () => { setStatus(await configApi.setConnectorBots(kind, a.id, null)); return `All bots can now use ${a.label}.`; })}>
                  All bots
                </button>
                <button type="button" className={`cfg-btn ${restricted ? 'cfg-btn--primary' : 'cfg-btn--secondary'}`} disabled={busy}
                  onClick={() => void run(async () => { setStatus(await configApi.setConnectorBots(kind, a.id, restricted ? a.allowedBotIds! : [])); return `Restricted ${a.label} to selected bots only.`; })}>
                  Selected bots only
                </button>
              </div>
              {restricted && (
                bots.length === 0 ? <p className="cfg-field__hint">No bots found.</p> : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <p className="cfg-field__hint">{allowedCount === 0 ? 'No bots can use this account until you check one below.' : 'Only checked bots can use this account.'}</p>
                    {bots.map((bot) => {
                      const checked = a.allowedBotIds!.includes(bot.id);
                      return (
                        <label key={bot.id} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                          <input type="checkbox" disabled={busy} checked={checked} onChange={() => {
                            const next = checked ? a.allowedBotIds!.filter((id) => id !== bot.id) : [...a.allowedBotIds!, bot.id];
                            void run(async () => {
                              setStatus(await configApi.setConnectorBots(kind, a.id, next));
                              return checked ? `Removed ${bot.name} from ${a.label}.` : `Allowed ${bot.name} to use ${a.label}.`;
                            });
                          }} />
                          <span>{bot.name}</span>
                        </label>
                      );
                    })}
                  </div>
                )
              )}
            </div>
          )}
        </div>;
      })}
      {envProvider && <div className="cfg-row__sub">{names[envProvider]} is available from server settings when all saved connectors are off.</div>}
      {envProvider === 'tavily' && <TavilyPlanUsage />}
      {kind === 'web_search' && <WebSearchBudgets />}
      {editing ? <div className="connector-editor">
        <div className="connector-account__header"><strong>{account ? `Edit ${account.label}` : `Add ${item}`}</strong><button type="button" className="link-btn" disabled={busy} onClick={() => { setEditing(null); setNote(''); }}>Cancel</button></div>
        {kind === 'email' ? <EmailConnectionForm key={editing} account={account} settings={settings} busy={busy}
          onSave={setup => save(() => configApi.saveConnectorAccount('email', { ...setup, label: account?.label, enabled: account?.enabled ?? true }, account?.id))}
          onMicrosoftConnected={onMicrosoftConnected} />
          : <ServiceForm key={editing} kind={kind} account={account} busy={busy} save={save} test={fn => void run(fn)} />}
      </div> : <button type="button" className="cfg-btn cfg-btn--secondary connector-save" disabled={busy} onClick={() => openEditor()}>Add {item}</button>}
      {note && <p className="cfg-field__hint" role={failed ? 'alert' : 'status'}>{note}</p>}
    </div>
  </section>;
}

function ServiceForm({ kind, account, busy, save, test }: {
  kind: Exclude<ConnectorKind, 'email'>; account?: ConnectorAccount; busy: boolean;
  save: (fn: () => Promise<ConnectorStatus>) => void; test: (fn: () => Promise<string>) => void;
}) {
  const [provider, setProvider] = useState<WebSearchProvider>(account?.provider ?? 'tavily');
  const [label, setLabel] = useState(account?.label ?? '');
  const [secret, setSecret] = useState('');
  const value = secret.trim();
  const webInput = provider === 'searxng' ? { provider, baseUrl: value } : { provider, apiKey: value };
  const valid = kind === 'github' ? value.length >= 10 : kind === 'web_search' && provider !== 'searxng' ? value.length >= 8 : !!value;
  const common = { label: label.trim() || undefined, enabled: account?.enabled ?? true };
  const fieldLabel = kind === 'calendar' ? 'Private HTTPS ICS URL' : kind === 'github' ? 'Personal access token' : provider === 'searxng' ? 'SearXNG URL' : 'API key';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (kind === 'calendar') save(() => configApi.saveConnectorAccount(kind, { ...common, url: value }, account?.id));
    if (kind === 'github') save(() => configApi.saveConnectorAccount(kind, { ...common, token: value }, account?.id));
    if (kind === 'web_search') save(() => configApi.saveConnectorAccount(kind, { ...common, ...webInput }, account?.id));
  };
  async function testInput() {
    if (kind === 'calendar') return `Calendar verified. Upcoming events: ${(await configApi.testCalendar(value)).events}.`;
    if (kind === 'github') return `Token verified for @${(await configApi.testGitHub(value)).login}.`;
    return `Search verified with ${(await configApi.testWebSearch(webInput)).results} results.`;
  }
  return <form className="connector-editor" onSubmit={submit}>
    {kind === 'github' && <p className="cfg-field__hint">Use a token from the account you want to connect. <a href="https://github.com/settings/tokens" target="_blank" rel="noreferrer">Manage GitHub tokens ↗</a></p>}
    {kind === 'calendar' && <p className="cfg-field__hint">Copy the private iCal subscription link from your calendar’s sharing settings.</p>}
    <div className="cfg-grid">
      <Field label="Connection name (optional)" htmlFor={`${kind}-name`}><input id={`${kind}-name`} className="text-input" maxLength={80} value={label} onChange={e => setLabel(e.target.value)} placeholder={kind === 'calendar' ? 'Work calendar' : 'Work'} /></Field>
      {kind === 'web_search' && <Field label="Search provider" htmlFor="search-provider"><select id="search-provider" className="text-input" value={provider} onChange={e => { setProvider(e.target.value as WebSearchProvider); setSecret(''); }}>
        {Object.entries(names).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select></Field>}
      <Field label={fieldLabel} htmlFor={`${kind}-secret`} hint={account ? 'Re-enter the credential to save changes.' : undefined}>
        <input className="text-input" id={`${kind}-secret`} autoComplete="new-password" required type={kind === 'web_search' && provider === 'searxng' ? 'url' : 'password'} value={secret} onChange={e => setSecret(e.target.value)} />
      </Field>
    </div>
    <div className="connector-actions">
      <button className="cfg-btn cfg-btn--primary" type="submit" disabled={busy || !valid}>{account ? 'Save changes' : 'Connect'}</button>
      <button className="cfg-btn cfg-btn--secondary" type="button" disabled={busy || !valid} onClick={() => test(testInput)}>Test connection</button>
    </div>
  </form>;
}
