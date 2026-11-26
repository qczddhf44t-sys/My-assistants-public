import { useCallback, useEffect, useState, type ChangeEvent } from 'react';
import { configApi, type CustomLlmPreset, type LlmProviderId, type LlmProviderStatus, type LlmStatus } from '../../lib/configApi';
import { ConfirmButton, Field } from './ui';

const CARDS: { id: 'claude' | 'gemini'; name: string; title: string; sub: string; href: string; linkLabel: string; paid?: boolean }[] = [
  {
    id: 'gemini',
    name: 'Gemini',
    title: 'Gemini — AI Studio API key',
    sub: 'Use an API key from Google AI Studio. This is separate from Google AI Pro (the €20 Gemini app plan), which does not include API keys. Only Flash and Flash-Lite models on the API free tier are listed as available. If the API quota is reached, this app falls back to ChatGPT for that reply. This app will not turn on Cloud billing.',
    href: 'https://aistudio.google.com/app/apikey',
    linkLabel: 'Get a free Gemini API key (Google AI Studio)',
  },
  {
    id: 'claude',
    name: 'Claude',
    title: 'Claude',
    sub: 'Anthropic has no free tier for this API: a key from the Anthropic Console is billed by Anthropic for every request. Opt-in only — nothing uses Claude unless you save a key here AND choose Claude as the default or for a Bot.',
    href: 'https://console.anthropic.com/settings/keys',
    linkLabel: 'Get a Claude API key (paid)',
    paid: true,
  },
];

/** Fallback presets in case an older server doesn’t send them. All have free tiers. */
const FALLBACK_PRESETS: CustomLlmPreset[] = [
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  { id: 'openrouter', name: 'OpenRouter (:free models)', baseUrl: 'https://openrouter.ai/api/v1', model: 'meta-llama/llama-3.3-70b-instruct:free' },
  { id: 'gemini', name: 'Google Gemini (OpenAI-compatible)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  { id: 'mistral', name: 'Mistral (free tier)', baseUrl: 'https://api.mistral.ai/v1', model: 'mistral-small-latest' },
  { id: 'nvidia', name: 'NVIDIA', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'openai/gpt-oss-20b' },
  { id: 'zai', name: 'Z.ai (GLM-4.7-Flash free)', baseUrl: 'https://api.z.ai/api/paas/v4', model: 'glm-4.7-flash' },
  { id: 'cohere', name: 'Cohere (trial key)', baseUrl: 'https://api.cohere.ai/compatibility/v1', model: 'command-a-plus-05-2026' },
];
const PRESET_KEY_LINKS: Record<string, string> = {
  groq: 'https://console.groq.com/keys',
  openrouter: 'https://openrouter.ai/keys',
  gemini: 'https://aistudio.google.com/app/apikey',
  mistral: 'https://console.mistral.ai/api-keys',
  nvidia: 'https://build.nvidia.com/settings/api-keys',
  zai: 'https://z.ai/manage-apikey/apikey-list',
  cohere: 'https://dashboard.cohere.com/api-keys',
};

export function LlmConnections() {
  const [status, setStatus] = useState<LlmStatus | null>(null);
  const [keys, setKeys] = useState<{ claude: string; gemini: string }>({ claude: '', gemini: '' });
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = useCallback(() => configApi.llmStatus().then(setStatus).catch((error) => setNote((error as Error).message)), []);
  useEffect(() => { void load(); }, [load]);

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label); setNote(null);
    try { await fn(); await load(); }
    catch (error) { setNote((error as Error).message); }
    finally { setBusy(null); }
  };

  const card = (info: typeof CARDS[number]) => {
    const id = info.id;
    const current: LlmProviderStatus | undefined = status?.[id];
    const connected = !!current?.connected;
    const key = keys[id];
    return (
      <section className="cfg-section" key={id}>
        <button type="button" className="cfg-btn cfg-btn--secondary" aria-expanded={expanded === id} aria-controls={`provider-panel-${id}`} onClick={() => setExpanded(expanded === id ? null : id)}>{info.name} · {connected ? 'Connected' : 'Connect account'} {expanded === id ? '−' : '+'}</button>
        <div id={`provider-panel-${id}`} hidden={expanded !== id}>
        <div className="cfg-card">
          {info.paid ? <div className="cfg-chip" style={{ marginBottom: 8 }}>Paid, usage-billed — not free</div> : <div className="cfg-chip cfg-chip--muted" style={{ marginBottom: 8 }}>{current?.label ?? 'AI Studio API key'}</div>}
          {connected ? (
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">{info.name} connected</div>
                <div className="cfg-row__sub">The key is encrypted on the server and is never shown again.</div>
              </div>
              <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!!busy} onClick={() => void act(`test-${id}`, async () => { const result = await configApi.llmTest(id); setNote(`${info.name} is working. Default model: ${result.model}.`); })}>Test connection</button>
              <ConfirmButton disabled={!!busy} confirmLabel="Disconnect" onConfirm={async () => { await configApi.llmDisconnect(id); await load(); setNote(`${info.name} disconnected.`); }}>Disconnect</ConfirmButton>
            </div>
          ) : null}
          <p className="cfg-field__hint" style={{ marginTop: connected ? 8 : 0 }}>{info.sub}</p>
          {current?.billingNote ? <p className="cfg-field__hint">{current.billingNote}</p> : null}
          <p className="cfg-field__hint"><a href={info.href} target="_blank" rel="noreferrer noopener">{info.linkLabel}</a></p>
          <Field label={connected ? `Replace ${info.name} API key` : `${info.name} API key`} htmlFor={`llm-key-${id}`}>
            <input id={`llm-key-${id}`} className="text-input" type="password" autoComplete="off" value={key} onChange={(e) => setKeys((s) => ({ ...s, [id]: e.target.value }))} placeholder="Paste the key here" />
          </Field>
          <div className="cfg-row" style={{ marginTop: 8, gap: 8 }}>
            <button type="button" className="cfg-btn cfg-btn--primary" disabled={!!busy || !key.trim()} onClick={() => void act(`connect-${id}`, async () => { await configApi.llmConnect(id, key.trim()); setKeys((s) => ({ ...s, [id]: '' })); setNote(`${info.name} connected.`); })}>{connected ? 'Replace key' : 'Connect'}</button>
            {!connected ? <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!!busy || !key.trim()} onClick={() => void act(`testkey-${id}`, async () => { const result = await configApi.llmTest(id, key.trim()); setNote(`This key works. Suggested model: ${result.model}.`); })}>Test key</button> : null}
          </div>
          {connected && current?.models.length ? (
            <Field label="Model" hint={id === 'gemini' ? 'Flash and Flash-Lite models on the API free tier are listed as available. Google AI Pro does not change this list.' : 'The list comes from this key at connect time.'} htmlFor={`llm-model-${id}`}>
              <select id={`llm-model-${id}`} className="text-input" value={current.model ?? ''} disabled={!!busy} onChange={(e) => void act(`model-${id}`, () => configApi.llmSetModel(id, e.target.value))}>
                {current.models.map((model) => <option key={model.id} value={model.id}>{model.displayName || model.id}</option>)}
              </select>
            </Field>
          ) : null}
        </div>
        </div>
      </section>
    );
  };

  const custom = status?.custom;
  const customName = custom?.displayName || 'Custom model';
  const defaultOptions: { value: LlmProviderId; label: string; disabled?: boolean }[] = [
    { value: 'chatgpt', label: 'ChatGPT (free, your account)' },
    { value: 'gemini', label: 'Gemini — AI Studio API key', disabled: !status?.gemini.connected },
    { value: 'claude', label: 'Claude — Paid, usage-billed — not free', disabled: !status?.claude.connected },
    { value: 'custom', label: `${customName} — your own key`, disabled: !custom?.connected },
  ];

  return (
    <>
      {CARDS.map(card)}
      <CustomKeyCard status={custom} busy={busy} act={act} setNote={setNote} />
      <section className="cfg-section">
        <div className="cfg-section__label">Default AI</div>
        <div className="cfg-card">
          <div className="cfg-row__sub" style={{ marginBottom: 8 }}>Every chat uses this unless you pick a model for that chat (click the model under the chat name, or Bot settings). If the chosen provider is missing, errors, or hits a free-tier limit (429), the app falls back to ChatGPT.</div>
          <select className="text-input" aria-label="Default AI provider" value={status?.defaultProvider ?? 'chatgpt'} disabled={!!busy || !status} onChange={(e) => void act('default', () => configApi.llmSetDefault(e.target.value as LlmProviderId))}>
            {defaultOptions.map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}{o.disabled ? ' (not connected)' : ''}</option>)}
          </select>
          {status?.defaultProvider === 'chatgpt' && status.chatgpt?.models.length ? (
            <Field label="Default GPT model" hint="Free with your ChatGPT sign-in — every model listed here comes from your account. Same setting as “Default GPT model” in the ChatGPT card above." htmlFor="llm-default-gpt">
              <select id="llm-default-gpt" className="text-input" value={status.chatgpt.model ?? ''} disabled={!!busy} onChange={(e) => void act('default-gpt', () => configApi.setChatgptModel(e.target.value))}>
                {status.chatgpt.models.map((m) => <option key={m.id} value={m.id}>{m.displayName || m.id}</option>)}
              </select>
            </Field>
          ) : null}
        </div>
      </section>
      {note ? <div className="cfg-field__hint" role="status">{note}</div> : null}
    </>
  );
}

function CustomKeyCard({ status, busy, act, setNote }: { status?: LlmProviderStatus; busy: string | null; act: (label: string, fn: () => Promise<unknown>) => Promise<void>; setNote: (n: string | null) => void }) {
  const presets = status?.presets?.length ? status.presets : FALLBACK_PRESETS;
  const connected = !!status?.connected;
  const [preset, setPreset] = useState('');
  const [form, setForm] = useState({ baseUrl: '', apiKey: '', model: '', displayName: '' });
  useEffect(() => {
    if (!status?.connected) return;
    setForm((f) => ({ ...f, baseUrl: f.baseUrl || status.baseUrl || '', model: f.model || status.model || '', displayName: f.displayName || status.displayName || '' }));
  }, [status?.connected, status?.baseUrl, status?.model, status?.displayName]);
  const pick = (id: string) => {
    setPreset(id);
    const p = presets.find((x) => x.id === id);
    if (p) setForm((f) => ({ ...f, baseUrl: p.baseUrl, model: p.model, displayName: p.name.replace(/\s*\(.*\)$/, '') }));
  };
  const sameEndpoint = connected && form.baseUrl.trim().replace(/\/+$/, '') === (status?.baseUrl ?? '');
  const canSave = !!form.baseUrl.trim() && !!form.model.trim() && (!!form.apiKey.trim() || sameEndpoint);
  const name = status?.displayName || 'Custom model';
  const set = (k: keyof typeof form) => (e: ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const keyLink = PRESET_KEY_LINKS[preset];
  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Custom API key (OpenAI-compatible)</div>
      <div className="cfg-card connector-form">
        <div className="cfg-chip cfg-chip--muted" style={{ marginBottom: 8 }}>Your own key — choose a free tier</div>
        {connected ? (
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">{name} connected</div>
              <div className="cfg-row__sub">{status?.baseUrl} · {status?.model}. The key is encrypted on the server and is never shown again.</div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!!busy} onClick={() => void act('test-custom', async () => { const r = await configApi.llmTest('custom'); setNote(`${name} is working. Model: ${r.model}.`); })}>Test connection</button>
            <ConfirmButton disabled={!!busy} confirmLabel="Disconnect" onConfirm={async () => { await act('disconnect-custom', async () => { await configApi.llmDisconnect('custom'); setForm({ baseUrl: '', apiKey: '', model: '', displayName: '' }); setNote(`${name} disconnected.`); }); }}>Disconnect</ConfirmButton>
          </div>
        ) : null}
        <p className="cfg-field__hint" style={{ marginTop: connected ? 8 : 0 }}>Plug in any OpenAI-compatible API with your own key. Free-tier options: Groq, OpenRouter (models ending in “:free”), Google Gemini’s OpenAI-compatible endpoint, Mistral (free “Experiment” tier), NVIDIA NIM (keys from build.nvidia.com), Z.ai (free GLM-4.7-Flash), and Cohere (trial key, 1,000 calls/month). Keep billing off on that account to stay free. If it hits a limit (429) or errors, the reply falls back to ChatGPT.</p>
        <Field label="Preset" htmlFor="llm-custom-preset">
          <select id="llm-custom-preset" className="text-input" value={preset} onChange={(e) => pick(e.target.value)}>
            <option value="">Choose a free-tier preset (optional)</option>
            {presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Field>
        {keyLink ? <p className="cfg-field__hint"><a href={keyLink} target="_blank" rel="noreferrer noopener">Get an API key for this provider</a></p> : null}
        <div className="cfg-grid">
          <Field label="Base URL" htmlFor="llm-custom-url" hint="Must start with https://"><input id="llm-custom-url" className="text-input" value={form.baseUrl} onChange={set('baseUrl')} placeholder="https://api.groq.com/openai/v1" autoComplete="off" /></Field>
          <Field label="Model name" htmlFor="llm-custom-model"><input id="llm-custom-model" className="text-input" value={form.model} onChange={set('model')} placeholder="llama-3.3-70b-versatile" autoComplete="off" /></Field>
          <Field label="Display name" htmlFor="llm-custom-name"><input id="llm-custom-name" className="text-input" value={form.displayName} onChange={set('displayName')} placeholder="Groq" autoComplete="off" /></Field>
          <Field label={connected ? 'Replace API key (optional)' : 'API key'} htmlFor="llm-custom-key"><input id="llm-custom-key" className="text-input" type="password" value={form.apiKey} onChange={set('apiKey')} placeholder="Paste the key here" autoComplete="off" /></Field>
        </div>
        <div className="cfg-row" style={{ marginTop: 8, gap: 8 }}>
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={!!busy || !canSave} onClick={() => void act('connect-custom', async () => {
            await configApi.llmConnect('custom', form.apiKey.trim(), form.model.trim(), { baseUrl: form.baseUrl.trim(), displayName: form.displayName.trim() });
            setForm((f) => ({ ...f, apiKey: '' })); setNote(`${form.displayName.trim() || 'Custom model'} connected.`);
          })}>{connected ? 'Save changes' : 'Connect'}</button>
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!!busy || !canSave} onClick={() => void act('testkey-custom', async () => {
            const r = await configApi.llmTest('custom', form.apiKey.trim() || undefined, { baseUrl: form.baseUrl.trim(), model: form.model.trim() });
            setNote(`This key works. Model: ${r.model}.`);
          })}>Test</button>
        </div>
      </div>
    </section>
  );
}
