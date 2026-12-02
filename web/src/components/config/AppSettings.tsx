import { SharedMemoryPanel } from './SharedMemoryPanel';
import { AccountConnections } from './AccountConnections';
import { ConnectorAccounts } from './ConnectorAccounts';
import { ModelRankings } from './ModelRankings';
import { ServerUsagePanel } from './ServerUsagePanel';
import { DownloadButton } from '../DownloadButton';

import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Bot, PermissionMode, Toolkit } from '@shared/types';
import { PERMISSION_MODE_HINT, PERMISSION_MODE_LABEL, PERMISSION_MODE_OPTIONS } from '../../lib/permissionModes';
import { MEMORY_BACKEND_LABEL, MEMORY_BACKEND_OPTIONS, normalizeMemoryBackend } from '../../lib/memoryBackends';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { configApi, type ComputerDetails, type ConnectorKind, type ConnectorStatus, type GoogleAccountSummary, type GoogleStatus, type PrivacyPatch, type PrivacyPayload, type SharingProvider } from '../../lib/configApi';
import { useStore } from '../../store';
import { relativeShort } from '../../lib/time';
import { useConfigUI, type AppSection, type BuiltInAppId, type Theme } from '../../configStore';
import { getTtsEngine, setTtsEngine, type TtsEngine } from '../../lib/speech';
import { computerStatusText } from '../DetailsPanel';
import { Icon } from '../Icon';
import { ToolkitLogo } from '../ToolkitLogo';
import { Glyph } from './glyphs';
import { ConfirmButton, Field, Switch, Segmented } from './ui';
import { useSuggestedPromptsEnabled } from '../../lib/quickActions';


const SECTIONS: { id: AppSection; label: string; keywords?: string }[] = [
  { id: 'general', label: 'General', keywords: 'theme voice notifications' },
  { id: 'mac', label: 'Mac Control', keywords: 'mac control companion background cursor cua driver apple desktop screen click type apps bots' },
  { id: 'models', label: 'AI models', keywords: 'chatgpt gemini claude llm rankings memory' },
  { id: 'connectors', label: 'Connections', keywords: 'email gmail github calendar web search oauth' },
  { id: 'computer', label: 'Computer', keywords: 'oracle server ram ssd disk storage usage graph history desktop screen wake sleep' },
  { id: 'permissions', label: 'Permissions', keywords: 'action gate approval allow risky' },
  { id: 'apps', label: 'Connected apps', keywords: 'composio catalog integrations' },
  { id: 'privacy', label: 'Privacy', keywords: 'incognito redact export delete retention vault' },
  { id: 'account', label: 'Account', keywords: 'sign out logout backup' },
];

/** Full-window settings page, opened from the account menu. */
export function AppSettings() {
  const section = useConfigUI((s) => s.appSettings);
  const close = useConfigUI((s) => s.closeAppSettings);
  const open = useConfigUI((s) => s.openAppSettings);
  const [settingsSearch, setSettingsSearch] = useState('');
  const q = settingsSearch.trim().toLowerCase();
  const matchingSections = SECTIONS.filter(
    (s) => s.label.toLowerCase().includes(q) || (s.keywords && s.keywords.includes(q)),
  );
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.modal-root')) { e.preventDefault(); close(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [close]);
  if (!section) return null;
  return createPortal(
    <div className="app-settings" role="dialog" aria-modal="true" aria-label="Settings">
      <aside className="app-settings__nav">
        <button type="button" className="app-settings__back" onClick={close}><Glyph name="arrow_left" size={14} /> Back to Bots</button>
        <div className="app-settings__heading"><span>MY ASSISTANT</span><strong>Settings</strong></div>
        <label className="settings-search"><Icon name="search" size={16}/><input type="search" aria-label="Search settings" placeholder="Find a setting…" value={settingsSearch} onChange={e => setSettingsSearch(e.target.value)}/></label>
        <nav className="settings-sections" aria-label="Settings sections">{matchingSections.map((s) => (
          <button key={s.id} type="button" className={`cfg-nav__item${section === s.id ? ' is-active' : ''}`} onClick={() => { open(s.id); setSettingsSearch(''); }} aria-current={section === s.id || undefined}>
            {s.label}
          </button>
        ))}</nav>
        {!matchingSections.length && <p className="settings-no-results" role="status">No matching settings. Try “models”, “privacy” or “connections”.</p>}
      </aside>
      <div className="app-settings__main">
        <button type="button" className="app-settings__close icon-btn" onClick={close} aria-label="Close settings" title="Close (Esc)"><Icon name="close" opacity={0.8} /></button>
        <div className="app-settings__page">
          {section === 'general' && <GeneralSection />}
          {section === 'mac' && <MacControlSection />}
          {section === 'models' && <ModelsSection />}
          {section === 'connectors' && <ConnectorsSection />}
          {section === 'computer' && <ComputerSection />}
          {section === 'permissions' && <PermissionsSection />}
          {section === 'apps' && <AppsSection />}
          {section === 'privacy' && <PrivacySection />}
          {section === 'account' && <AccountSection />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const SETUP_APPS: { id: BuiltInAppId; kind?: ConnectorKind; name: string; logo: string; description: string }[] = [
  { id: 'email', kind: 'email', name: 'Gmail & email', logo: '/assets/apps/gmail.svg', description: 'Read inboxes, draft messages, and send with approval.' },
  { id: 'github', kind: 'github', name: 'GitHub', logo: '/assets/apps/github.svg', description: 'Work with repositories, issues, and pull requests.' },
  { id: 'calendar', kind: 'calendar', name: 'Calendar', logo: '/assets/apps/calendar.svg', description: 'Read events from a private calendar link.' },
  { id: 'google', name: 'Google Workspace', logo: '/assets/apps/google-workspace.svg', description: 'Sign in to connect Gmail and Google Calendar.' },
  { id: 'webSearch', kind: 'web_search', name: 'Web Search', logo: '/assets/apps/web-search.svg', description: 'Connect Tavily, Serper, Brave Search, or SearXNG.' },
];

function ConnectorsSection({ appPicker = false }: { appPicker?: boolean }) {
  const appSetupTarget = useConfigUI((s) => s.appSetupTarget);
  const clearAppSetupTarget = useConfigUI((s) => s.clearAppSetupTarget);
  const [selectedApp, setSelectedApp] = useState<BuiltInAppId | null>(() => (appPicker ? appSetupTarget : null));
  const [status, setStatus] = useState<ConnectorStatus | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => configApi.connectors().then(setStatus).catch((error) => setNote(error.message)), []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!appPicker || !appSetupTarget) return;
    setSelectedApp(appSetupTarget);
    clearAppSetupTarget();
  }, [appPicker, appSetupTarget, clearAppSetupTarget]);

  const selectedEntry = SETUP_APPS.find((a) => a.id === selectedApp);
  return <>
    {appPicker ? (
      <section className="cfg-section" aria-label="Available app connections">
        <div className="cfg-card">
          {SETUP_APPS.map((app) => {
            const connection = status?.[app.id];
            const connected = !!(connection && ('connected' in connection ? connection.connected : connection.enabled));
            return (
              <div className="cfg-row" key={app.id}>
                <ToolkitLogo name={app.name} logo={app.logo} size={32} radius={8} />
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{app.name}</div>
                  <div className="cfg-row__sub">{app.description}</div>
                </div>
                {connected && <span className="cfg-chip">Connected</span>}
                <button type="button" className="cfg-btn cfg-btn--secondary" aria-label={`${connected ? 'Manage' : 'Set up'} ${app.name}`}
                  aria-expanded={selectedApp === app.id} aria-controls={selectedApp === app.id ? 'connected-app-setup' : undefined}
                  onClick={() => setSelectedApp((current) => current === app.id ? null : app.id)}>
                  {selectedApp === app.id ? 'Hide' : connected ? 'Manage' : 'Set up'}
                </button>
              </div>
            );
          })}
        </div>
      </section>
    ) : <>
      <PageHead title="Connections" sub="Connect Web Search, Email, GitHub, and Calendar. Sending emails still always asks for your approval." />
      <AiModelsLink compact />
    </>}
    <div id={appPicker ? 'connected-app-setup' : undefined} className="connector-setups">
      {appPicker ? (
        selectedEntry ? (
          selectedEntry.kind
            ? <ConnectorAccounts key={selectedEntry.kind} onlyKind={selectedEntry.kind} autoOpenWhenEmpty onStatusChange={setStatus} />
            : <GoogleConnectCard onChange={load} />
        ) : null
      ) : (
        <>
          <ConnectorAccounts onStatusChange={setStatus} />
          <GoogleConnectCard onChange={load} />
        </>
      )}
      {note ? <div className="cfg-field__hint" role="status">{note}</div> : null}
    </div>
  </>;
}

function googleTokenBadge(status: Pick<GoogleAccountSummary, 'daysRemaining' | 'needsReconnect' | 'reconnectReason'> & { connected?: boolean }): { label: string; tone: 'muted' | 'warn' | 'danger' } | null {
  if (status.connected === false || status.daysRemaining == null) return null;
  if (status.reconnectReason === 'expired') return { label: 'Expired — reconnect', tone: 'danger' };
  const unit = status.daysRemaining === 1 ? 'day' : 'days';
  const label = `Expires in ${status.daysRemaining} ${unit}`;
  return { label, tone: status.needsReconnect ? 'warn' : 'muted' };
}

/** Gmail + Google Calendar through one or more Google Cloud OAuth clients. Supports multiple Google accounts and OAuth clients. */
function GoogleConnectCard({ onChange }: { onChange: () => void }) {
  const [status, setStatus] = useState<GoogleStatus | null>(null);
  const [form, setForm] = useState({ label: '', clientId: '', clientSecret: '' });
  const [selectedClientId, setSelectedClientId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const load = useCallback(() => configApi.googleStatus().then((s) => { setStatus(s); return s; }).catch((e) => { setNote((e as Error).message); return null; }), []);
  useEffect(() => { void load(); }, [load]);

  // Listen for instant postMessage from the OAuth popup window.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== location.origin) return;
      if (e.data?.type !== 'myassistant:google-oauth') return;
      setAuthUrl(null);
      if (e.data.ok) {
        void load().then(() => {
          setNote(`Google connected${e.data.email ? ` as ${e.data.email}` : ''}.`);
          onChange();
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [load, onChange]);

  // Fallback poll while waiting for a full-tab redirect (e.g. iPhone/Safari).
  useEffect(() => {
    if (!authUrl) return;
    const prevCount = status?.accounts?.length ?? (status?.connected ? 1 : 0);
    const prevConnectedAt = status?.connectedAt ?? 0;
    const t = setInterval(() => {
      void load().then((s) => {
        if (!s) return;
        const nextCount = s.accounts?.length ?? (s.connected ? 1 : 0);
        if (nextCount > prevCount || (s.connectedAt && s.connectedAt > prevConnectedAt)) {
          setAuthUrl(null);
          setNote(`Google connected${s.email ? ` as ${s.email}` : ''}.`);
          onChange();
        }
      });
    }, 3000);
    return () => clearInterval(t);
  }, [authUrl, load, onChange, status?.accounts?.length, status?.connected, status?.connectedAt]);

  const run = async (fn: () => Promise<unknown>) => { setBusy(true); setNote(null); try { await fn(); await load(); } catch (e) { setNote((e as Error).message); } finally { setBusy(false); } };
  const copy = (text: string) => { void navigator.clipboard?.writeText(text).then(() => setNote('Redirect URI copied.')).catch(() => setNote(text)); };
  const redirect = status?.redirectUri ?? `${location.origin}/api/google/oauth/callback`;
  const clients = status?.clients ?? [];
  const defaultClient = clients.find((c) => c.isDefault) ?? clients[0];
  const activeClientId = clients.some((c) => c.id === selectedClientId) ? selectedClientId : (defaultClient?.id ?? '');
  const clientLabel = (id: string | null) => clients.find((c) => c.id === id)?.label ?? null;
  const accounts: GoogleAccountSummary[] = status?.accounts ?? (status?.connected ? [{
    id: 'primary',
    clientId: null,
    email: status.email ?? 'Google account',
    isPrimary: true,
    connectedAt: status.connectedAt,
    tokenIssuedAt: status.tokenIssuedAt,
    expiresAt: status.expiresAt,
    daysRemaining: status.daysRemaining,
    needsReconnect: status.needsReconnect,
    reconnectReason: status.reconnectReason,
    gmail: status.gmail,
    calendar: status.calendar,
  }] : []);

  const startSignIn = async (opts: { loginHint?: string; accountId?: string; clientId?: string } = {}) => {
    // Open popup synchronously inside user click so Safari/Chrome don't block it.
    const w = 520;
    const h = 660;
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 2));
    const popup = window.open('about:blank', 'myassistant-google-oauth', `popup=yes,width=${w},height=${h},left=${left},top=${top}`);
    setBusy(true);
    setNote(null);
    try {
      const clientId = opts.clientId ?? (activeClientId || undefined);
      const { url } = await configApi.googleStart({ ...opts, ...(clientId ? { clientId } : {}) });
      setAuthUrl(url);
      if (popup && !popup.closed) {
        popup.location.href = url;
        popup.focus();
      }
    } catch (e) {
      if (popup && !popup.closed) popup.close();
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleClientJsonFile = async (file: File | null) => {
    if (!file) return;
    const text = await file.text();
    await run(async () => {
      await configApi.googleSaveClientJson(text, form.label.trim() || undefined);
      setForm((prev) => ({ ...prev, label: '' }));
      setNote('OAuth client JSON imported (encrypted). Click “Sign in with Google” to connect your Gmail & Calendar.');
    });
  };

  return (
    <section className="cfg-section" id="google-oauth-connections">
      <div className="cfg-section__label">Google Cloud OAuth (Calendar + Multi-Gmail)</div>
      <div className="cfg-card connector-form">
        <div className="cfg-chip cfg-chip--muted" style={{ marginBottom: 8 }}>Optional — use Email accounts above for App Password or Microsoft sign-in</div>
        {accounts.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 12 }}>
            {accounts.map((acct) => {
              const badge = googleTokenBadge(acct);
              const viaClient = clients.length > 1 ? clientLabel(acct.clientId) : null;
              return (
                <div key={acct.id} style={{ borderBottom: '1px solid var(--border-subtle, rgba(255,255,255,0.08))', paddingBottom: 10 }}>
                  <div className="cfg-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <div className="cfg-row__text">
                      <div className="cfg-row__title" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span>{acct.email}</span>
                        {acct.isPrimary ? <span className="cfg-chip cfg-chip--muted">Primary</span> : null}
                        {badge ? <span className={`cfg-chip cfg-chip--${badge.tone}`}>{badge.label}</span> : null}
                      </div>
                      <div className="cfg-row__sub">
                        {[acct.gmail && 'Gmail (read, search, drafts)', acct.calendar && 'Google Calendar', viaClient && `Client: ${viaClient}`].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {!acct.isPrimary && accounts.length > 1 ? (
                        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void run(async () => { await configApi.googleSetPrimary(acct.id); setNote(`${acct.email} is now your primary Gmail & Calendar.`); onChange(); })}>Make primary</button>
                      ) : null}
                      <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void run(async () => { const r = await configApi.googleTest(acct.id); setNote(`Google works for ${r.email ?? acct.email}.${r.gmail != null ? ` Gmail: ${r.gmail} message(s).` : ''}${r.calendar != null ? ` Calendar: ${r.calendar} event(s) in the next 7 days.` : ''}`); })}>Test</button>
                      <button type="button" className={acct.needsReconnect ? 'cfg-btn cfg-btn--primary' : 'cfg-btn cfg-btn--secondary'} disabled={busy || !status?.clientConfigured} onClick={() => void startSignIn({ loginHint: acct.email, accountId: acct.id, clientId: acct.clientId ?? undefined })}>Reconnect</button>
                      <ConfirmButton disabled={busy} confirmLabel="Disconnect" onConfirm={async () => { await run(async () => { await configApi.googleDisconnectAccount(acct.id); setNote(`Disconnected ${acct.email}.`); onChange(); }); }}>Disconnect</ConfirmButton>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
        <div className="connection-summary">
          <strong>{accounts.length > 0 ? `${accounts.length} Google account${accounts.length > 1 ? 's' : ''} connected` : status?.clientConfigured ? 'Ready to sign in' : 'Connect Gmail & Calendar'}</strong>
          <p>{accounts.length > 0 ? 'Reading email and checking your agenda automatically merges all connected Gmail & Calendar accounts. Sending and creating events uses your Primary account.' : 'Connect one or more Google accounts (and OAuth clients) for Gmail and Calendar. Sending and new events keep their existing approval rules.'}</p>
        </div>
        {status?.clientConfigured ? (
          <div className="cfg-row" style={{ gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
            {clients.length > 1 ? (
              <select className="text-input" aria-label="Google OAuth client" style={{ width: 'auto', minWidth: 180 }} value={activeClientId} onChange={(e) => setSelectedClientId(e.target.value)}>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.label}{c.isDefault ? ' (default)' : ''}</option>)}
              </select>
            ) : null}
            <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={() => void startSignIn()}>
              {accounts.length > 0 ? '+ Add another Gmail & Calendar' : 'Sign in with Google'}
            </button>
          </div>
        ) : null}
        {authUrl ? (
          <p className="cfg-field__hint" role="status" style={{ marginBottom: 10 }}>
            <a className="cfg-btn cfg-btn--primary" href={authUrl} target="_blank" rel="noreferrer noopener">Open Google sign-in →</a>{' '}
            If the popup didn’t open automatically, tap the button above. This card updates by itself as soon as you approve.
          </p>
        ) : null}
        <details className="advanced-settings google-advanced">
          <summary>{clients.length > 0 ? `OAuth clients (${clients.length})` : 'Advanced: set up Google Cloud OAuth client'}</summary>
          {clients.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, margin: '10px 0' }}>
              {clients.map((c) => (
                <div className="connector-account" key={c.id}>
                  <div className="connector-account__header">
                    <div className="cfg-row__text">
                      <div className="cfg-row__title">{c.label}</div>
                      <div className="cfg-row__sub">{c.clientIdHint}{c.source === 'env' ? ' · Server settings' : ''}</div>
                    </div>
                    {c.isDefault ? <span className="cfg-chip cfg-chip--muted">Default</span> : null}
                  </div>
                  <div className="connector-actions">
                    {!c.isDefault ? (
                      <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void run(async () => { await configApi.googleDefaultClient(c.id); setNote(`${c.label} is now the default OAuth client.`); })}>Make default</button>
                    ) : null}
                    <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void startSignIn({ clientId: c.id })}>Sign in with this client</button>
                    {c.source === 'ui' ? (
                      <ConfirmButton disabled={busy} confirmLabel="Remove client" onConfirm={async () => { await run(async () => { await configApi.googleRemoveClient(c.id); setNote(`Removed ${c.label}.`); onChange(); }); }}>Remove</ConfirmButton>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          <ol className="cfg-field__hint" style={{ paddingLeft: 18 }}>
            <li>Open <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noreferrer noopener">Google Cloud Credentials ↗</a> (enable <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noreferrer noopener">Gmail API</a> and <a href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com" target="_blank" rel="noreferrer noopener">Calendar API</a>).</li>
            <li>In <b>OAuth consent screen</b>, add every Gmail address you want to connect under <b>Test users</b>.</li>
            <li>Create a <b>Web application</b> OAuth client with Authorized redirect URI: <code>{redirect}</code> <button type="button" className="link-btn" onClick={() => copy(redirect)}>Copy</button></li>
            <li>Download the <code>client_secret_*.json</code> file and upload it below (or paste the ID &amp; secret manually).</li>
          </ol>
          <p className="cfg-field__hint">{status?.testingModeNote ?? 'In Testing mode, Google expires the refresh token after 7 days; click Reconnect when that happens.'}</p>
          <div className="cfg-grid" style={{ marginTop: 10 }}>
            <Field label="Client name (optional)" htmlFor="google-client-label"><input id="google-client-label" className="text-input" maxLength={80} value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="Personal / Work" /></Field>
            <Field label="Client ID" htmlFor="google-client-id"><input id="google-client-id" className="text-input" autoComplete="off" value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} placeholder="1234-abc.apps.googleusercontent.com" /></Field>
            <Field label="Client secret" htmlFor="google-client-secret"><input id="google-client-secret" className="text-input" type="password" autoComplete="off" value={form.clientSecret} onChange={(e) => setForm({ ...form, clientSecret: e.target.value })} placeholder="GOCSPX-…" /></Field>
          </div>
          <div className="cfg-row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy || !form.clientId.trim() || !form.clientSecret.trim()} onClick={() => void run(async () => { await configApi.googleSaveClient(form.clientId.trim(), form.clientSecret.trim(), form.label.trim() || undefined); setForm({ label: '', clientId: '', clientSecret: '' }); setNote('OAuth client saved (encrypted). Now click “Sign in with Google”.'); })}>{clients.length > 0 ? 'Add OAuth client' : 'Save client'}</button>
            <label className="cfg-btn cfg-btn--secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              Upload client_secret_*.json
              <input type="file" accept=".json,application/json" style={{ display: 'none' }} disabled={busy} onChange={(e) => { void handleClientJsonFile(e.target.files?.[0] ?? null); e.target.value = ''; }} />
            </label>
          </div>
        </details>
        {note ? <div className="cfg-field__hint" role="status">{note}</div> : null}
      </div>
    </section>
  );
}

/** Short pointer used from General and Connections so the AI setup lives in one place. */
function AiModelsLink({ compact = false }: { compact?: boolean }) {
  const open = useConfigUI((s) => s.openAppSettings);
  if (compact) return <button type="button" className="cfg-btn cfg-btn--secondary connection-model-link" onClick={() => open('models')}>AI accounts & models →</button>;
  return (
    <section className="cfg-section">
      <div className="cfg-card">
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">AI models</div>
            <div className="cfg-row__sub">ChatGPT, Gemini, Claude and your own API keys are set up in Settings → AI models.</div>
          </div>
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => open('models')}>Open AI models</button>
        </div>
      </div>
    </section>
  );
}

function ModelsSection() {
  return (
    <>
      <PageHead title="AI models" sub="Connect multiple accounts, choose which one each chat uses, and keep your shared memory across providers." />
      <AccountConnections />
      <ModelRankings />
      <SharedMemoryPanel />
    </>
  );
}

function PageHead({ title, sub }: { title: string; sub?: string }) {
  return (
    <div className="app-settings__head">
      <h1>{title}</h1>
      {sub && <p>{sub}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------

function ThemeTile({ value, label, current, onPick }: { value: Theme; label: string; current: Theme; onPick: (t: Theme) => void }) {
  return (
    <button type="button" role="radio" aria-checked={current === value} className={`theme-tile${current === value ? ' is-active' : ''}`} onClick={() => onPick(value)}>
      <span className={`theme-tile__art is-${value}`} aria-hidden>
        <span className="theme-tile__side" />
        <span className="theme-tile__pane"><i /><i /><b /></span>
      </span>
      <span className="theme-tile__label">{label}</span>
    </button>
  );
}

function GeneralSection() {
  const theme = useConfigUI((s) => s.theme);
  const setTheme = useConfigUI((s) => s.setTheme);
  return (
    <>
      <PageHead title="General" /><AiModelsLink /><PushSettings />
      <section className="cfg-section">
        <div className="cfg-section__label">Theme</div>
        <div className="theme-tiles" role="radiogroup" aria-label="Theme">
          <ThemeTile value="system" label="System" current={theme} onPick={setTheme} />
          <ThemeTile value="light" label="Light" current={theme} onPick={setTheme} />
          <ThemeTile value="dark" label="Dark" current={theme} onPick={setTheme} />
        </div>
        <div className="cfg-field__hint">System follows your device’s light or dark setting.</div>
      </section>
      <SuggestedPromptsSettings />
      <SpokenVoiceSettings />
    </>
  );
}

function SuggestedPromptsSettings() {
  const [on, setOn] = useSuggestedPromptsEnabled();
  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Chat</div>
      <div className="cfg-card">
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Show suggested prompts</div>
            <div className="cfg-row__sub">Starter chips above the message box in empty chats. You can also hide them with the × next to the chips.</div>
          </div>
          <Switch on={on} label="Show suggested prompts" onChange={setOn} />
        </div>
      </div>
    </section>
  );
}

function SpokenVoiceSettings() {
  const [engine, setEngine] = useState<TtsEngine>(() => getTtsEngine());
  const choose = (value: TtsEngine) => {
    setEngine(value);
    setTtsEngine(value);
  };
  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Spoken voice</div>
      <div className="cfg-card">
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Read-aloud and Talk</div>
            <div className="cfg-row__sub">Natural uses a free voice running on your server. Device uses the built-in voice on this computer or phone if the natural voice is unavailable.</div>
          </div>
        </div>
        <Segmented
          label="Spoken voice"
          value={engine}
          options={[{ value: 'kokoro', label: 'Natural (Kokoro)' }, { value: 'device', label: 'Device voice' }]}
          onChange={choose}
        />
      </div>
    </section>
  );
}

type PushConfig = { configured: boolean; publicKey: string | null; subscriptions: number };
const pushRequest = async <T,>(path: string, method = 'GET', body?: unknown): Promise<T> => {
  const response = await fetch(`/api${path}`, { method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(data.error || 'The request failed.');
  return data;
};
const vapidBytes = (value: string) => {
  const base64 = `${value.replace(/-/g, '+').replace(/_/g, '/')}${'='.repeat((4 - value.length % 4) % 4)}`;
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
};

interface NativeNotificationsBridge {
  getStatus(): Promise<{ supported?: boolean; enabled?: boolean; permission?: string; platform?: string; error?: string }>;
  enable(): Promise<{ enabled?: boolean; error?: string }>;
  disable(): Promise<{ enabled?: boolean; error?: string }>;
  sendTest(): Promise<{ ok?: boolean; error?: string }>;
}

const getNativeNotifBridge = (): NativeNotificationsBridge | null =>
  ((window as unknown as { AssistantNativeNotifications?: NativeNotificationsBridge }).AssistantNativeNotifications) ?? null;

function PushSettings() {
  const [config, setConfig] = useState<PushConfig | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const nativeBridge = getNativeNotifBridge();
  const webPushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const supported = Boolean(nativeBridge) || webPushSupported;
  const refresh = useCallback(async () => {
    if (nativeBridge) {
      const st = await nativeBridge.getStatus();
      setEnabled(Boolean(st?.enabled));
      setConfig({ configured: true, publicKey: 'native', subscriptions: st?.enabled ? 1 : 0 });
      return;
    }
    const next = await pushRequest<PushConfig>('/push/config');
    setConfig(next);
    if (webPushSupported) setEnabled(Boolean((await navigator.serviceWorker.ready).pushManager && await (await navigator.serviceWorker.ready).pushManager.getSubscription()));
  }, [nativeBridge, webPushSupported]);
  useEffect(() => {
    void refresh().catch((error) => setNote((error as Error).message));
    const onNativeUpdate = () => { void refresh().catch(() => {}); };
    window.addEventListener('assistant-native-notifications-updated', onNativeUpdate);
    return () => window.removeEventListener('assistant-native-notifications-updated', onNativeUpdate);
  }, [refresh]);
  const activate = async () => {
    setBusy(true); setNote(null);
    try {
      if (nativeBridge) {
        const res = await nativeBridge.enable();
        if (res?.error) throw new Error(res.error);
        await refresh();
        setNote('Notifications turned on for this device (with inline reply in the notification bar).');
        return;
      }
      if (!config?.publicKey) throw new Error('Notifications aren’t set up on the server.');
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Permission denied in this device’s settings.');
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription() ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidBytes(config.publicKey) });
      setConfig(await pushRequest<PushConfig>('/push/subscribe', 'POST', subscription.toJSON()));
      setEnabled(true); setNote('Notifications turned on for this device.');
    } catch (error) { setNote((error as Error).message); }
    finally { setBusy(false); }
  };
  const deactivate = async () => {
    setBusy(true); setNote(null);
    try {
      if (nativeBridge) {
        await nativeBridge.disable();
        setEnabled(false); await refresh(); setNote('Notifications turned off for this device.');
        return;
      }
      const subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (subscription) { await pushRequest('/push/subscribe', 'DELETE', { endpoint: subscription.endpoint }); await subscription.unsubscribe(); }
      setEnabled(false); await refresh(); setNote('Notifications turned off for this device.');
    } catch (error) { setNote((error as Error).message); }
    finally { setBusy(false); }
  };
  const test = async () => {
    setBusy(true); setNote(null);
    try {
      if (nativeBridge) {
        const res = await nativeBridge.sendTest();
        if (res?.error) throw new Error(res.error);
        setNote('Test notification sent — pull down or long-press the banner to reply inline.');
        return;
      }
      await pushRequest('/push/test', 'POST'); setNote('Test notification sent.');
    }
    catch (error) { setNote((error as Error).message); }
    finally { setBusy(false); }
  };
  return <section className="cfg-section" data-native-notif-upgraded="1">
    <div className="cfg-section__label">Notifications</div>
    <div className="cfg-card"><div className="cfg-row"><div className="cfg-row__text">
      <div className="cfg-row__title">Notifications on this device</div>
      <div className="cfg-row__sub">{!supported ? 'This browser doesn’t support Web Push.' : enabled ? (nativeBridge ? 'On. You’ll receive native banners with inline reply for messages, approvals, reminders and tasks.' : 'On. You’ll be notified about results, errors, approvals and reminders.') : 'Off on this device.'}</div>
    </div>
      {supported && (nativeBridge || config?.configured) ? <button type="button" className={`cfg-btn ${enabled ? 'cfg-btn--secondary' : 'cfg-btn--primary'}`} disabled={busy} onClick={() => void (enabled ? deactivate() : activate())}>{busy ? 'Please wait…' : enabled ? 'Turn off' : 'Turn on notifications'}</button> : null}
      {enabled ? <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void test()}>Test</button> : null}
    </div>{note ? <div className="cfg-field__hint push-note" role="status">{note}</div> : null}</div>
    <div className="cfg-field__hint">{nativeBridge ? 'Pull down or long-press any notification banner on iPhone (or click Reply on Mac) to answer or approve actions directly.' : 'On iPhone: with iOS 16.4 or later, open the site from its Home Screen icon, then turn this on here.'}</div>
  </section>;
}

// ---------------------------------------------------------------------------

const screenLabel = (id: string) => (id === 'default' ? 'Main screen' : `Screen ${Number(id.replace('screen-', '')) - 98 || id}`);

const MAC_CAPABILITY_ROWS = [
  ['computer', 'View Mac screen & background windows', 'Required for Cua Driver window snapshots and screen viewing.'],
  ['computer.input', 'Use Mac mouse & keyboard (background cursor)', 'Lets Bots click and type in a background window without moving your pointer.'],
  ['apps', 'Open & quit Mac apps in the background', 'Lets Bots launch closed apps or quit running apps in the background.'],
  ['browser', 'Open websites in Mac browser', 'Opens HTTP(S) links in your default Mac browser.'],
  ['shell', 'Run terminal commands on Mac', 'Runs bounded shell commands on your paired Mac.'],
  ['files.read', 'Read approved Mac folders', 'Reads files strictly inside folders you approve below.'],
  ['files.write', 'Edit approved Mac folders', 'Creates or updates files strictly inside folders you approve below.'],
] as const;

function MacControlSection() {
  const bots = useStore((s) => s.bots).filter((b) => b.kind !== 'room');
  const [connected, setConnected] = useState(false);
  const [paired, setPaired] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [deviceName, setDeviceName] = useState<string | null>(null);
  const [cuaInstalled, setCuaInstalled] = useState(false);
  const [grants, setGrants] = useState<Record<string, boolean>>({});
  const [roots, setRoots] = useState<string[]>([]);
  const [newRoot, setNewRoot] = useState('');
  const [tcc, setTcc] = useState<{ accessibility?: boolean; screenRecording?: boolean; guidance?: { accessibility?: string; screenRecording?: string } } | null>(null);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [botBusy, setBotBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [botNote, setBotNote] = useState<string | null>(null);

  const applyStatus = useCallback((status: any) => {
    setConnected(!!status.connected);
    setPaired(!!status.paired);
    setEnabled(!!status.enabled);
    setDeviceName(status.deviceName ?? null);
    setCuaInstalled(!!status.cuaDriverInstalled);
    setGrants(status.permissions ?? {});
    setRoots(Array.isArray(status.roots) ? status.roots : []);
    setTcc(status.tcc ?? null);
  }, []);

  const macCall = useCallback(async (path: string, body: unknown = {}) => {
    const response = await fetch(`/api/mac-companion/${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? 'Mac companion unavailable');
    return result;
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const status = await macCall('status');
      applyStatus(status);
    } catch (e) {
      setNote((e as Error).message);
    }
  }, [applyStatus, macCall]);

  useEffect(() => {
    void loadStatus();
    const onUpdated = () => { void loadStatus(); };
    window.addEventListener('assistant-mac-companion-updated', onUpdated);
    return () => window.removeEventListener('assistant-mac-companion-updated', onUpdated);
  }, [loadStatus]);

  const broadcastUpdate = () => {
    window.dispatchEvent(new Event('assistant-mac-companion-updated'));
  };

  const setMacEnabled = async (nextEnabled: boolean, nextGrants = grants, nextRoots = roots) => {
    setBusy(true);
    setNote(null);
    try {
      let effectiveGrants = nextGrants;
      if (nextEnabled && !nextGrants['computer'] && !nextGrants['computer.input'] && !nextGrants['apps']) {
        effectiveGrants = {
          ...nextGrants,
          computer: true,
          screenshot: true,
          'computer.input': true,
          input: true,
          mouse: true,
          keyboard: true,
          apps: true,
        };
      }
      const status = await macCall('permissions', { enabled: nextEnabled, permissions: effectiveGrants, roots: nextRoots });
      applyStatus(status);
      setNote(nextEnabled ? 'Mac Control enabled.' : 'Mac Control disabled.');
      broadcastUpdate();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleBotMacControl = async (bot: Bot, on: boolean) => {
    setBotBusy(bot.id);
    setBotNote(null);
    try {
      const { bot: next } = await configApi.updateBot(bot.id, { macControl: on });
      useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === next.id ? next : b)) }));
      setBotNote(`${bot.name}: Mac Control ${on ? 'allowed' : 'disabled'}.`);
    } catch (e) {
      setBotNote((e as Error).message);
    } finally {
      setBotBusy(null);
    }
  };

  const setAllBotsMacControl = async (on: boolean) => {
    setBotBusy('all');
    setBotNote(null);
    try {
      const updated = await Promise.all(bots.map(async (b) => (await configApi.updateBot(b.id, { macControl: on })).bot));
      const byId = new Map(updated.map((b) => [b.id, b]));
      useStore.setState((s) => ({ bots: s.bots.map((b) => byId.get(b.id) ?? b) }));
      setBotNote(on ? 'All Bots are now allowed to use Mac Control.' : 'Mac Control disabled for all Bots.');
    } catch (e) {
      setBotNote((e as Error).message);
    } finally {
      setBotBusy(null);
    }
  };

  const emergencyStop = async () => {
    setBusy(true);
    setNote(null);
    try {
      (window as any).assistantMacCompanion?.emergencyStop?.();
      const status = await macCall('emergency-stop', { reason: 'Emergency stop clicked in Settings' });
      applyStatus(status);
      setNote('Emergency stop activated. All Mac Control permissions turned off.');
      broadcastUpdate();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const startPairing = async () => {
    setBusy(true);
    setNote(null);
    try {
      const res = await macCall('pair/start', { deviceName: 'My Mac' });
      setPairingCode(res.pairingCode);
      if ((window as any).assistantMacCompanion?.pair) {
        (window as any).assistantMacCompanion.pair(res.pairingCode, window.location.origin);
        setNote('Pairing with this Mac…');
      } else {
        setNote('Enter this code in the Mac app (Server → Pair This Mac…).');
      }
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const revokePairing = async () => {
    setBusy(true);
    setNote(null);
    try {
      const status = await macCall('revoke', {});
      applyStatus(status);
      setPairingCode(null);
      setNote('Mac pairing revoked.');
      broadcastUpdate();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const addRoot = async () => {
    const trimmed = newRoot.trim();
    if (!trimmed) return;
    const nextRoots = [...new Set([...roots, trimmed])];
    setNewRoot('');
    await setMacEnabled(enabled, grants, nextRoots);
  };

  const removeRoot = async (target: string) => {
    const nextRoots = roots.filter((r) => r !== target);
    await setMacEnabled(enabled, grants, nextRoots);
  };

  const statusLabel = connected && enabled
    ? 'Enabled · Online'
    : connected
      ? 'Disabled · Standby'
      : paired
        ? `${enabled ? 'Enabled' : 'Disabled'} · Offline`
        : 'Not paired';

  return (
    <>
      <PageHead
        title="Mac Control"
        sub="Let your Bots open, click, type, and quit Mac apps in the background with Cua Driver’s separate cursor while you keep using your mouse and keyboard."
      />
      <section className="cfg-section" aria-label="Mac control status">
        <div className="cfg-section__label">Mac Control (Cua Driver)</div>
        <div className="cfg-card">
          <div className="cfg-row" style={{ flexWrap: 'wrap', gap: 10 }}>
            <span className={`computer-status-dot is-${connected && enabled ? 'on' : connected ? 'busy' : 'off'}`} aria-hidden />
            <div className="cfg-row__text">
              <div className="cfg-row__title" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span>{paired ? (deviceName || 'My Mac') : 'Mac Companion'}</span>
                <span className={`cfg-chip${connected && enabled ? '' : ' cfg-chip--muted'}`}>{statusLabel}</span>
                {connected && (
                  <span className={`cfg-chip${cuaInstalled ? '' : ' cfg-chip--warn'}`}>
                    {cuaInstalled ? 'Background cursor ready' : 'Cua Driver not detected'}
                  </span>
                )}
              </div>
              <div className="cfg-row__sub">
                {paired
                  ? 'Use Enable and Disable to turn Mac Control on or off at any time without losing your saved capabilities.'
                  : 'Pair your Mac to allow background window snapshots, app launching, clicking, and typing.'}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {!paired ? (
                <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={() => void startPairing()}>
                  {busy ? 'Pairing…' : 'Pair this Mac'}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className={!enabled ? 'cfg-btn cfg-btn--primary' : 'cfg-btn cfg-btn--secondary'}
                    disabled={busy || enabled}
                    onClick={() => void setMacEnabled(true)}
                  >
                    Enable
                  </button>
                  <button
                    type="button"
                    className={enabled ? 'cfg-btn cfg-btn--primary' : 'cfg-btn cfg-btn--secondary'}
                    disabled={busy || !enabled}
                    onClick={() => void setMacEnabled(false)}
                  >
                    Disable
                  </button>
                  {enabled && (
                    <button
                      type="button"
                      className="cfg-btn cfg-btn--danger"
                      disabled={busy}
                      onClick={() => void emergencyStop()}
                    >
                      Emergency stop
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          {pairingCode && (
            <div className="cfg-row__sub" style={{ marginTop: 8 }}>
              Pairing code: <code className="cfg-code">{pairingCode}</code> — enter this in the Mac app (<b>Server → Pair This Mac…</b>).
            </div>
          )}
          {note ? <div className="cfg-field__hint" role="status" style={{ marginTop: 8 }}>{note}</div> : null}
        </div>
      </section>

      <section className="cfg-section" aria-label="Bots with Mac Control access">
        <div className="cfg-row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, padding: 0 }}>
          <div className="cfg-section__label" style={{ margin: 0 }}>Bots with Mac Control access</div>
          {bots.length > 1 && (
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="cfg-btn cfg-btn--secondary"
                disabled={botBusy !== null || bots.every((b) => b.macControl ?? true)}
                onClick={() => void setAllBotsMacControl(true)}
              >
                Enable all
              </button>
              <button
                type="button"
                className="cfg-btn cfg-btn--secondary"
                disabled={botBusy !== null || bots.every((b) => !(b.macControl ?? true))}
                onClick={() => void setAllBotsMacControl(false)}
              >
                Disable all
              </button>
            </div>
          )}
        </div>
        <div className="cfg-card">
          {bots.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No Bots yet.</div>
          ) : (
            bots.map((b) => {
              const allowed = b.macControl ?? true;
              return (
                <div className="cfg-row" key={b.id}>
                  <BotAvatarFor bot={b} size={28} />
                  <div className="cfg-row__text">
                    <div className="cfg-row__title">{b.name}{b.label ? ` · ${b.label}` : ''}</div>
                    <div className="cfg-row__sub">
                      {!enabled
                        ? (allowed ? 'Allowed (waiting for Mac Control to be enabled above).' : 'Disabled for this Bot.')
                        : (allowed ? 'Can use Mac Control and background cursor tools.' : 'Blocked from using Mac Control tools.')}
                    </div>
                  </div>
                  <Switch
                    on={allowed}
                    disabled={botBusy === b.id || botBusy === 'all'}
                    label={`Mac Control for ${b.name}`}
                    onChange={(on) => void toggleBotMacControl(b, on)}
                  />
                </div>
              );
            })
          )}
        </div>
        <div className="cfg-field__hint" role="status">
          {botNote ?? 'Any new Bot you create has Mac Control enabled by default. Turn off a Bot here to prevent it from seeing or calling any Mac tools.'}
        </div>
      </section>

      {paired && (
        <section className="cfg-section" aria-label="Mac capabilities and folders">
          <div className="cfg-section__label">Allowed Mac capabilities</div>
          <div className="cfg-card">
            {tcc && (!tcc.screenRecording || !tcc.accessibility) && (
              <div className="cfg-error cfg-error--inset" style={{ marginBottom: 10 }}>
                {!tcc.screenRecording ? <div>{tcc.guidance?.screenRecording ?? 'Enable Screen Recording in macOS System Settings.'}</div> : null}
                {!tcc.accessibility ? <div>{tcc.guidance?.accessibility ?? 'Enable Accessibility in macOS System Settings.'}</div> : null}
              </div>
            )}

            {MAC_CAPABILITY_ROWS.map(([key, title, sub]) => (
              <div className="cfg-row" key={key}>
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{title}</div>
                  <div className="cfg-row__sub">{sub}</div>
                </div>
                <Switch
                  on={!!grants[key]}
                  disabled={busy || !paired}
                  label={title}
                  onChange={(checked) => void setMacEnabled(enabled, { ...grants, [key]: checked })}
                />
              </div>
            ))}

            <div style={{ borderTop: '0.5px solid var(--color-border-tertiary)', marginTop: 12, paddingTop: 12 }}>
              <div className="cfg-row__title">Approved Mac folders</div>
              <div className="cfg-row__sub" style={{ marginBottom: 8 }}>File reading and editing are strictly restricted to folders listed here.</div>
              {roots.length === 0 ? (
                <div className="cfg-row__sub" style={{ marginBottom: 8 }}>No folders approved yet.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
                  {roots.map((root) => (
                    <div className="cfg-row" key={root} style={{ padding: '4px 0' }}>
                      <code className="cfg-code" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>{root}</code>
                      <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void removeRoot(root)}>Remove</button>
                    </div>
                  ))}
                </div>
              )}
              <div className="cfg-row" style={{ gap: 8 }}>
                <input
                  className="text-input"
                  type="text"
                  value={newRoot}
                  placeholder="/Users/you/Documents/Project"
                  disabled={busy}
                  onChange={(e) => setNewRoot(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void addRoot(); } }}
                />
                <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy || !newRoot.trim()} onClick={() => void addRoot()}>
                  Add folder
                </button>
              </div>
            </div>

            <div className="cfg-row" style={{ borderTop: '0.5px solid var(--color-border-tertiary)', marginTop: 12, paddingTop: 12, justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <span className="cfg-row__sub">Paired device: <b>{deviceName || 'My Mac'}</b> ({connected ? 'Relay online' : 'Relay offline'})</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void loadStatus()}>Refresh status</button>
                <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Revoke pairing" disabled={busy} onConfirm={revokePairing}>
                  Revoke Mac pairing
                </ConfirmButton>
              </div>
            </div>
          </div>
        </section>
      )}
    </>
  );
}

function ComputerSection() {
  const computer = useStore((s) => s.computer);
  const bots = useStore((s) => s.bots);
  const [details, setDetails] = useState<ComputerDetails | null>(null);
  const [busy, setBusy] = useState<'wake' | 'sleep' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => { configApi.computerDetails().then(setDetails).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load, computer?.status, computer?.screens.length]);

  const status = computer?.status ?? details?.computer.status;
  const running = status === 'running';
  const transitioning = status === 'starting' || status === 'resuming' || status === 'creating' || status === 'suspending';
  const act = async (kind: 'wake' | 'sleep') => {
    setBusy(kind); setNote(null);
    try { kind === 'wake' ? await configApi.wake() : await configApi.sleep(); }
    catch (e) { setNote((e as Error).message); }
    finally { setBusy(null); }
  };
  const byId = new Map(bots.map((b) => [b.id, b]));

  return (
    <>
      <PageHead title="Computer" sub="Your Bots share one cloud computer. Desktop actions run one job at a time. Takeover pauses automatic work." />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className={`computer-status-dot is-${running ? 'on' : transitioning ? 'busy' : 'off'}`} aria-hidden />
            <div className="cfg-row__text">
              <div className="cfg-row__title">Bots’ computer · {computerStatusText(computer ?? null)}</div>
              <div className="cfg-row__sub">
                {details ? `Goes to sleep after ${details.hibernation.idleMinutes} idle minutes when nobody is watching. Self-hosted desktops stay running until stopped using deployment controls.` : 'Checking…'}
              </div>
            </div>
            {running || status === 'suspending' ? (
              <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!running || !!busy} onClick={() => act('sleep')}>{busy === 'sleep' || status === 'suspending' ? 'Going to sleep…' : 'Sleep'}</button>
            ) : (
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={transitioning || !!busy} onClick={() => act('wake')}>{busy === 'wake' || transitioning ? 'Waking…' : 'Wake'}</button>
            )}
          </div>
          {computer?.error && status === 'error' && <div className="cfg-error cfg-error--inset">{computer.error}</div>}
          {note && <div className="cfg-error cfg-error--inset">{note}</div>}
        </div>
      </section>

      <ServerUsagePanel />

      <section className="cfg-section">
        <div className="cfg-section__label">Screens in use</div>
        <div className="cfg-card">
          {!details ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : details.screens.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No Bot has used the computer yet.</div>
          ) : details.screens.map((s) => {
            const bot = byId.get(s.botId);
            return (
              <div key={s.botId} className="cfg-row">
                {bot ? <BotAvatarFor bot={bot} size={28} /> : <span className="cfg-row__ph" />}
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{bot?.name ?? 'Removed Bot'}</div>
                  <div className="cfg-row__sub">{screenLabel(s.screenId)} · used {relativeShort(s.lastUsedAt) === 'now' ? 'just now' : `${relativeShort(s.lastUsedAt)}${/^\d/.test(relativeShort(s.lastUsedAt)) ? ' ago' : ''}`}</div>
                </div>
                <ConfirmButton
                  className="cfg-btn cfg-btn--secondary"
                  confirmLabel="Reset screen"
                  disabled={!running}
                  title={running ? 'Closes everything open on this screen' : 'Wake the computer first'}
                  onConfirm={async () => { try { await configApi.resetScreen(s.botId); setNote(null); load(); } catch (e) { setNote((e as Error).message); } }}
                >
                  Reset
                </ConfirmButton>
              </div>
            );
          })}
        </div>
        <div className="cfg-field__hint">Reset closes every window on that Bot’s screen, so it starts clean next time. Up to 4 Bots can have a screen at once.</div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

function humanizeTool(slug: string): { app: string; action: string } {
  const parts = slug.split(/[_:]/).filter(Boolean);
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  if (parts.length < 2) return { app: cap(slug), action: '' };
  return { app: cap(parts[0]), action: cap(parts.slice(1).join(' ')) };
}

/** "Only act when I say so": global switch AND per-Bot switch (both default on). */
export function ActionGateSettings() {
  const bots = useStore((s) => s.bots).filter((b) => b.kind !== 'room');
  const [global, setGlobal] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => { configApi.actionGate().then((r) => setGlobal(r.enabled)).catch(() => setGlobal(true)); }, []);
  const toggleGlobal = async (on: boolean) => {
    setBusy('global'); setNote(null);
    try { const r = await configApi.setActionGate(on); setGlobal(r.enabled); setNote(on ? 'Bots now act only when you ask. Routines, app triggers and check-ins are paused.' : 'Off for every Bot: they follow their permission modes again, and routines resume.'); }
    catch (e) { setNote((e as Error).message); } finally { setBusy(null); }
  };
  const toggleBot = async (bot: Bot, on: boolean) => {
    setBusy(bot.id); setNote(null);
    try {
      const { bot: next } = await configApi.updateBot(bot.id, { actionGate: on });
      useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === next.id ? next : b)) }));
    } catch (e) { setNote((e as Error).message); } finally { setBusy(null); }
  };
  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Only act when I say so</div>
      <div className="cfg-card">
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Only act when I say so</div>
            <div className="cfg-row__sub">Bots can look things up, but they only use the computer, files, browser, email, messages or calendar when you clearly ask in the chat or on a call. Background work (routines, app triggers, check-ins, other Bots) can only suggest. Overrides “Never ask”.</div>
          </div>
          <Switch on={global ?? true} disabled={global === null || busy === 'global'} label="Only act when I say so" onChange={(on) => void toggleGlobal(on)} />
        </div>
        {bots.map((b) => (
          <div className="cfg-row" key={b.id}>
            <BotAvatarFor bot={b} size={28} />
            <div className="cfg-row__text">
              <div className="cfg-row__title">{b.name}</div>
              <div className="cfg-row__sub">{global === false ? 'Off while the main switch is off.' : (b.actionGate ?? true) ? 'Acts only when you ask.' : 'Uses its permission mode below.'}</div>
            </div>
            <Switch on={(global ?? true) && (b.actionGate ?? true)} disabled={global === false || busy === b.id} label={`Only act when I say so for ${b.name}`} onChange={(on) => void toggleBot(b, on)} />
          </div>
        ))}
      </div>
      {note && <div className="cfg-row__sub" role="status">{note}</div>}
    </section>
  );
}

function BotPermissionModes() {
  const bots = useStore((s) => s.bots).filter((b) => b.kind !== 'room');
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const setMode = async (bot: Bot, mode: PermissionMode) => {
    setBusy(bot.id); setNote(null);
    try {
      const { bot: next } = await configApi.updateBot(bot.id, { permissionMode: mode });
      useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === next.id ? next : b)) }));
      setNote(`${bot.name}: ${PERMISSION_MODE_LABEL[mode]}.`);
    } catch (e) { setNote((e as Error).message); } finally { setBusy(null); }
  };
  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Per-Bot permissions</div>
      <div className="cfg-card">
        {bots.length === 0 ? <div className="cfg-empty cfg-empty--flat">No Bots yet.</div> : bots.map((b) => {
          const mode = b.permissionMode ?? 'ask_risky';
          return (
            <div className="cfg-row" key={b.id}>
              <BotAvatarFor bot={b} size={28} />
              <div className="cfg-row__text">
                <div className="cfg-row__title">{b.name}</div>
                <div className="cfg-row__sub">{PERMISSION_MODE_HINT[mode]}</div>
              </div>
              <Segmented label={`Permissions for ${b.name}`} value={mode} options={PERMISSION_MODE_OPTIONS} onChange={(v) => { if (v !== mode && busy !== b.id) void setMode(b, v); }} />
            </div>
          );
        })}
      </div>
      <div className="cfg-row__sub" role="status">{note ?? 'Also in each Bot’s settings → General → Permissions. “Always ask” still asks for tools listed below as Always allowed; “Never ask” still respects tools set to Never allowed.'}</div>
    </section>
  );
}

function PermissionsSection() {
  const [policies, setPolicies] = useState<{ tool: string; mode: string }[] | null>(null);
  const load = useCallback(() => { configApi.policies().then((r) => setPolicies(r.policies)).catch(() => setPolicies([])); }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <>
      <PageHead title="Permissions" sub="Choose how much each Bot asks before acting, and which actions are always allowed. Remove one and Bots set to “Only if risky” will ask again next time." />
      <ActionGateSettings />
      <BotPermissionModes />
      <section className="cfg-section">
        <div className="cfg-section__label">Always allowed actions</div>
        <div className="cfg-card">
          {policies === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : policies.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">Nothing here yet. When you choose “Always allow” on an approval, it shows up here.</div>
          ) : policies.map((p) => {
            const h = humanizeTool(p.tool);
            return (
              <div key={p.tool} className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{h.app}{h.action ? ` · ${h.action}` : ''}</div>
                  <div className="cfg-row__sub">{p.mode === 'always_allow' ? 'Always allowed' : p.mode === 'blocked' ? 'Never allowed' : 'Asks first'} · <code className="cfg-code">{p.tool}</code></div>
                </div>
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => configApi.deletePolicy(p.tool).then(load).catch(() => {})}>Ask again</button>
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

function AppsSection() {
  const version = useStore((s) => s.connectionsVersion);
  const [catalogState, setCatalogState] = useState<{ configured: boolean; connectedApps: Toolkit[] } | null>(null);
  useEffect(() => {
    configApi.connectedApps()
      .then((r) => setCatalogState({ configured: r.configured ?? false, connectedApps: r.connectedApps ?? [] }))
      .catch(() => setCatalogState({ configured: false, connectedApps: [] }));
  }, [version]);
  const openApps = () => useStore.getState().setModal('apps');
  const connectedApps = catalogState?.connectedApps ?? [];
  return (
    <>
      <PageHead title="Connected apps" sub="Connect apps your Bots can use for you." />
      <ConnectorsSection appPicker />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">
                {connectedApps.length > 0 ? `App catalog (${connectedApps.length} connected)` : 'App catalog'}
              </div>
              <div className="cfg-row__sub">
                {catalogState && !catalogState.configured
                  ? 'Browse apps and add a Composio API key to connect catalog apps.'
                  : 'Find and manage apps such as Shopify, Microsoft 365, and Slack.'}
              </div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--primary" onClick={openApps}>Browse apps</button>
          </div>
          {connectedApps.map((a) => (
            <div key={a.slug} className="cfg-row">
              <ToolkitLogo name={a.name} logo={a.logo} size={28} radius={7} />
              <div className="cfg-row__text">
                <div className="cfg-row__title">{a.name}</div>
                {a.description && <div className="cfg-row__sub">{a.description}</div>}
              </div>
              <span className="cfg-chip">Connected</span>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------


function PrivacySection() {
  const user = useStore((s) => s.user);
  const [data, setData] = useState<PrivacyPayload | null>(null);
  const [audit, setAudit] = useState<{ id: string; botId: string; tool: string; summary: string; createdAt: number }[] | null>(null);
  const [days, setDays] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(async () => {
    const next = await configApi.privacy();
    setData(next);
    setDays(next.settings.chatRetentionDays ? String(next.settings.chatRetentionDays) : '');
  }, []);
  useEffect(() => { void load().catch((e) => setNote((e as Error).message)); void configApi.privacyAudit().then((r) => setAudit(r.entries)).catch(() => setAudit([])); }, [load]);
  const patch = async (p: PrivacyPatch, success: string) => {
    setBusy('save'); setNote(null);
    try {
      const next = await configApi.patchPrivacy(p);
      setData((d) => d ? { ...d, settings: next.settings, bots: next.bots } : d);
      if (user) useStore.setState({ user: { ...user, incognito: next.settings.incognito, showPaidProviders: next.settings.showPaidProviders } });
      setNote(success);
    } catch (e) { setNote((e as Error).message); }
    finally { setBusy(null); }
  };
  const s = data?.settings;
  return (
    <>
      <PageHead title="Privacy" sub="What’s stored, which outside services see data, and the controls for incognito chat, memory, retention, export, and deletion." />
      <section className="cfg-section">
        <div className="cfg-section__label">Where your data lives</div>
        <div className="cfg-card">
          <p className="cfg-row__sub">{data?.storage.where ?? 'Loading…'}</p>
          <div className="cfg-row__title" style={{ marginTop: 12 }}>Outside services that may receive data</div>
          <ul className="cfg-row__sub" style={{ margin: '8px 0 0 18px' }}>
            {(data?.storage.outside ?? []).map((line) => <li key={line}>{line}</li>)}
          </ul>
          <div className="cfg-row__title" style={{ marginTop: 12 }}>Kept off / free-only</div>
          <ul className="cfg-row__sub" style={{ margin: '8px 0 0 18px' }}>
            {(data?.storage.notUsed ?? []).map((line) => <li key={line}>{line}</li>)}
          </ul>
          <p className="cfg-field__hint" style={{ marginTop: 12 }}>{data?.storage.keys}</p>
          <p className="cfg-field__hint">{data?.storage.backups}</p>
        </div>
      </section>
      <section className="cfg-section">
        <div className="cfg-section__label">Chat and memory</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Incognito chat</div>
              <div className="cfg-row__sub">No new memories or daily notes. When you start a new conversation, the incognito transcript is deleted from the server. Existing memories are not used in the prompt.</div>
            </div>
            <Switch on={!!s?.incognito} disabled={!!busy || !s} label="Incognito chat" onChange={(on) => void patch({ incognito: on }, on ? 'Incognito is on.' : 'Incognito is off.')} />
          </div>
          <div className="cfg-row" style={{ marginTop: 12 }}>
            <div className="cfg-row__text">
              <div className="cfg-row__title">Git history for the memory vault</div>
              <div className="cfg-row__sub">Optional local git commits in the Markdown vault on this server. No remote host. Useful if you download the vault for Obsidian.</div>
            </div>
            <Switch on={!!s?.vaultGit} disabled={!!busy || !s} label="Git history for the memory vault" onChange={(on) => void patch({ vaultGit: on }, on ? 'Vault git history is on.' : 'Vault git history is off.')} />
          </div>
          <form className="cfg-inline-form" style={{ marginTop: 16 }} onSubmit={(e) => { e.preventDefault(); void patch({ chatRetentionDays: days.trim() ? Number(days) : null }, days.trim() ? `Chats older than ${days} days will be deleted automatically.` : 'Chats are kept until you delete them.'); }}>
            <Field label="Auto-delete chats older than (days)" hint="Leave empty or 0 to keep chats. The next nightly backup after a deletion will not include those chats. Older backup archives may still have them until they age out (7 days).">
              <input className="text-input" type="number" min={0} max={3650} value={days} onChange={(e) => setDays(e.target.value)} placeholder="Keep all" aria-label="Auto-delete chats after this many days" />
            </Field>
            <button type="submit" className="cfg-btn cfg-btn--secondary" disabled={!!busy}>Save</button>
          </form>
        </div>
      </section>
      <section className="cfg-section">
        <div className="cfg-section__label">What AI providers receive</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Redact secrets before sending to AI</div>
              <div className="cfg-row__sub">Masks API keys, tokens, passwords, private keys, card numbers and IBANs in chats, tool results and memory before they reach any AI provider. Your stored chat is unchanged.</div>
            </div>
            <Switch on={!!s?.redactSecrets} disabled={!!busy || !s} label="Redact secrets before sending to AI" onChange={(on) => void patch({ redactSecrets: on }, on ? 'Secrets are masked before anything is sent to an AI.' : 'Secret redaction is off.')} />
          </div>
          <div className="cfg-row" style={{ marginTop: 12 }}>
            <div className="cfg-row__text">
              <div className="cfg-row__title">Also redact email addresses and phone numbers</div>
              <div className="cfg-row__sub">Off by default, because drafting and searching email needs addresses. When on, the AI sees placeholders instead.</div>
            </div>
            <Switch on={!!s?.redactPii} disabled={!!busy || !s} label="Redact email addresses and phone numbers" onChange={(on) => void patch({ redactPii: on }, on ? 'Emails and phone numbers are masked too.' : 'Emails and phone numbers are sent as written.')} />
          </div>
          <div className="cfg-row__title" style={{ marginTop: 16 }}>Per-provider sharing</div>
          <div className="cfg-row__sub" style={{ marginBottom: 8 }}>Choose which AI providers may see your saved memories and the results of tools (email, calendar, web, files). Turned off, that provider gets a placeholder instead.</div>
          {(['chatgpt', 'gemini', 'claude', 'custom'] as SharingProvider[]).map((p) => {
            const label = { chatgpt: 'ChatGPT', gemini: 'Gemini', claude: 'Claude', custom: 'Custom model' }[p];
            const cur = s?.providerSharing?.[p];
            return (
              <div className="cfg-row" key={p} style={{ marginTop: 6 }}>
                <div className="cfg-row__text"><div className="cfg-row__title">{label}</div></div>
                <span className="cfg-row__sub">Memories</span>
                <Switch on={cur?.memory !== false} disabled={!!busy || !s} label={`Share memories with ${label}`} onChange={(on) => void patch({ providerSharing: { [p]: { memory: on } } }, on ? `${label} may see saved memories.` : `${label} no longer sees saved memories.`)} />
                <span className="cfg-row__sub">Tool results</span>
                <Switch on={cur?.toolResults !== false} disabled={!!busy || !s} label={`Share tool results with ${label}`} onChange={(on) => void patch({ providerSharing: { [p]: { toolResults: on } } }, on ? `${label} may see tool results.` : `${label} no longer sees tool results.`)} />
              </div>
            );
          })}
        </div>
      </section>
      <section className="cfg-section">
        <div className="cfg-section__label">Memory per Bot &amp; Conversation</div>
        <div className="cfg-card">
          {!data ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : data.bots.map((b) => {
            const agentBackend = normalizeMemoryBackend(b.memoryBackend);
            const convoBackend = normalizeMemoryBackend(b.conversationMemoryBackend ?? agentBackend);
            const inherited = b.conversationMemoryInherited ?? (convoBackend === agentBackend);
            return (
              <div className="cfg-row" key={b.id} style={{ flexWrap: 'wrap', gap: 10 }}>
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{b.name}</div>
                  <div className="cfg-row__sub">
                    {b.memoryEnabled
                      ? `Agent: ${MEMORY_BACKEND_LABEL[agentBackend]} · Active convo (#${b.generation ?? 1}): ${MEMORY_BACKEND_LABEL[convoBackend]}${inherited ? '' : ' (pinned)'}`
                      : 'Memory is off. Nothing new is saved, and existing notes are not used in the prompt.'}
                  </div>
                </div>
                <Segmented
                  label={`Agent memory for ${b.name}`}
                  value={agentBackend}
                  options={MEMORY_BACKEND_OPTIONS}
                  onChange={async (val) => {
                    if (val === agentBackend || busy) return;
                    setBusy(b.id); setNote(null);
                    try {
                      const res = await configApi.setMemoryBackend(b.id, val, 'agent', b.generation);
                      if (res.bot) useStore.setState((s) => ({ bots: s.bots.map((x) => (x.id === res.bot.id ? res.bot : x)) }));
                      await load();
                      setNote(`${b.name} agent memory set to ${MEMORY_BACKEND_LABEL[val]}.`);
                    } catch (e) { setNote((e as Error).message); } finally { setBusy(null); }
                  }}
                />
                <Segmented
                  label={`Active convo memory for ${b.name}`}
                  value={convoBackend}
                  options={MEMORY_BACKEND_OPTIONS}
                  onChange={async (val) => {
                    if ((val === convoBackend && !inherited) || busy) return;
                    setBusy(b.id); setNote(null);
                    try {
                      const res = await configApi.setMemoryBackend(b.id, val, 'convo', b.generation);
                      if (res.bot) useStore.setState((s) => ({ bots: s.bots.map((x) => (x.id === res.bot.id ? res.bot : x)) }));
                      await load();
                      setNote(`${b.name} convo #${b.generation ?? 1} memory set to ${MEMORY_BACKEND_LABEL[val]}.`);
                    } catch (e) { setNote((e as Error).message); } finally { setBusy(null); }
                  }}
                />
                <Switch on={b.memoryEnabled} disabled={!!busy} label={`Memory for ${b.name}`} onChange={async (on) => { setBusy(b.id); setNote(null); try { const next = await configApi.setBotMemory(b.id, on); setData((d) => d ? { ...d, bots: next.bots } : d); setNote(on ? `Memory on for ${b.name}.` : `Memory off for ${b.name}.`); } catch (e) { setNote((e as Error).message); } finally { setBusy(null); } }} />
              </div>
            );
          })}
        </div>
      </section>
      <section className="cfg-section">
        <div className="cfg-section__label">Export and delete</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text"><div className="cfg-row__title">Export all data</div><div className="cfg-row__sub">Transcripts, memories, and the Markdown vault. Does not include API keys or mail passwords.</div></div>
            <DownloadButton href="/api/privacy/export" filename="assistant-export.zip">Download export (.zip)</DownloadButton>
          </div>
          <div className="cfg-row" style={{ marginTop: 8 }}>
            <div className="cfg-row__text"><div className="cfg-row__title">Download memory vault</div><div className="cfg-row__sub">Obsidian-compatible Markdown (preferences, notes, daily summaries) for all Bots.</div></div>
            <DownloadButton href="/api/privacy/vault.zip" filename="memory-vault.zip">Download vault (.zip)</DownloadButton>
          </div>
          <div className="cfg-row" style={{ marginTop: 8 }}>
            <div className="cfg-row__text"><div className="cfg-row__title">Clear voice cache</div><div className="cfg-row__sub">Deletes the spoken-reply audio cached on the server by the Kokoro voice. Replies are re-spoken on demand.</div></div>
            <ConfirmButton disabled={!!busy} confirmLabel="Clear voice cache" onConfirm={async () => { setBusy('tts'); try { const r = await configApi.clearVoiceCache(); setNote(`Voice cache cleared (${r.removed} file${r.removed === 1 ? '' : 's'}).`); } catch (e) { setNote((e as Error).message); } finally { setBusy(null); } }}>Clear voice cache</ConfirmButton>
          </div>
          <div className="cfg-row" style={{ marginTop: 8 }}>
            <div className="cfg-row__text"><div className="cfg-row__title">Delete all memories</div><div className="cfg-row__sub">Removes saved facts, daily summaries, and the Markdown vault, and deletes existing backup archives on the server so those memories are not sitting in last night’s backup.</div></div>
            <ConfirmButton disabled={!!busy} confirmLabel="Delete memories" onConfirm={async () => { setBusy('mem'); try { const r = await configApi.deleteAllMemories(); setNote(`Deleted ${r.memories} memories and ${r.summaries} daily notes. Backups on the server were removed.`); } catch (e) { setNote((e as Error).message); } finally { setBusy(null); } }}>Delete all memories</ConfirmButton>
          </div>
          <div className="cfg-row" style={{ marginTop: 8 }}>
            <div className="cfg-row__text"><div className="cfg-row__title">Delete account data</div><div className="cfg-row__sub">Wipes chats, memories, files, connectors (including Google sign-in and AI keys), the voice cache, and server backups. Keeps your login and Bot names so you can start over. This cannot be undone.</div></div>
            <ConfirmButton disabled={!!busy} confirmLabel="Delete everything" onConfirm={async () => { setBusy('acct'); try { await configApi.deleteAccountData(); setNote('Account data deleted. Your login still works.'); await load(); } catch (e) { setNote((e as Error).message); } finally { setBusy(null); } }}>Delete account data</ConfirmButton>
          </div>
        </div>
      </section>
      <section className="cfg-section">
        <div className="cfg-section__label">Tool action log</div>
        <div className="cfg-card">
          {!audit ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : audit.length === 0 ? <div className="cfg-empty cfg-empty--flat">No tool actions recorded yet.</div> : (
            <div className="cfg-list">
              {audit.map((e) => (
                <div className="cfg-item" key={e.id}>
                  <div className="cfg-item__text">
                    <div className="cfg-item__body">{e.tool}{e.summary ? ` — ${e.summary}` : ''}</div>
                    <div className="cfg-item__meta"><span>{new Date(e.createdAt).toLocaleString()}</span></div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
      {note ? <div className="cfg-field__hint" role="status">{note}</div> : null}
    </>
  );
}

function AccountSection() {
  const user = useStore((s) => s.user);
  const [busy, setBusy] = useState(false);
  const initials = (user?.name ?? user?.email ?? '?').trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  return (
    <>
      <PageHead title="Account" />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className="account__initials">{initials}</span>
            <div className="cfg-row__text">
              <div className="cfg-row__title">{user?.name}</div>
              <div className="cfg-row__sub">{user?.email}</div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={async () => { setBusy(true); await configApi.logout().catch(() => {}); location.reload(); }}>
              {busy ? 'Signing out…' : 'Sign out'}
            </button>
          </div>
        </div>
      </section>
      <section className="cfg-section"><div className="cfg-section__label">Backups</div><div className="cfg-card"><div className="cfg-row"><div className="cfg-row__text"><div className="cfg-row__title">Private backup</div><div className="cfg-row__sub">The server automatically keeps the last 7 nightly backups. The downloaded file contains your private data and connections.</div></div><DownloadButton primary href="/api/backup/download" filename="assistant-backup.tar.gz">Download a backup</DownloadButton></div></div></section>
    </>
  );
}
