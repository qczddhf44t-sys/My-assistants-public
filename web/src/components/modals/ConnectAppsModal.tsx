import { useCallback, useEffect, useMemo, useState } from 'react';
import { FEATURED_APPS } from '@shared/featured-apps';
import type { Toolkit } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { useConfigUI, type BuiltInAppId } from '../../configStore';
import { api, openPopup, type AppsResponse } from '../../lib/api';
import { configApi, type ConnectorStatus } from '../../lib/configApi';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { Menu } from '../Menu';
import { ToolkitLogo } from '../ToolkitLogo';
import { Modal } from './Modal';

/** Design pill → backend (Composio) category. */
const PILLS: { label: string; category: string }[] = [
  { label: 'Password Managers', category: 'security & identity tools' },
  { label: 'Productivity', category: 'productivity' },
  { label: 'Communication', category: 'communication' },
  { label: 'Design', category: 'images & design' },
  { label: 'Code', category: 'developer tools' },
];
const BUILT_IN_APPS: { key: string; id: BuiltInAppId; name: string; logo: string; description: string; categories: string[] }[] = [
  { key: 'email', id: 'email', name: 'Gmail & email', logo: '/assets/apps/gmail.svg', description: 'Read inboxes, draft messages, and send with approval.', categories: ['communication', 'productivity'] },
  { key: 'google', id: 'google', name: 'Google Workspace', logo: '/assets/apps/google-workspace.svg', description: 'Sign in to connect Gmail and Google Calendar.', categories: ['communication', 'productivity'] },
  { key: 'outlook', id: 'email', name: 'Outlook & Microsoft 365', logo: '/assets/apps/outlook.svg', description: 'Connect Outlook, Hotmail, or Microsoft 365 mail with OAuth.', categories: ['communication', 'productivity'] },
  { key: 'github', id: 'github', name: 'GitHub', logo: '/assets/apps/github.svg', description: 'Work with repositories, issues, and pull requests.', categories: ['developer tools'] },
  { key: 'calendar', id: 'calendar', name: 'Calendar', logo: '/assets/apps/calendar.svg', description: 'Read events from a private calendar link.', categories: ['productivity'] },
  { key: 'webSearch', id: 'webSearch', name: 'Web Search', logo: '/assets/apps/web-search.svg', description: 'Connect Tavily, Serper, Brave Search, or SearXNG.', categories: ['productivity', 'developer tools'] },
];
const CATALOG_PREVIEW_APPS: { slug: string; name: string; logo?: string; description: string; categories: string[] }[] = [
  ...FEATURED_APPS,
  { slug: 'notion', name: 'Notion', logo: '/assets/apps/notion.png', description: 'Search, create, and update pages and databases.', categories: ['productivity'] },
  { slug: 'slack', name: 'Slack', logo: '/assets/apps/slack.svg', description: 'Read channels, search messages, and post updates.', categories: ['communication'] },
  { slug: 'googledocs', name: 'Google Docs', logo: '/assets/apps/google-docs.png', description: 'Read, create, and edit Google Docs documents.', categories: ['productivity'] },
  { slug: 'googlesheets', name: 'Google Sheets', logo: '/assets/apps/google-sheets.png', description: 'Read and update spreadsheets and rows.', categories: ['productivity'] },
  { slug: 'googledrive', name: 'Google Drive', logo: '/assets/apps/google-drive.svg', description: 'Browse, search, and organize files in Drive.', categories: ['productivity'] },
  { slug: 'linear', name: 'Linear', logo: '/assets/apps/linear.png', description: 'Manage issues, cycles, and project roadmaps.', categories: ['developer tools', 'productivity'] },
  { slug: 'jira', name: 'Atlassian / Jira', logo: '/assets/apps/atlassian.png', description: 'Track tickets, sprints, and Confluence pages.', categories: ['developer tools', 'productivity'] },
  { slug: 'canva', name: 'Canva', logo: '/assets/apps/canva.png', description: 'Create and manage Canva designs and assets.', categories: ['images & design'] },
  { slug: 'figma', name: 'Figma', logo: '/assets/apps/figma.svg', description: 'Inspect files, comments, and design components.', categories: ['images & design'] },
  { slug: 'dropbox', name: 'Dropbox', logo: '/assets/apps/dropbox.png', description: 'Access and organize cloud files and folders.', categories: ['productivity'] },
  { slug: '1password', name: '1Password', logo: '/assets/apps/1password.svg', description: 'Manage vaults and securely look up items.', categories: ['security & identity tools'] },
  { slug: 'discord', name: 'Discord', logo: '/assets/apps/discord.svg', description: 'Read servers, channels, and send messages.', categories: ['communication'] },
  { slug: 'trello', name: 'Trello', logo: '/assets/apps/trello.svg', description: 'Organize boards, lists, and task cards.', categories: ['productivity'] },
  { slug: 'airtable', name: 'Airtable', logo: '/assets/apps/airtable.svg', description: 'Query and update bases, tables, and records.', categories: ['productivity'] },
  { slug: 'hubspot', name: 'HubSpot', logo: '/assets/apps/hubspot.svg', description: 'Manage contacts, deals, and CRM pipelines.', categories: ['communication', 'productivity'] },
  { slug: 'stripe', name: 'Stripe', logo: '/assets/apps/stripe.svg', description: 'Inspect customers, invoices, and payments.', categories: ['developer tools'] },
];
const titleCase = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bAi\b/g, 'AI').replace(/\bCrm\b/g, 'CRM').replace(/\bSeo\b/g, 'SEO').replace(/\bIt\b/g, 'IT').replace(/\bHr\b/g, 'HR').replace(/\bSms\b/g, 'SMS').replace(/\bUrl\b/g, 'URL').replace(/\bOcr\b/g, 'OCR');
const pillLabel = (cat: string) => PILLS.find((p) => p.category === cat)?.label ?? titleCase(cat);

type View = { kind: 'all' } | { kind: 'category'; category: string } | { kind: 'connected' };

function BuiltInAppRow({ app, connected, onSelect }: { app: (typeof BUILT_IN_APPS)[number]; connected: boolean; onSelect: (id: BuiltInAppId) => void }) {
  return (
    <div className="app-row" title={app.description}>
      <ToolkitLogo name={app.name} logo={app.logo} />
      <span className="app-row__text">
        <span className="app-row__name">{app.name}</span>
        <span className="app-row__desc">{app.description}</span>
      </span>
      <button type="button" className={connected ? 'app-row__connected is-manage' : 'app-row__connect'} onClick={() => onSelect(app.id)}>
        {connected ? <><Icon name="check" size={12} opacity={0.56} /><span className="app-row__connected-label">Connected</span><span className="app-row__disconnect-label">Manage</span></> : 'Connect'}
      </button>
    </div>
  );
}

function PreviewCatalogRow({ app, onUnlock }: { app: (typeof CATALOG_PREVIEW_APPS)[number]; onUnlock: (name: string) => void }) {
  return (
    <div className="app-row" title={app.description}>
      <ToolkitLogo name={app.name} logo={app.logo} />
      <span className="app-row__text">
        <span className="app-row__name">{app.name}</span>
        <span className="app-row__desc">{app.description}</span>
      </span>
      <button type="button" className="app-row__connect" onClick={() => onUnlock(app.name)}>Connect</button>
    </div>
  );
}

function AppRow({ app, onChanged }: { app: Toolkit; onChanged: () => void }) {
  const [state, setState] = useState<'idle' | 'busy' | 'waiting' | 'confirm'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);
  const [shopifySetup, setShopifySetup] = useState(false);
  const [authConfigId, setAuthConfigId] = useState('');
  useEffect(() => { setState('idle'); setFallbackUrl(null); }, [app.connected]);

  useEffect(() => {
    if (state !== 'waiting' || app.connected) return;
    let active = true;
    const check = () => {
      void api.apps(app.slug).then(({ connected }) => {
        if (active && connected.includes(app.slug)) onChanged();
      }).catch(() => {});
    };
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') check();
    }, 5000);
    const timeout = window.setTimeout(() => {
      setState('idle');
      setError('Sign-in is still pending. Try again if you closed it.');
    }, 180_000);
    window.addEventListener('focus', check);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.clearTimeout(timeout);
      window.removeEventListener('focus', check);
    };
  }, [state, app.slug, app.connected, onChanged]);

  const connect = async () => {
    setState('busy'); setError(null); setFallbackUrl(null);
    const popup = openPopup('about:blank');
    try {
      const { redirectUrl } = await api.connect(app.slug, undefined, undefined, authConfigId.trim() || undefined);
      setFallbackUrl(redirectUrl);
      if (popup && !popup.closed) {
        popup.location.href = redirectUrl;
        popup.focus();
      }
      setShopifySetup(false);
      setState('waiting');
    } catch (e) {
      popup?.close();
      setError((e as Error).message || 'Couldn’t start the connection');
      setState('idle');
    }
  };
  const disconnect = async () => {
    if (state !== 'confirm') { setState('confirm'); return; }
    setState('busy'); setError(null);
    try { await api.disconnect(app.slug); onChanged(); } catch (e) { setError((e as Error).message); setState('idle'); }
  };

  return (<>
    <div className="app-row" title={app.description}>
      <ToolkitLogo name={app.name} logo={app.logo} />
      <span className="app-row__text">
        <span className="app-row__name">{app.name}</span>
        {fallbackUrl ? <a className="app-row__link" href={fallbackUrl} target="_blank" rel="noreferrer noopener">Open sign-in ↗</a>
          : app.description && <span className="app-row__desc">{app.description}</span>}
      </span>
      {app.connected ? (
        <button type="button" className={`app-row__connected${state === 'confirm' ? ' is-confirm' : ''}`} onClick={disconnect} onMouseLeave={() => state === 'confirm' && setState('idle')} disabled={state === 'busy'}>
          {state === 'confirm' ? 'Disconnect?' : <><Icon name="check" size={12} opacity={0.56} /><span className="app-row__connected-label">Connected</span><span className="app-row__disconnect-label">Disconnect</span></>}
        </button>
      ) : app.noAuth ? (
        <span className="app-row__connected is-static"><Icon name="check" size={12} opacity={0.56} />Built in</span>
      ) : (
        <button type="button" className="app-row__connect"
          aria-label={state === 'idle' ? `Connect ${app.name}` : undefined}
          aria-expanded={app.slug === 'shopify' ? shopifySetup : undefined}
          onClick={() => {
            if (state === 'waiting') onChanged();
            else if (app.slug === 'shopify') setShopifySetup((open) => !open);
            else void connect();
          }} disabled={state === 'busy'}>
          {state === 'busy' ? 'Opening…' : state === 'waiting' ? 'Check status' : 'Connect'}
        </button>
      )}
    </div>
    {shopifySetup && !app.connected && (
      <form className="app-connect-setup" onSubmit={(event) => { event.preventDefault(); void connect(); }}>
        <p>Create a Shopify OAuth config in the Composio project for this catalog. <a href="https://docs.composio.dev/toolkits/shopify" target="_blank" rel="noreferrer noopener">Shopify setup guide ↗</a></p>
        <label>
          <span>Shopify auth config ID (optional if you have one config)</span>
          <input className="text-input" placeholder="ac_…" value={authConfigId} onChange={(event) => setAuthConfigId(event.target.value)} />
        </label>
        <button type="submit" className="cfg-btn cfg-btn--primary" disabled={state === 'busy'}>Continue to Shopify</button>
      </form>
    )}
    {error && <div className="app-connect-error" role="alert">{error}</div>}
  </>);
}

function Grid({ apps, onChanged }: { apps: Toolkit[]; onChanged: () => void }) {
  return (
    <div className="app-grid">
      {apps.map((a) => <AppRow key={a.slug} app={a} onChanged={onChanged} />)}
    </div>
  );
}

function Section({ title, apps, onViewAll, onChanged }: { title: string; apps: Toolkit[]; onViewAll?: () => void; onChanged: () => void }) {
  if (!apps.length) return null;
  return (
    <section className="apps-section">
      <div className="apps-section__head">
        <span className="apps-section__title">{title}</span>
        {onViewAll && <button type="button" className="link-btn link-btn--small" onClick={onViewAll}>View all</button>}
      </div>
      <Grid apps={apps} onChanged={onChanged} />
    </section>
  );
}

function isBuiltInConnected(status: ConnectorStatus | null, key: string, id: BuiltInAppId): boolean {
  if (!status) return false;
  if (key === 'outlook') return !!status.email.accounts?.some((a) => a.enabled && a.authType === 'microsoft');
  if (key === 'email') {
    const accounts = status.email.accounts ?? [];
    if (accounts.length > 0) return accounts.some((a) => a.enabled && a.authType !== 'microsoft');
    return !!(status.email.configured && status.email.enabled);
  }
  const conn = status[id];
  if (!conn) return false;
  return 'connected' in conn ? !!conn.connected : !!(conn.configured && conn.enabled);
}

export function ConnectAppsModal() {
  const setModal = useStore((s) => s.setModal);
  const connectionsVersion = useStore((s) => s.connectionsVersion);
  const primary = useStore((s) => s.bots.find((b) => b.isPrimary));
  const close = useCallback(() => setModal(null), [setModal]);
  const [view, setView] = useState<View>({ kind: 'all' });
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [data, setData] = useState<AppsResponse | null>(null);
  const [connectorStatus, setConnectorStatus] = useState<ConnectorStatus | null>(null);
  const [connectedApps, setConnectedApps] = useState<Toolkit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [bump, setBump] = useState(0);
  const [unlockApp, setUnlockApp] = useState<string | null>(null);
  const [composioKey, setComposioKey] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const refresh = useCallback(() => setBump((n) => n + 1), []);

  const saveComposio = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!composioKey.trim()) return;
    setSavingKey(true); setKeyError(null);
    try {
      await api.saveComposioKey(composioKey.trim());
      setComposioKey('');
      setUnlockApp(null);
      refresh();
    } catch (err) {
      setKeyError((err as Error).message || 'Could not save Composio API key.');
    } finally {
      setSavingKey(false);
    }
  };

  const openBuiltInSetup = useCallback((id: BuiltInAppId) => {
    setModal(null);
    useConfigUI.getState().openAppSettings('apps', id);
  }, [setModal]);

  useEffect(() => { const t = setTimeout(() => setDebounced(search.trim()), 200); return () => clearTimeout(t); }, [search]);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    const category = view.kind === 'category' ? view.category : '';
    api.apps(debounced, category)
      .then((d) => { if (alive) setData(d); })
      .catch((e) => { if (alive) setError(e.message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [debounced, view, connectionsVersion, bump]);

  useEffect(() => {
    let alive = true;
    configApi.connectors()
      .then((s) => { if (alive) setConnectorStatus(s); })
      .catch(() => {});
    return () => { alive = false; };
  }, [connectionsVersion, bump]);

  // Connected list (for the header chip and the Connected view): resolve the connected slugs to full entries.
  useEffect(() => {
    if (!data) return;
    if (data.connectedApps?.length) { setConnectedApps(data.connectedApps); return; }
    const missing = data.connected.filter((s) => !data.apps.some((a) => a.slug === s));
    if (!missing.length) { setConnectedApps(data.apps.filter((a) => a.connected)); return; }
    let alive = true;
    Promise.all(data.connected.map((s) => api.apps(s).then((r) => r.apps.find((a) => a.slug === s)).catch(() => undefined)))
      .then((list) => { if (alive) setConnectedApps(list.filter((a): a is Toolkit => !!a)); });
    return () => { alive = false; };
  }, [data]);

  // Refresh after the OAuth popup reports back.
  useEffect(() => {
    const onMsg = (e: MessageEvent) => { if ((e.data as { type?: string })?.type === 'grokbot-connected') refresh(); };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [refresh]);

  const apps = data?.apps ?? [];
  const featuredApps = data?.featuredApps ?? [];
  const featuredSlugs = new Set(featuredApps.map((app) => app.slug));
  const catalogApps = [...featuredApps, ...apps.filter((app) => !featuredSlugs.has(app.slug))];
  const catalogConfigured = data?.configured !== false;
  const searching = debounced.length > 0;
  const query = debounced.toLowerCase();
  const moreCategories = useMemo(() => (data?.categories ?? []).filter((c) => !PILLS.some((p) => p.category === c)), [data?.categories]);
  const activeCategory = view.kind === 'category' ? view.category : null;
  const moreActive = activeCategory !== null && !PILLS.some((p) => p.category === activeCategory);

  const builtInWithStatus = useMemo(
    () => BUILT_IN_APPS.map((app) => ({ app, connected: isBuiltInConnected(connectorStatus, app.key, app.id) })),
    [connectorStatus],
  );
  const connectedBuiltIn = useMemo(() => builtInWithStatus.filter((x) => x.connected), [builtInWithStatus]);
  const matchingBuiltIn = useMemo(() => builtInWithStatus.filter(({ app }) => {
    if (activeCategory && !app.categories.includes(activeCategory)) return false;
    if (query && !app.name.toLowerCase().includes(query) && !app.description.toLowerCase().includes(query) && !app.id.toLowerCase().includes(query)) return false;
    return true;
  }), [builtInWithStatus, activeCategory, query]);

  const matchingPreview = useMemo(() => {
    if (catalogConfigured) return [];
    return CATALOG_PREVIEW_APPS.filter((app) => {
      if (activeCategory && !app.categories.includes(activeCategory)) return false;
      if (query && !app.name.toLowerCase().includes(query) && !app.description.toLowerCase().includes(query) && !app.slug.includes(query)) return false;
      return true;
    });
  }, [catalogConfigured, activeCategory, query]);

  const builtInSection = matchingBuiltIn.length > 0 ? (
    <section className="apps-section">
      <div className="apps-section__head">
        <span className="apps-section__title">Ready to connect</span>
      </div>
      <div className="app-grid">
        {matchingBuiltIn.map(({ app, connected }) => (
          <BuiltInAppRow key={app.key} app={app} connected={connected} onSelect={openBuiltInSetup} />
        ))}
      </div>
    </section>
  ) : null;

  const catalogUnlockPanel = !catalogConfigured ? (
    <div className={`apps-notice${unlockApp ? ' is-open' : ''}`}>
      <div className="apps-notice__head">
        <div>
          <strong>{unlockApp ? `Connect ${unlockApp} & 300+ more apps` : 'Unlock 300+ apps (Slack, Notion, Google Docs, Linear…)'}</strong>
          <span>Add a <a href="https://app.composio.dev/settings" target="_blank" rel="noreferrer noopener">Composio API key ↗</a> to enable app sign-in. Some apps also require their own OAuth configuration.</span>
        </div>
        {!unlockApp && (
          <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => setUnlockApp('more apps')}>Add key</button>
        )}
      </div>
      {unlockApp && (
        <form className="apps-notice__form" onSubmit={(e) => void saveComposio(e)}>
          <input className="text-input" type="password" autoComplete="off" placeholder="Paste Composio API key…" value={composioKey} onChange={(e) => setComposioKey(e.target.value)} autoFocus />
          <button type="submit" className="cfg-btn cfg-btn--primary" disabled={savingKey || composioKey.trim().length < 10}>{savingKey ? 'Checking…' : 'Save & unlock'}</button>
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={savingKey} onClick={() => { setUnlockApp(null); setKeyError(null); }}>Cancel</button>
        </form>
      )}
      {keyError && <div className="cfg-error cfg-error--small">{keyError}</div>}
    </div>
  ) : null;

  const previewSection = !catalogConfigured && matchingPreview.length > 0 ? (
    <section className="apps-section">
      <div className="apps-section__head">
        <span className="apps-section__title">{searching ? `Catalog results${activeCategory ? ` in ${pillLabel(activeCategory)}` : ''}` : activeCategory ? pillLabel(activeCategory) : 'Popular apps'}</span>
      </div>
      <div className="app-grid">
        {matchingPreview.map((app) => (
          <PreviewCatalogRow key={app.slug} app={app} onUnlock={(name) => { setUnlockApp(name); setKeyError(null); }} />
        ))}
      </div>
    </section>
  ) : null;

  let body: React.ReactNode;
  if (error) body = <>{builtInSection}<div className="apps-empty">Couldn’t load the app catalog. {error}</div></>;
  else if (!data && loading) body = <>{builtInSection}<div className="apps-empty">Loading apps…</div></>;
  else if (view.kind === 'connected') {
    const hasAny = connectedBuiltIn.length > 0 || connectedApps.length > 0;
    body = hasAny ? (
      <>
        {connectedBuiltIn.length > 0 && (
          <section className="apps-section">
            <div className="apps-section__head"><span className="apps-section__title">Connected built-in apps</span></div>
            <div className="app-grid">
              {connectedBuiltIn.map(({ app }) => (
                <BuiltInAppRow key={app.key} app={app} connected onSelect={openBuiltInSetup} />
              ))}
            </div>
          </section>
        )}
        <Section title="Connected catalog apps" apps={connectedApps} onChanged={refresh} />
      </>
    ) : <div className="apps-empty">No apps connected yet.</div>;
  } else if (searching || view.kind === 'category') {
    body = (matchingBuiltIn.length > 0 || catalogApps.length > 0 || matchingPreview.length > 0) ? (
      <>
        {unlockApp && catalogUnlockPanel}
        {builtInSection}
        <Section title={searching ? `Results${activeCategory ? ` in ${pillLabel(activeCategory)}` : ''}` : pillLabel(activeCategory!)} apps={catalogApps} onChanged={refresh} />
        {previewSection}
        {!unlockApp && catalogUnlockPanel}
      </>
    ) : (
      <>
        <div className="apps-empty">{searching ? `No apps match “${debounced}”.` : `No apps in ${pillLabel(activeCategory!)}.`}</div>
        {catalogUnlockPanel}
      </>
    );
  } else {
    body = (
      <>
        {unlockApp && catalogUnlockPanel}
        {builtInSection}
        {catalogConfigured ? (
          <>
            <Section title="Featured apps" apps={featuredApps} onChanged={refresh} />
            <Section title="Popular apps" apps={apps.filter((app) => !featuredSlugs.has(app.slug)).slice(0, 6)} onChanged={refresh} />
            {PILLS.map((p) => {
              const list = apps.filter((a) => !featuredSlugs.has(a.slug) && a.categories.includes(p.category));
              return <Section key={p.category} title={p.label} apps={list.slice(0, 4)} onViewAll={list.length > 2 ? () => setView({ kind: 'category', category: p.category }) : undefined} onChanged={refresh} />;
            })}
          </>
        ) : (
          <>
            {previewSection}
            {!unlockApp && catalogUnlockPanel}
          </>
        )}
      </>
    );
  }

  const connectedCount = connectedBuiltIn.length + (data?.connected.length ?? 0);
  const headerLogos = [
    ...connectedBuiltIn.map((x) => ({ slug: x.app.key, logo: x.app.logo })),
    ...connectedApps.filter((a) => !!a.logo).map((a) => ({ slug: a.slug, logo: a.logo! })),
  ].slice(0, 4);

  return (
    <Modal onClose={close} className="apps-modal" label="Connect Apps">
      <button type="button" className="modal__close apps-modal__close" onClick={close} aria-label="Close"><Icon name="close" size={16} opacity={0.68} /></button>
      <div className="apps-modal__head">
        <div className="apps-modal__titlerow">
          <span className="apps-modal__title">Connect Apps</span>
          <button type="button" className={`apps-modal__connected${view.kind === 'connected' ? ' is-active' : ''}`} onClick={() => setView(view.kind === 'connected' ? { kind: 'all' } : { kind: 'connected' })}>
            {headerLogos.length > 0 && (
              <span className="apps-modal__connected-logos">
                {headerLogos.map((a) => <img key={a.slug} src={a.logo} alt="" />)}
              </span>
            )}
            <span>{connectedCount} connected</span>
            <Icon name="chev_right" size={12} opacity={0.56} />
          </button>
        </div>
        <div className="apps-modal__controls">
          <div className="apps-modal__searchrow">
            <label className="pill-input">
              <Icon name="search" size={14} opacity={0.56} />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search apps and skills" aria-label="Search apps" />
            </label>
            <button type="button" className="pill-chip" title="Bot templates are coming soon" disabled>
              {primary && <BotAvatarFor bot={primary} size={22} />}
              <span>Bot templates</span>
              <Icon name="share" size={12} opacity={0.56} />
            </button>
          </div>
          <div className="cat-pills">
            <button type="button" className={`cat-pill${view.kind === 'all' ? ' is-active' : ''}`} onClick={() => setView({ kind: 'all' })}>All</button>
            {PILLS.map((p) => (
              <button key={p.category} type="button" className={`cat-pill${activeCategory === p.category ? ' is-active' : ''}`} onClick={() => setView({ kind: 'category', category: p.category })}>{p.label}</button>
            ))}
            <span className="cat-pill-anchor">
              <button type="button" className={`cat-pill${moreActive ? ' is-active' : ''}`} onClick={() => setMore(!more)} aria-expanded={more}>
                {moreActive ? pillLabel(activeCategory!) : 'More'}
                <Icon name="chev_down" size={10} opacity={0.66} />
              </button>
              {more && (
                <Menu onClose={() => setMore(false)} items={moreCategories.map((c) => ({ label: titleCase(c), onSelect: () => setView({ kind: 'category', category: c }) }))} />
              )}
            </span>
          </div>
        </div>
      </div>
      <div className={`apps-modal__body${loading ? ' is-loading' : ''}`}>{body}</div>
    </Modal>
  );
}
