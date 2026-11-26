import { SharedMemoryPanel } from './SharedMemoryPanel';
import { AccountConnections } from './AccountConnections';
import { ModelRankings } from './ModelRankings';
import { DownloadButton } from '../DownloadButton';

import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Bot, PermissionMode, Toolkit } from '@shared/types';
import { PERMISSION_MODE_HINT, PERMISSION_MODE_LABEL, PERMISSION_MODE_OPTIONS } from '../../lib/permissionModes';
import { MEMORY_BACKEND_LABEL, MEMORY_BACKEND_OPTIONS, normalizeMemoryBackend } from '../../lib/memoryBackends';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { configApi, type ComputerDetails, type ConnectorStatus, type GoogleAccountSummary, type GoogleStatus, type PrivacyPatch, type PrivacyPayload, type SharingProvider, type WebSearchProvider } from '../../lib/configApi';
import { useStore } from '../../store';
import { relativeShort } from '../../lib/time';
import { useConfigUI, type AppSection, type Theme } from '../../configStore';
import { getTtsEngine, setTtsEngine, type TtsEngine } from '../../lib/speech';
import { computerStatusText } from '../DetailsPanel';
import { Icon } from '../Icon';
import { ToolkitLogo } from '../ToolkitLogo';
import { Glyph } from './glyphs';
import { ConfirmButton, Field, Switch, Segmented } from './ui';
import { useSuggestedPromptsEnabled } from '../../lib/quickActions';


const SECTIONS: { id: AppSection; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'models', label: 'AI models' },
  { id: 'connectors', label: 'Connections' },
  { id: 'computer', label: 'Computer' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'apps', label: 'Connected apps' },
  { id: 'privacy', label: 'Privacy' },
  { id: 'account', label: 'Account' },
];

/** Full-window settings page, opened from the account menu. */
export function AppSettings() {
  const section = useConfigUI((s) => s.appSettings);
  const close = useConfigUI((s) => s.closeAppSettings);
  const open = useConfigUI((s) => s.openAppSettings);
  const [settingsSearch, setSettingsSearch] = useState('');
  const matchingSections = SECTIONS.filter(s => s.label.toLowerCase().includes(settingsSearch.trim().toLowerCase()));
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

function ConnectorsSection() {
  const [status, setStatus] = useState<ConnectorStatus | null>(null);
  const [calendarUrl, setCalendarUrl] = useState('');
  const [email, setEmail] = useState({ email: '', imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465, username: '', password: '' });
  const [showCustomImap, setShowCustomImap] = useState(false);
  const [webSearch, setWebSearch] = useState<{ provider: WebSearchProvider; apiKey: string; baseUrl: string }>({ provider: 'tavily', apiKey: '', baseUrl: '' });
  const [githubToken, setGithubToken] = useState('');
  const [busy, setBusy] = useState(false); const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => configApi.connectors().then(setStatus).catch((error) => setNote(error.message)), []);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<ConnectorStatus>, success: string) => { setBusy(true); setNote(null); try { setStatus(await fn()); setCalendarUrl(''); setEmail((value) => ({ ...value, password: '' })); setWebSearch((value) => ({ ...value, apiKey: '' })); setGithubToken(''); setNote(success); } catch (error) { setNote((error as Error).message); } finally { setBusy(false); } };
  const wsProviderLabel = (p?: WebSearchProvider | null) =>
    p === 'tavily' ? 'Tavily' : p === 'serper' ? 'Serper (Google)' : p === 'brave' ? 'Brave Search' : p === 'searxng' ? 'SearXNG' : 'DuckDuckGo';
  const wsReady = webSearch.provider === 'searxng' ? !!webSearch.baseUrl.trim() : webSearch.apiKey.trim().length >= 8;
  const emailConnected = !!(status?.email.configured && status.email.enabled) || !!(status?.google?.connected && status.google.gmail);
  return <>
    <PageHead title="Connections" sub="Connect Web Search and Gmail in under a minute. Sending emails still always asks for your approval." />
    <AiModelsLink compact />
    <section className="cfg-section"><div className="cfg-section__label">Web Search (Tavily / Serper / Brave)</div><div className="cfg-card connector-form">
      {status?.webSearch?.configured ? (
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">{wsProviderLabel(status.webSearch.provider)} connected{status.webSearch.source === 'env' ? ' (server env)' : ''}</div>
            <div className="cfg-row__sub">Used by all assistants for <code>search_web</code> with recency filtering (e.g. last 7 days). Encrypted at rest.</div>
          </div>
          {status.webSearch.source === 'ui' && (
            <Switch on={status.webSearch.enabled} disabled={busy} label="Turn on web search" onChange={(enabled) => void act(() => configApi.toggleConnector('web_search', enabled), enabled ? 'Web Search turned on.' : 'Web Search turned off.')} />
          )}
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void (async () => { setBusy(true); setNote(null); try { const result = await configApi.testWebSearch(); setNote(`Web Search works (${result.provider}). Returned ${result.results} result(s).`); } catch (error) { setNote((error as Error).message); } finally { setBusy(false); } })()}>Test</button>
          {status.webSearch.source === 'ui' && (
            <ConfirmButton disabled={busy} confirmLabel="Delete" onConfirm={async () => { await configApi.deleteConnector('web_search'); await load(); }}>Remove</ConfirmButton>
          )}
        </div>
      ) : null}
      <details className="connection-setup" open={!status?.webSearch?.configured}>
        <summary>{status?.webSearch?.configured ? 'Change Web Search API key' : 'Paste your Tavily / Serper / Brave API key'}</summary>
        <p className="cfg-field__hint" style={{ marginBottom: 8 }}>
          Gives every assistant reliable web search from the cloud server (including last-7-days filtering). Encrypted with AES-256-GCM before saving.
        </p>
        <div className="cfg-grid">
          <Field label="Provider">
            <select className="text-input" value={webSearch.provider} onChange={(e) => setWebSearch((prev) => ({ ...prev, provider: e.target.value as WebSearchProvider }))}>
              <option value="tavily">Tavily (1,000 free / month)</option>
              <option value="serper">Serper.dev (Google Search)</option>
              <option value="brave">Brave Search API</option>
              <option value="searxng">Custom SearXNG URL</option>
            </select>
          </Field>
          {webSearch.provider === 'searxng' ? (
            <Field label="SearXNG URL">
              <input className="text-input" type="url" autoComplete="off" value={webSearch.baseUrl} onChange={(e) => setWebSearch((prev) => ({ ...prev, baseUrl: e.target.value }))} placeholder="https://search.example.com" />
            </Field>
          ) : (
            <Field label="API key" hint={webSearch.provider === 'tavily' ? 'Starts with tvly-…' : 'Paste your API key.'}>
              <input className="text-input" type="password" autoComplete="off" value={webSearch.apiKey} onChange={(e) => setWebSearch((prev) => ({ ...prev, apiKey: e.target.value }))} placeholder={webSearch.provider === 'tavily' ? 'tvly-...' : 'API key'} />
            </Field>
          )}
        </div>
        <div className="cfg-row" style={{ gap: 8, marginTop: 8 }}>
          <button type="button" className="cfg-btn cfg-btn--primary connector-save" disabled={busy || !wsReady} onClick={() => void act(() => configApi.saveWebSearch(webSearch.provider === 'searxng' ? { provider: 'searxng', baseUrl: webSearch.baseUrl.trim() } : { provider: webSearch.provider, apiKey: webSearch.apiKey.trim() }), `${wsProviderLabel(webSearch.provider)} saved and turned on.`)}>Save</button>
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy || !wsReady} onClick={() => void (async () => { setBusy(true); setNote(null); try { const result = await configApi.testWebSearch(webSearch.provider === 'searxng' ? { provider: 'searxng', baseUrl: webSearch.baseUrl.trim() } : { provider: webSearch.provider, apiKey: webSearch.apiKey.trim() }); setNote(`Key works (${result.provider}). Returned ${result.results} result(s).`); } catch (error) { setNote((error as Error).message); } finally { setBusy(false); } })()}>Test key</button>
        </div>
      </details>
    </div></section>
    <section className="cfg-section"><div className="cfg-section__label">Gmail (Easy 30-second setup)</div><div className="cfg-card connector-form">
      {status?.email.configured ? <div className="cfg-row"><div className="cfg-row__text"><div className="cfg-row__title">{status.email.address}</div><div className="cfg-row__sub">Reads Inbox &amp; Sent, saves real Gmail drafts (with CV/PDF attachments), and sends only after your approval. Never expires.</div></div><Switch on={status.email.enabled} disabled={busy} label="Turn on email" onChange={(enabled) => void act(() => configApi.toggleConnector('email', enabled), enabled ? 'Gmail turned on.' : 'Gmail turned off.')} /><button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void (async () => { setBusy(true); setNote(null); try { const result = await configApi.testEmail(); setNote(`Gmail connected for ${result.address}. Inbox has ${result.inbox} message(s).`); } catch (error) { setNote((error as Error).message); } finally { setBusy(false); } })()}>Test</button><ConfirmButton disabled={busy} confirmLabel="Delete" onConfirm={async () => { await configApi.deleteConnector('email'); await load(); }}>Remove</ConfirmButton></div> : null}
      <details className="connection-setup" open={!emailConnected}>
        <summary>{status?.email.configured ? 'Change Gmail / email setup' : 'Connect Gmail in 2 steps (no Google Cloud needed)'}</summary>
        <p className="cfg-field__hint" style={{ marginBottom: 10 }}>
          <b>Step 1:</b> Open <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer noopener">Google App Passwords ↗</a>, type <code>My Assistants</code>, click <b>Create</b>, and copy the 16-letter code. (Requires Google 2-Step Verification; never expires.)
        </p>
        <div className="cfg-row" style={{ gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
          <a className="cfg-btn cfg-btn--secondary" href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer noopener">1. Get 16-letter Gmail App Password ↗</a>
        </div>
        <div className="cfg-grid">
          <Field label="Gmail address"><input className="text-input" type="email" placeholder="you@gmail.com" value={email.email} onChange={(e) => { const v = e.target.value; setEmail((prev) => ({ ...prev, email: v, username: !showCustomImap || !prev.username || prev.username === prev.email ? v : prev.username })); }} /></Field>
          <Field label="16-letter App Password" hint="Spaces are stripped automatically. Encrypted at rest."><input className="text-input" type="password" autoComplete="new-password" placeholder="xxxx xxxx xxxx xxxx" value={email.password} onChange={(e) => setEmail({ ...email, password: e.target.value })} /></Field>
          {showCustomImap && <Field label="Username"><input className="text-input" autoComplete="username" value={email.username} onChange={(e) => setEmail({ ...email, username: e.target.value })} /></Field>}
          {showCustomImap && <Field label="IMAP host"><input className="text-input" value={email.imapHost} onChange={(e) => setEmail({ ...email, imapHost: e.target.value })} placeholder="imap.gmail.com" /></Field>}
          {showCustomImap && <Field label="IMAP port"><input className="text-input" type="number" value={email.imapPort} onChange={(e) => setEmail({ ...email, imapPort: Number(e.target.value) })} /></Field>}
          {showCustomImap && <Field label="SMTP host"><input className="text-input" value={email.smtpHost} onChange={(e) => setEmail({ ...email, smtpHost: e.target.value })} placeholder="smtp.gmail.com" /></Field>}
          {showCustomImap && <Field label="SMTP port"><input className="text-input" type="number" value={email.smtpPort} onChange={(e) => setEmail({ ...email, smtpPort: Number(e.target.value) })} /></Field>}
        </div>
        <div className="cfg-row" style={{ gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
          <button type="button" className="cfg-btn cfg-btn--primary connector-save" disabled={busy || !email.email.trim() || !email.password.trim()} onClick={() => void act(() => configApi.saveEmail({
            ...email,
            email: email.email.trim(),
            imapHost: (showCustomImap ? email.imapHost : 'imap.gmail.com').trim(),
            imapPort: showCustomImap ? email.imapPort : 993,
            smtpHost: (showCustomImap ? email.smtpHost : 'smtp.gmail.com').trim(),
            smtpPort: showCustomImap ? email.smtpPort : 465,
            username: (showCustomImap && email.username.trim() ? email.username : email.email).trim(),
            password: showCustomImap ? email.password : email.password.replace(/\s+/g, ''),
            verify: true,
          }), 'Gmail verified, saved, and turned on!')}>2. Connect Gmail</button>
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setShowCustomImap((v) => !v)}>{showCustomImap ? 'Use simple Gmail mode' : 'Other email provider (custom IMAP/SMTP)'}</button>
        </div>
      </details>
    </div></section>
    <section className="cfg-section"><div className="cfg-section__label">GitHub (Repos, Code, Issues &amp; PRs)</div><div className="cfg-card connector-form">
      {status?.github?.configured ? (
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">{status.github.login ? `@${status.github.login}` : 'GitHub connected'}</div>
            <div className="cfg-row__sub">Assistants can read repos, code, commits, CI runs, issues &amp; PRs 24/7. Creating issues or commenting always asks for approval.</div>
          </div>
          <Switch on={status.github.enabled} disabled={busy} label="Turn on GitHub" onChange={(enabled) => void act(() => configApi.toggleConnector('github', enabled), enabled ? 'GitHub turned on.' : 'GitHub turned off.')} />
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void (async () => { setBusy(true); setNote(null); try { const r = await configApi.testGitHub(); setNote(`GitHub works as @${r.login} (${r.publicRepos} public, ${r.privateRepos} private repos).`); } catch (error) { setNote((error as Error).message); } finally { setBusy(false); } })()}>Test</button>
          <ConfirmButton disabled={busy} confirmLabel="Delete" onConfirm={async () => { await configApi.deleteConnector('github'); await load(); }}>Remove</ConfirmButton>
        </div>
      ) : null}
      <details className="connection-setup" open={!status?.github?.configured}>
        <summary>{status?.github?.configured ? 'Replace GitHub token' : 'Connect GitHub in 1 step'}</summary>
        <p className="cfg-field__hint" style={{ marginBottom: 10 }}>
          Click below to generate a Personal Access Token (<code>repo</code> + <code>read:user</code> pre-selected), then paste it here. Encrypted at rest.
        </p>
        <div className="cfg-row" style={{ gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
          <a className="cfg-btn cfg-btn--secondary" href="https://github.com/settings/tokens/new?description=My+Assistants&scopes=repo,read:user" target="_blank" rel="noreferrer noopener">1. Create GitHub Token ↗</a>
        </div>
        <Field label="Personal Access Token" hint="Starts with ghp_… or github_pat_….">
          <input className="text-input" type="password" autoComplete="off" value={githubToken} onChange={(e) => setGithubToken(e.target.value)} placeholder="ghp_... or github_pat_..." />
        </Field>
        <div className="cfg-row" style={{ gap: 8, marginTop: 8 }}>
          <button type="button" className="cfg-btn cfg-btn--primary connector-save" disabled={busy || githubToken.trim().length < 10} onClick={() => void act(() => configApi.saveGitHub(githubToken.trim()), 'GitHub verified, saved, and turned on!')}>2. Connect GitHub</button>
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy || githubToken.trim().length < 10} onClick={() => void (async () => { setBusy(true); setNote(null); try { const r = await configApi.testGitHub(githubToken.trim()); setNote(`Token works as @${r.login} (${r.publicRepos} public, ${r.privateRepos} private repos).`); } catch (error) { setNote((error as Error).message); } finally { setBusy(false); } })()}>Test token</button>
        </div>
      </details>
    </div></section>
    <section className="cfg-section"><div className="cfg-section__label">Calendar (ICS, read-only subscription)</div><div className="cfg-card connector-form">
      {status?.calendar.configured ? <div className="cfg-row"><div className="cfg-row__text"><div className="cfg-row__title">Calendar set up</div><div className="cfg-row__sub">Used by the agenda tool. The ICS URL is a read-only subscription. New events created after an in-app approval are saved on this server and as a downloadable .ics file you can import.</div></div><Switch on={status.calendar.enabled} disabled={busy} label="Turn on calendar" onChange={(enabled) => void act(() => configApi.toggleConnector('calendar', enabled), enabled ? 'Calendar turned on.' : 'Calendar turned off.')} /><button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void (async () => { setBusy(true); setNote(null); try { const result = await configApi.testCalendar(); setNote(`Calendar is reachable. ${result.events} upcoming event(s).`); } catch (error) { setNote((error as Error).message); } finally { setBusy(false); } })()}>Test</button><ConfirmButton disabled={busy} confirmLabel="Delete" onConfirm={async () => { await configApi.deleteConnector('calendar'); await load(); }}>Remove</ConfirmButton></div> : null}
      <details className="connection-setup"><summary>{status?.calendar.configured ? 'Change calendar setup' : 'Set up a calendar link (no OAuth needed)'}</summary>
      <p className="cfg-field__hint" style={{ marginBottom: 8 }}>
        Quickest read-only option: open <a href="https://calendar.google.com/calendar/u/0/r/settings" target="_blank" rel="noreferrer noopener">Google Calendar Settings ↗</a> → click your calendar on the left → <b>Integrate calendar</b> → copy <b>Secret address in iCal format</b>.
      </p>
      <Field label={status?.calendar.configured ? 'Replace private URL' : 'Private ICS URL'} hint="HTTPS only. Works with Google Calendar, Apple iCloud, and Outlook private ICS links."><input className="text-input" type="password" autoComplete="off" value={calendarUrl} onChange={(event) => setCalendarUrl(event.target.value.trim())} placeholder="https://calendar.google.com/calendar/ical/…/basic.ics" /></Field>
      <div className="cfg-row" style={{ gap: 8, marginTop: 8 }}>
        <button type="button" className="cfg-btn cfg-btn--primary connector-save" disabled={busy || !calendarUrl.trim()} onClick={() => void act(() => configApi.saveCalendar(calendarUrl.trim()), 'Calendar saved and turned on.')}>Save</button>
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy || !calendarUrl.trim()} onClick={() => void (async () => { setBusy(true); setNote(null); try { const result = await configApi.testCalendar(calendarUrl.trim()); setNote(`This URL works. ${result.events} upcoming event(s).`); } catch (error) { setNote((error as Error).message); } finally { setBusy(false); } })()}>Test URL</button>
      </div>
    </details></div></section>
    <GoogleConnectCard onChange={() => void load()} />
    {note ? <div className="cfg-field__hint" role="status">{note}</div> : null}
  </>;
}

function googleTokenBadge(status: Pick<GoogleAccountSummary, 'daysRemaining' | 'needsReconnect' | 'reconnectReason'> & { connected?: boolean }): { label: string; tone: 'muted' | 'warn' | 'danger' } | null {
  if (status.connected === false || status.daysRemaining == null) return null;
  if (status.reconnectReason === 'expired') return { label: 'Expired — reconnect', tone: 'danger' };
  const unit = status.daysRemaining === 1 ? 'day' : 'days';
  const label = `Expires in ${status.daysRemaining} ${unit}`;
  return { label, tone: status.needsReconnect ? 'warn' : 'muted' };
}

/** Gmail + Google Calendar through the owner's own free Google Cloud OAuth client. Supports multiple Google accounts. */
function GoogleConnectCard({ onChange }: { onChange: () => void }) {
  const [status, setStatus] = useState<GoogleStatus | null>(null);
  const [form, setForm] = useState({ clientId: '', clientSecret: '' });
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
  const accounts: GoogleAccountSummary[] = status?.accounts ?? (status?.connected ? [{
    id: 'primary',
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

  const startSignIn = async (loginHint?: string) => {
    // Open popup synchronously inside user click so Safari/Chrome don't block it.
    const w = 520;
    const h = 660;
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 2));
    const popup = window.open('about:blank', 'myassistant-google-oauth', `popup=yes,width=${w},height=${h},left=${left},top=${top}`);
    setBusy(true);
    setNote(null);
    try {
      const { url } = await configApi.googleStart(loginHint);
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
      await configApi.googleSaveClientJson(text);
      setNote('OAuth client JSON imported (encrypted). Click “Sign in with Google” to connect your Gmail & Calendar.');
    });
  };

  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Google Cloud OAuth (Advanced · Calendar + Multi-Gmail)</div>
      <div className="cfg-card connector-form">
        <div className="cfg-chip cfg-chip--muted" style={{ marginBottom: 8 }}>Optional — use Gmail App Password above for the fastest setup</div>
        {accounts.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 12 }}>
            {accounts.map((acct) => {
              const badge = googleTokenBadge(acct);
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
                        {[acct.gmail && 'Gmail (read, search, drafts)', acct.calendar && 'Google Calendar'].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {!acct.isPrimary && accounts.length > 1 ? (
                        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void run(async () => { await configApi.googleSetPrimary(acct.id); setNote(`${acct.email} is now your primary Gmail & Calendar.`); onChange(); })}>Make primary</button>
                      ) : null}
                      <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void run(async () => { const r = await configApi.googleTest(acct.id); setNote(`Google works for ${r.email ?? acct.email}.${r.gmail != null ? ` Gmail: ${r.gmail} message(s).` : ''}${r.calendar != null ? ` Calendar: ${r.calendar} event(s) in the next 7 days.` : ''}`); })}>Test</button>
                      <button type="button" className={acct.needsReconnect ? 'cfg-btn cfg-btn--primary' : 'cfg-btn cfg-btn--secondary'} disabled={busy || !status?.clientConfigured} onClick={() => void startSignIn(acct.email)}>Reconnect</button>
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
          <p>{accounts.length > 0 ? 'Reading email and checking your agenda automatically merges all connected Gmail & Calendar accounts. Sending and creating events uses your Primary account.' : 'Connect one or more Google accounts for Gmail and Calendar. Sending and new events keep their existing approval rules.'}</p>
        </div>
        {status?.clientConfigured ? (
          <div className="cfg-row" style={{ gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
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
          <summary>{status?.clientConfigured ? 'OAuth client settings' : 'Advanced: set up Google Cloud OAuth client'}</summary>
          <ol className="cfg-field__hint" style={{ paddingLeft: 18 }}>
            <li>Open <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noreferrer noopener">Google Cloud Credentials ↗</a> (enable <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noreferrer noopener">Gmail API</a> and <a href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com" target="_blank" rel="noreferrer noopener">Calendar API</a>).</li>
            <li>In <b>OAuth consent screen</b>, add every Gmail address you want to connect under <b>Test users</b>.</li>
            <li>Create a <b>Web application</b> OAuth client with Authorized redirect URI: <code>{redirect}</code> <button type="button" className="link-btn" onClick={() => copy(redirect)}>Copy</button></li>
            <li>Download the <code>client_secret_*.json</code> file and upload it below (or paste the ID &amp; secret manually).</li>
          </ol>
          <div style={{ margin: '10px 0' }}>
            <label className="cfg-btn cfg-btn--secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              Upload client_secret_*.json
              <input type="file" accept=".json,application/json" style={{ display: 'none' }} disabled={busy} onChange={(e) => { void handleClientJsonFile(e.target.files?.[0] ?? null); e.target.value = ''; }} />
            </label>
          </div>
          <p className="cfg-field__hint">{status?.testingModeNote ?? 'In Testing mode, Google expires the refresh token after 7 days; click Reconnect when that happens.'}</p>
          {status?.clientConfigured ? <p className="cfg-field__hint">OAuth client: {status.clientIdHint}{status.clientSource === 'env' ? ' (from server settings)' : ''}</p> : null}
          <div className="cfg-grid">
            <Field label={status?.clientConfigured ? 'Replace client ID' : 'Client ID'} htmlFor="google-client-id"><input id="google-client-id" className="text-input" autoComplete="off" value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} placeholder="1234-abc.apps.googleusercontent.com" /></Field>
            <Field label={status?.clientConfigured ? 'Replace client secret' : 'Client secret'} htmlFor="google-client-secret"><input id="google-client-secret" className="text-input" type="password" autoComplete="off" value={form.clientSecret} onChange={(e) => setForm({ ...form, clientSecret: e.target.value })} placeholder="GOCSPX-…" /></Field>
          </div>
          <div className="cfg-row" style={{ gap: 8, marginTop: 8 }}>
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy || !form.clientId.trim() || !form.clientSecret.trim()} onClick={() => void run(async () => { await configApi.googleSaveClient(form.clientId.trim(), form.clientSecret.trim()); setForm({ clientId: '', clientSecret: '' }); setNote('OAuth client saved (encrypted). Now click “Sign in with Google”.'); })}>Save client</button>
            {status?.clientSource === 'ui' ? <ConfirmButton disabled={busy} confirmLabel="Remove" onConfirm={async () => { await run(async () => { await configApi.googleRemoveClient(); onChange(); }); }}>Remove client</ConfirmButton> : null}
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

function PushSettings() {
  const [config, setConfig] = useState<PushConfig | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const refresh = useCallback(async () => {
    const next = await pushRequest<PushConfig>('/push/config');
    setConfig(next);
    if (supported) setEnabled(Boolean((await navigator.serviceWorker.ready).pushManager && await (await navigator.serviceWorker.ready).pushManager.getSubscription()));
  }, [supported]);
  useEffect(() => { void refresh().catch((error) => setNote((error as Error).message)); }, [refresh]);
  const activate = async () => {
    setBusy(true); setNote(null);
    try {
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
      const subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (subscription) { await pushRequest('/push/subscribe', 'DELETE', { endpoint: subscription.endpoint }); await subscription.unsubscribe(); }
      setEnabled(false); await refresh(); setNote('Notifications turned off for this device.');
    } catch (error) { setNote((error as Error).message); }
    finally { setBusy(false); }
  };
  const test = async () => {
    setBusy(true); setNote(null);
    try { await pushRequest('/push/test', 'POST'); setNote('Test notification sent.'); }
    catch (error) { setNote((error as Error).message); }
    finally { setBusy(false); }
  };
  return <section className="cfg-section">
    <div className="cfg-section__label">Notifications</div>
    <div className="cfg-card"><div className="cfg-row"><div className="cfg-row__text">
      <div className="cfg-row__title">Notifications on this device</div>
      <div className="cfg-row__sub">{!supported ? 'This browser doesn’t support Web Push.' : enabled ? 'On. You’ll be notified about results, errors, approvals and reminders.' : 'Off on this device.'}</div>
    </div>
      {supported && config?.configured ? <button type="button" className={`cfg-btn ${enabled ? 'cfg-btn--secondary' : 'cfg-btn--primary'}`} disabled={busy} onClick={() => void (enabled ? deactivate() : activate())}>{busy ? 'Please wait…' : enabled ? 'Turn off' : 'Turn on notifications'}</button> : null}
      {enabled ? <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => void test()}>Test</button> : null}
    </div>{note ? <div className="cfg-field__hint push-note" role="status">{note}</div> : null}</div>
    <div className="cfg-field__hint">On iPhone: with iOS 16.4 or later, open the site from its Home Screen icon, then turn this on here.</div>
  </section>;
}

// ---------------------------------------------------------------------------

const screenLabel = (id: string) => (id === 'default' ? 'Main screen' : `Screen ${Number(id.replace('screen-', '')) - 98 || id}`);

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
  const [apps, setApps] = useState<Toolkit[] | null>(null);
  useEffect(() => { configApi.connectedApps().then((r) => setApps(r.connectedApps ?? [])).catch(() => setApps([])); }, [version]);
  const openApps = () => { useConfigUI.getState().closeAppSettings(); useStore.getState().setModal('apps'); };
  return (
    <>
      <PageHead title="Connected apps" sub="Apps your Bots can use for you, like email, calendar and docs." />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">{apps === null ? 'Checking…' : apps.length ? `${apps.length} app${apps.length === 1 ? '' : 's'} connected` : 'No apps connected yet'}</div>
              <div className="cfg-row__sub">Bots ask before doing anything that changes data in an app.</div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--primary" onClick={openApps}>{apps?.length ? 'Manage apps' : 'Connect apps'}</button>
          </div>
          {apps?.map((a) => (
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
