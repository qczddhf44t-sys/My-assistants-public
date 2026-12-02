import { useEffect, useState, type FormEvent } from 'react';
import { configApi, type ConnectorAccount, type EmailSetup, type MailServers } from '../../lib/configApi';
import { Field } from './ui';

const providers = {
  gmail: { name: 'Gmail / Google Workspace', domains: ['gmail.com', 'googlemail.com'], imapHost: 'imap.gmail.com', smtpHost: 'smtp.gmail.com', smtpPort: 465, help: 'https://myaccount.google.com/apppasswords' },
  icloud: { name: 'iCloud Mail', domains: ['icloud.com', 'me.com', 'mac.com'], imapHost: 'imap.mail.me.com', smtpHost: 'smtp.mail.me.com', smtpPort: 587, help: 'https://support.apple.com/102654' },
  yahoo: { name: 'Yahoo Mail', domains: ['yahoo.com', 'ymail.com', 'rocketmail.com'], imapHost: 'imap.mail.yahoo.com', smtpHost: 'smtp.mail.yahoo.com', smtpPort: 465, help: 'https://help.yahoo.com/kb/imap-settings-sln4075.html' },
  fastmail: { name: 'Fastmail', domains: ['fastmail.com', 'fastmail.fm'], imapHost: 'imap.fastmail.com', smtpHost: 'smtp.fastmail.com', smtpPort: 465, help: 'https://www.fastmail.help/hc/en-us/articles/1500000278342-Server-names-and-ports' },
  zoho: { name: 'Zoho Mail', domains: ['zoho.com', 'zohomail.com', 'zohomail.eu'], imapHost: 'imap.zoho.com', smtpHost: 'smtp.zoho.com', smtpPort: 465, help: 'https://www.zoho.com/mail/help/imap-access.html' },
};
type PasswordProvider = keyof typeof providers | 'custom';
type Provider = PasswordProvider | 'microsoft';
type SavedSettings = Awaited<ReturnType<typeof configApi.emailServerSettings>>;

function detectProvider(address: string): Provider {
  const domain = address.trim().toLowerCase().split('@')[1];
  if (['outlook.com', 'hotmail.com', 'live.com', 'msn.com'].includes(domain) || domain?.endsWith('.onmicrosoft.com')) return 'microsoft';
  return (Object.keys(providers) as (keyof typeof providers)[]).find((key) => providers[key].domains.includes(domain)) ?? 'custom';
}

interface Props {
  account?: ConnectorAccount;
  settings?: SavedSettings;
  busy: boolean;
  onSave: (setup: EmailSetup) => void;
  onMicrosoftConnected: (address: string) => void;
}

export function EmailConnectionForm({ account, settings, busy, onSave, onMicrosoftConnected }: Props) {
  const [address, setAddress] = useState(settings?.email ?? account?.address ?? '');
  const [choice, setChoice] = useState<Provider | 'auto'>(settings ? 'custom' : 'auto');
  const detected = detectProvider(address);
  const provider = account?.authType === 'microsoft' ? 'microsoft' : choice === 'auto' ? detected : choice;
  return <>
    <div className="cfg-grid">
      <Field htmlFor="email-address" label="Email address"><input id="email-address" form="email-connect" type="email" className="text-input" required autoComplete="email" value={address} disabled={!!account} onChange={e => setAddress(e.target.value)} placeholder="you@example.com" /></Field>
      {account?.authType !== 'microsoft' && <Field htmlFor="email-provider" label="Email provider">
        <select id="email-provider" className="text-input" value={choice} onChange={e => setChoice(e.target.value as typeof choice)}>
          <option value="auto">Detect from address</option>
          {Object.entries(providers).map(([value, p]) => <option key={value} value={value}>{p.name}</option>)}
          <option value="microsoft">Outlook / Microsoft 365</option>
          <option value="custom">Other IMAP / SMTP provider</option>
        </select>
      </Field>}
    </div>
    {provider === 'microsoft'
      ? <MicrosoftSignIn email={address.trim()} accountId={account?.id} onConnected={onMicrosoftConnected} />
      : <PasswordSetup key={provider} address={address.trim()} provider={provider} settings={settings} busy={busy} editing={!!account} onSave={onSave} />}
  </>;
}

function PasswordSetup({ provider, address, settings, busy, editing, onSave }: {
  provider: PasswordProvider; address: string; settings?: SavedSettings; busy: boolean; editing: boolean; onSave: (setup: EmailSetup) => void;
}) {
  const preset = provider === 'custom' ? undefined : providers[provider];
  const [servers, setServers] = useState<MailServers>(() => settings ?? {
    imapHost: preset?.imapHost ?? '', imapPort: 993, imapSecure: true,
    smtpHost: preset?.smtpHost ?? '', smtpPort: preset?.smtpPort ?? 587, smtpSecure: preset?.smtpPort === 465,
  });
  const [advanced, setAdvanced] = useState(false);
  const [username, setUsername] = useState(settings?.username ?? '');
  const [smtpUsername, setSmtpUsername] = useState(settings?.smtpUsername ?? '');
  const [password, setPassword] = useState('');
  const [smtpPassword, setSmtpPassword] = useState('');
  const showServers = !preset || advanced;
  const imapLogin = username.trim() || (provider === 'icloud' ? address.split('@')[0] : address);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave({ ...servers, imapHost: servers.imapHost.trim(), smtpHost: servers.smtpHost.trim(), email: address, username: imapLogin,
      smtpUsername: smtpUsername.trim() || (provider === 'icloud' ? address : undefined),
      password: provider === 'gmail' ? password.replace(/\s+/g, '') : password, smtpPassword: smtpPassword || undefined });
  };
  return <form id="email-connect" className="connector-editor" onSubmit={submit}>
    {preset && <p className="cfg-field__hint">{preset.name} server settings are filled in. Use an app password for this mailbox. <a href={preset.help} target="_blank" rel="noreferrer">Provider instructions ↗</a>{provider === 'gmail' && <> You can also <a href="#google-oauth-connections">sign in with Google</a>.</>}</p>}
    <Field htmlFor="email-password" label={preset ? 'App password' : 'Password or app password'}>
      <input id="email-password" className="text-input" type="password" autoComplete="new-password" required value={password} onChange={e => setPassword(e.target.value)} />
    </Field>
    {preset && <button type="button" className="link-btn" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>{advanced ? 'Hide server settings' : 'Edit server settings'}</button>}
    {showServers && <>
      {!preset && <p className="cfg-field__hint">Choose your mailbox host above or enter the incoming and outgoing server settings from your provider.</p>}
      {(['imap', 'smtp'] as const).map(protocol => {
        const host = protocol === 'imap' ? 'imapHost' : 'smtpHost';
        const port = protocol === 'imap' ? 'imapPort' : 'smtpPort';
        const secure = protocol === 'imap' ? 'imapSecure' : 'smtpSecure';
        const name = protocol.toUpperCase();
        return <div className="mail-server-fields" key={protocol}>
          <Field htmlFor={host} label={`${name} server`}><input id={host} className="text-input" required value={servers[host]} onChange={e => setServers({ ...servers, [host]: e.target.value })} placeholder={`${protocol}.example.com`} /></Field>
          <Field htmlFor={port} label={`${name} port`}><input id={port} className="text-input" required type="number" min={1} max={65535} value={servers[port] || ''} onChange={e => setServers({ ...servers, [port]: Number(e.target.value) })} /></Field>
          <Field htmlFor={secure} label={`${name} security`}><select id={secure} className="text-input" value={servers[secure] ? 'tls' : 'starttls'} onChange={e => setServers({ ...servers, [secure]: e.target.value === 'tls' })}><option value="tls">TLS</option><option value="starttls">STARTTLS</option></select></Field>
        </div>;
      })}
      <details className="connection-setup">
        <summary>Separate usernames or outgoing password</summary>
        <div className="cfg-grid">
          <Field htmlFor="imap-login" label="IMAP username"><input id="imap-login" className="text-input" placeholder={imapLogin || 'Email address'} value={username} onChange={e => setUsername(e.target.value)} /></Field>
          <Field htmlFor="smtp-login" label="SMTP username"><input id="smtp-login" className="text-input" placeholder={provider === 'icloud' ? address : 'Same as IMAP'} value={smtpUsername} onChange={e => setSmtpUsername(e.target.value)} /></Field>
          <Field htmlFor="smtp-password" label="SMTP password"><input id="smtp-password" type="password" className="text-input" autoComplete="new-password" placeholder="Same as IMAP password" value={smtpPassword} onChange={e => setSmtpPassword(e.target.value)} /></Field>
        </div>
      </details>
    </>}
    <button className="cfg-btn cfg-btn--primary connector-save" disabled={busy}>{busy ? 'Verifying…' : editing ? 'Verify and save changes' : 'Verify and connect'}</button>
  </form>;
}

function MicrosoftSignIn({ email, accountId, onConnected }: { email: string; accountId?: string; onConnected: (address: string) => void }) {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [clientId, setClientId] = useState('');
  const [busy, setBusy] = useState(false);
  const [flow, setFlow] = useState<Awaited<ReturnType<typeof configApi.microsoftMailStart>> | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    configApi.microsoftMailStatus().then(s => { if (active) setConfigured(s.clientConfigured); }).catch(e => { if (active) { setConfigured(false); setError(e.message); } });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!flow) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const expires = Date.now() + flow.expiresIn * 1000;
    async function poll() {
      try {
        if (Date.now() >= expires) throw new Error('The sign-in code expired. Start sign-in again.');
        const result = await configApi.microsoftMailPoll(flow!.id);
        if (!active) return;
        if (result.pending) timer = setTimeout(() => void poll(), Math.max(1, result.interval) * 1000);
        else { setFlow(null); onConnected(result.address); }
      } catch (e) { if (active) { setFlow(null); setError((e as Error).message); } }
    }
    timer = setTimeout(() => void poll(), Math.max(1, flow.interval) * 1000);
    return () => { active = false; clearTimeout(timer); };
  }, [flow, onConnected]);
  async function start(event: FormEvent) {
    event.preventDefault();
    setError(''); setBusy(true);
    try { setFlow(await configApi.microsoftMailStart({ email, clientId: clientId.trim() || undefined, accountId })); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <form id="email-connect" className="connector-editor" onSubmit={start}>
    {!flow && configured === false && <>
      <Field htmlFor="microsoft-client-id" label="Microsoft application (client) ID"><input className="text-input" id="microsoft-client-id" value={clientId} required onChange={e => setClientId(e.target.value)} /></Field>
      <details className="connection-setup"><summary>Set up a Microsoft application</summary><p className="cfg-field__hint">In <a href="https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade" target="_blank" rel="noreferrer">Microsoft Entra app registrations ↗</a>, register an app for the account types you use. Under Authentication, add “Mobile and desktop applications” and enable public client flows. Add the delegated Office 365 Exchange Online permissions <code>IMAP.AccessAsUser.All</code> and <code>SMTP.Send</code>, then copy the application ID here.</p></details>
    </>}
    {flow ? <div className="connection-summary" role="status"><strong>{flow.code}</strong><p>Open Microsoft sign-in and enter this code for {email}. This page updates after you sign in.</p><a className="cfg-btn cfg-btn--secondary connector-save" target="_blank" rel="noreferrer" href={flow.url}>Open Microsoft sign-in ↗</a></div>
      : <button type="submit" className="cfg-btn cfg-btn--primary connector-save" disabled={busy || configured === null}>Sign in with Microsoft</button>}
    {error && <p role="alert" className="cfg-field__hint">{error}</p>}
  </form>;
}
