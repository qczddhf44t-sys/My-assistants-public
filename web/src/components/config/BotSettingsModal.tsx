import { assistantRequest } from '../AssistantWorkspace';
import type { AiAccount } from '../../lib/configApi';
import { DownloadButton } from '../DownloadButton';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AvatarColor, AvatarShape, Bot, Memory, Routine, Skill } from '@shared/types';
import { BotAvatar, BotAvatarFor, PICKER_SHAPES } from '../../avatar/BotAvatar';
import { COLOR_ORDER, botVars, palette } from '../../lib/colors';
import { configApi, type BotSettingsBundle, type LlmStatus } from '../../lib/configApi';
import { MODEL_TASKS } from '../../lib/modelRankings';
import { useConfigUI, useVersion, type BotSettingsTab } from '../../configStore';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { Modal } from '../modals/Modal';
import { api, type SavedSecret } from '../../lib/api';
import { KeyGlyph } from '../cards/Cards';
import { Glyph } from './glyphs';
import { ConfirmButton, Field, Segmented, Switch, nextRunLabel, shortDate } from './ui';
import { spokenVoiceFor } from '../../lib/ttsText';
import { VOICE_PROVIDER_OPTIONS, saveBotVoice, useVoiceProviderStatus, voiceChoicesFor, voicePatch } from '../../lib/voiceProviders';
import { PERMISSION_MODE_OPTIONS, PERMISSION_MODE_HINT } from '../../lib/permissionModes';
import { MEMORY_BACKEND_HINT, MEMORY_BACKEND_LABEL, MEMORY_BACKEND_OPTIONS, normalizeMemoryBackend } from '../../lib/memoryBackends';
import { THINKING_EFFORTS } from '@shared/thinking-effort';

const EFFORT_HINT: Record<Bot['effort'], string> = {
  low: 'For quick lookups and simple requests.',
  medium: 'A good balance for most work.',
  high: 'For tricky tasks that benefit from checking assumptions.',
  xhigh: 'For complex tasks that need several checks.',
};

export function BotSettingsModal() {
  const target = useConfigUI((s) => s.botSettings);
  const close = useConfigUI((s) => s.closeBotSettings);
  const setTab = (tab: BotSettingsTab) => target && useConfigUI.setState({ botSettings: { ...target, tab } });
  const bot = useStore((s) => s.bots.find((b) => b.id === target?.botId));
  const routines = useStore((s) => (target ? s.routines[target.botId] : undefined));
  const memVersion = useVersion(`memories:${target?.botId ?? ''}`);
  const [data, setData] = useState<BotSettingsBundle | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const onClose = useCallback(() => close(), [close]);

  const reload = useCallback(() => {
    if (!target) return;
    configApi.settings(target.botId).then((d) => { setData(d); setLoadError(null); }).catch((e) => setLoadError(e.message));
  }, [target?.botId]);

  useEffect(() => { reload(); }, [reload, memVersion]);
  useEffect(() => { if (target) useStore.getState().loadRoutines(target.botId).catch(() => {}); }, [target?.botId]);

  // Bot deleted while open (or bad id): close.
  useEffect(() => { if (target && !bot && useStore.getState().bots.length) close(); }, [bot, target, close]);
  if (!target || !bot) return null;

  const tabs: { id: BotSettingsTab; label: string; count?: number }[] = [
    { id: 'general', label: 'General' },
    { id: 'skills', label: 'Skills', count: data?.skills.length },
    { id: 'memories', label: 'Memory', count: data?.memories.length },
    { id: 'routines', label: 'Routines', count: (routines ?? data?.routines)?.length },
  ];

  return (
    <Modal onClose={onClose} className="bot-settings" label={`${bot.name} settings`}>
      <div className="modal__header">
        <div className="bot-settings__title">
          <BotAvatarFor bot={bot} size={24} />
          <span className="modal__title">{bot.name}</span>
        </div>
        <button type="button" className="modal__close" onClick={onClose} aria-label="Close"><Icon name="close" size={14} opacity={0.68} /></button>
      </div>
      <div className="bot-settings__body" style={botVars(bot.avatarColor)}>
        <nav className="cfg-nav" aria-label="Bot settings sections">
          {tabs.map((t) => (
            <button key={t.id} type="button" className={`cfg-nav__item${target.tab === t.id ? ' is-active' : ''}`} onClick={() => setTab(t.id)} aria-current={target.tab === t.id || undefined}>
              <span>{t.label}</span>
              {t.count ? <span className="cfg-nav__count">{t.count}</span> : null}
            </button>
          ))}
        </nav>
        <div className="cfg-content">
          {loadError && <div className="cfg-error">Couldn’t load settings: {loadError}</div>}
          {target.tab === 'general' && <GeneralTab bot={bot} onClose={onClose} />}
          {target.tab === 'skills' && <SkillsTab bot={bot} skills={data?.skills} onChange={reload} />}
          {target.tab === 'memories' && <MemoriesTab bot={bot} data={data} onChange={reload} />}
          {target.tab === 'routines' && <RoutinesTab bot={bot} routines={routines ?? data?.routines} />}
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------

type Draft = Pick<Bot, 'name' | 'label' | 'description' | 'instructions' | 'avatarShape' | 'avatarColor' | 'effort' | 'mode' | 'llmAccountId' | 'llmProvider' | 'llmModel' | 'llmTask' | 'permissionMode' | 'memoryBackend' | 'actionGate' | 'macControl'>;
const draftOf = (b: Bot): Draft => ({ name: b.name, label: b.label, description: b.description, instructions: b.instructions, avatarShape: b.avatarShape, avatarColor: b.avatarColor, effort: b.effort, mode: b.mode, llmAccountId:b.llmAccountId ?? '', llmProvider: b.llmProvider ?? '', llmModel: b.llmModel ?? '', llmTask: b.llmTask ?? '', permissionMode: b.permissionMode ?? 'ask_risky', actionGate: b.actionGate ?? true, macControl: b.macControl ?? true, memoryBackend: normalizeMemoryBackend(b.memoryBackend) });

function GeneralTab({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const [accounts,setAccounts]=useState<AiAccount[]>([]);
  useEffect(()=>{void assistantRequest('/ai-accounts').then(d=>setAccounts(d.accounts)).catch(()=>{});},[]);
  const [draft, setDraft] = useState<Draft>(() => draftOf(bot));
  const [picker, setPicker] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ text: string; tone: 'ok' | 'error' } | null>(null);
  const [llm, setLlm] = useState<LlmStatus | null>(null);
  useEffect(() => { setDraft(draftOf(bot)); }, [bot.id]);
  useEffect(() => { void configApi.llmStatus().then(setLlm).catch(() => setLlm(null)); }, [bot.id]);

  const base = draftOf(bot);
  const changed = (Object.keys(draft) as (keyof Draft)[]).filter((k) => draft[k] !== base[k]);
  const dirty = changed.length > 0;
  const nameOk = draft.name.trim().length > 0;
  const put = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const flash = (text: string, tone: 'ok' | 'error' = 'ok') => { setNote({ text, tone }); setTimeout(() => setNote(null), 2400); };
  const selectedAccount = accounts.find((account) => account.id === draft.llmAccountId);
  const linkedIdentity = selectedAccount?.identity || (!draft.llmAccountId ? bot.resolvedLlm?.accountIdentity : null);
  const linkedAccountName = selectedAccount?.label || (!draft.llmAccountId ? bot.resolvedLlm?.accountLabel : null);

  const save = async () => {
    if (!dirty || !nameOk) return;
    setSaving(true);
    try {
      const patch: Partial<Draft> = {};
      for (const k of changed) (patch as Record<string, unknown>)[k] = k === 'name' ? draft.name.trim() : draft[k];
      const { bot: next } = await configApi.updateBot(bot.id, patch);
      useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === next.id ? next : b)) }));
      flash('Saved');
    } catch (e) {
      flash((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="cfg-page">
      <section className="cfg-section">
        <div className="cfg-look">
          <BotAvatar shape={draft.avatarShape} color={draft.avatarColor} size={72} animated mood="idle" seed={bot.id} />
          <div className="cfg-look__text">
            <div className="cfg-look__name">{draft.name || 'New Bot'}</div>
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setPicker(!picker)} aria-expanded={picker}>
              {picker ? 'Done' : 'Change look'}
            </button>
          </div>
        </div>
        {picker && <LookPicker shape={draft.avatarShape} color={draft.avatarColor} onShape={(s) => put('avatarShape', s)} onColor={(c) => put('avatarColor', c)} />}
      </section>

      <section className="cfg-section cfg-grid">
        <Field label="Name" htmlFor="cfg-name">
          <input id="cfg-name" className="text-input" value={draft.name} maxLength={60} onChange={(e) => put('name', e.target.value)} aria-invalid={!nameOk} />
        </Field>
        <Field label="Label" htmlFor="cfg-label" hint="Shown next to the name, like “Research” or “Inbox”.">
          <input id="cfg-label" className="text-input" value={draft.label} maxLength={60} placeholder="Add a label" onChange={(e) => put('label', e.target.value)} />
        </Field>
      </section>

      <section className="cfg-section">
        <Field label="About" htmlFor="cfg-about">
          <textarea id="cfg-about" className="text-input cfg-textarea" rows={2} value={draft.description} maxLength={500} placeholder="What is this Bot for?" onChange={(e) => put('description', e.target.value)} />
        </Field>
        <Field label="Instructions" htmlFor="cfg-instructions" hint={`Standing guidance ${draft.name || 'this Bot'} always follows, like tone, priorities or things to avoid. It also learns from chat, skills and memories.`}>
          <textarea id="cfg-instructions" className="text-input cfg-textarea cfg-textarea--tall" rows={7} value={draft.instructions} maxLength={8000} placeholder="e.g. Keep updates to three bullets. Never email anyone outside the team without asking." onChange={(e) => put('instructions', e.target.value)} />
        </Field>
        <Field label="Thinking effort" hint={EFFORT_HINT[draft.effort]}>
          <Segmented label="Thinking effort" value={draft.effort} options={THINKING_EFFORTS} onChange={(v) => put('effort', v)} />
        </Field>
        <Field label="Only act when I say so" hint="Uses the computer, files, browser, email, messages or calendar only when you clearly ask. Background work can only suggest. Overrides “Never ask”. Turning off the main switch in Settings → Permissions turns it off for every Bot.">
          <Switch on={draft.actionGate ?? true} label="Only act when I say so" onChange={(v) => put('actionGate', v)} />
        </Field>
        <Field label="Mac Control access" hint="Allows this Bot to use your paired Mac and background cursor (Cua Driver) when Mac Control is enabled in Settings → Mac Control.">
          <Switch on={draft.macControl ?? true} label="Mac Control access" onChange={(v) => put('macControl', v)} />
        </Field>
        <Field label="Permissions" hint={PERMISSION_MODE_HINT[draft.permissionMode]}>
          <Segmented label="Permissions" value={draft.permissionMode} options={PERMISSION_MODE_OPTIONS} onChange={(v) => put('permissionMode', v)} />
          {draft.permissionMode === 'never_ask' && <div className="cfg-perm-caution" role="note">Caution: emails, calendar events, shell commands and computer actions will run without a card. Only use this for Bots you trust with your accounts.</div>}
        </Field>
        <Field label="Memory storage" hint={MEMORY_BACKEND_HINT[normalizeMemoryBackend(draft.memoryBackend)]}>
          <Segmented label="Memory storage" value={normalizeMemoryBackend(draft.memoryBackend)} options={MEMORY_BACKEND_OPTIONS} onChange={(v) => put('memoryBackend', v)} />
        </Field>
        <Field label="Used as">
          <Segmented label="Bot type" value={draft.mode} options={[{ value: 'personal', label: 'Personal assistant' }, { value: 'teammate', label: 'Teammate' }]} onChange={(v) => put('mode', v)} />
        </Field>
        <Field label="AI model" hint="Same as the model picker in the chat header. “Pick for me” chooses the top ranked model for a task that is connected, allowed, and not at its limit, and switches if that model runs out. Rankings are edited in Settings → AI models.">
          <select className="text-input" aria-label="AI model" value={draft.llmTask ? `auto::${draft.llmTask}` : draft.llmAccountId ? `account:${draft.llmAccountId}::${draft.llmModel}` : draft.llmProvider ? `${draft.llmProvider}::${draft.llmModel}` : ''} onChange={(e) => {
            const raw = e.target.value;
            if (raw.startsWith('auto::')) { put('llmTask', raw.slice(6)); put('llmAccountId',''); put('llmProvider',''); put('llmModel',''); return; }
            put('llmTask','');
            if(raw.startsWith('account:')) { const [id,...model]=raw.slice(8).split('::');const a=accounts.find(a=>a.id===id);if(a){put('llmAccountId',id);put('llmProvider',a.kind);put('llmModel',model.join('::'));}return; }
            put('llmAccountId','');
            if (!raw) { put('llmProvider', ''); put('llmModel', ''); return; }
            const [provider, ...rest] = raw.split('::');
            put('llmProvider', provider);
            put('llmModel', rest.join('::'));
          }}>
            {!draft.llmTask && !draft.llmAccountId && !draft.llmProvider && <option value="" disabled>Choose a model…</option>}
            <optgroup label="Pick for me">
              {MODEL_TASKS.map((t) => <option key={t.id} value={`auto::${t.id}`}>Auto — {t.label}</option>)}
            </optgroup>
            {accounts.map(a=><optgroup key={a.id} label={`${a.label} · ${a.provider}`}>{(a.models.length?a.models:[{id:'',displayName:'Account default'}]).map(m=><option key={m.id} value={`account:${a.id}::${m.id}`}>{m.displayName}</option>)}</optgroup>)}
            <option value="chatgpt::">ChatGPT{llm?.chatgpt?.model ? ` — Settings model · ${llm.chatgpt.model}` : ''}</option>
            {(llm?.chatgpt?.models ?? []).map((m) => (
              <option key={`chatgpt::${m.id}`} value={`chatgpt::${m.id}`}>ChatGPT — {m.displayName || m.id}</option>
            ))}
            {(llm?.claude.connected ? llm.claude.models : []).map((m) => (
              <option key={`claude::${m.id}`} value={`claude::${m.id}`}>Claude (paid) — {m.displayName || m.id}</option>
            ))}
            {(llm?.gemini.connected ? llm.gemini.models : []).map((m) => (
              <option key={`gemini::${m.id}`} value={`gemini::${m.id}`}>Gemini — {m.displayName || m.id}</option>
            ))}
            {llm?.custom?.connected ? (
              <option value={`custom::${llm.custom.model ?? ''}`}>{llm.custom.displayName || 'Custom model'} (your key) — {llm.custom.model}</option>
            ) : null}
          </select>
          {(linkedIdentity || linkedAccountName) && <p className="cfg-field__hint">{linkedIdentity ? `Signed in as ${linkedIdentity}` : `Linked account: ${linkedAccountName}`}</p>}
        </Field>
        <VoiceProviderFields bot={bot} />
      </section>

      <div className={`cfg-savebar${dirty ? ' is-dirty' : ''}`}>
        <span className={`cfg-savebar__note${note?.tone === 'error' ? ' is-error' : ''}`} role="status">{note?.text ?? (dirty ? 'Unsaved changes' : '')}</span>
        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!dirty || saving} onClick={() => setDraft(draftOf(bot))}>Discard</button>
        <button type="button" className="cfg-btn cfg-btn--primary" disabled={!dirty || saving || !nameOk} onClick={save}>{saving ? 'Saving…' : 'Save changes'}</button>
      </div>

      <SecretsSection botId={bot.id} botName={bot.name} flash={flash} />

      <section className="cfg-section">
        <div className="cfg-section__label">Conversation</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">New conversation</div>
              <div className="cfg-row__sub">Clears the chat. Memories, skills and routines stay.</div>
            </div>
            <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Start fresh" onConfirm={async () => { await configApi.fresh(bot.id); flash('Started a new conversation'); }}>
              Start new
            </ConfirmButton>
          </div>
          {!bot.isPrimary && (
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">Make primary</div>
                <div className="cfg-row__sub">Your go-to Bot. It reaches out first and keeps the others on track.</div>
              </div>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => configApi.makePrimary(bot.id).then(() => flash(`${bot.name} is now your primary Bot`)).catch((e) => flash(e.message, 'error'))}>Make primary</button>
            </div>
          )}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Danger zone</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Delete {bot.name}</div>
              <div className="cfg-row__sub">{bot.isPrimary ? 'Make another Bot primary first.' : 'Removes its chat, memories, skills and routines for good.'}</div>
            </div>
            <ConfirmButton
              disabled={bot.isPrimary}
              confirmLabel={`Delete ${bot.name}`}
              onConfirm={async () => {
                try {
                  await configApi.deleteBot(bot.id);
                  onClose();
                  const st = useStore.getState();
                  st.set({ bots: st.bots.filter((b) => b.id !== bot.id) });
                  st.loadBots().catch(() => {});
                } catch (e) { flash((e as Error).message, 'error'); }
              }}
            >
              Delete…
            </ConfirmButton>
          </div>
        </div>
      </section>
    </div>
  );
}

/** Names of secrets saved through the secure card. Values are never sent to the browser. */
function SecretsSection({ botId, botName, flash }: { botId: string; botName: string; flash: (text: string, tone?: 'ok' | 'error') => void }) {
  const [secrets, setSecrets] = useState<SavedSecret[] | null>(null);
  // Refetch when a secure card in this chat gets saved.
  const rowsVersion = useStore((s) => Object.values(s.transcripts[botId]?.bySeq ?? {}).filter((r) => r.body.type === 'card' && r.body.card === 'secret' && r.body.status === 'saved').length);
  useEffect(() => { void api.secrets(botId).then((d) => setSecrets(d.secrets)).catch(() => setSecrets([])); }, [botId, rowsVersion]);
  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Secrets</div>
      <div className="cfg-card">
        {!secrets?.length ? (
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">No saved secrets</div>
              <div className="cfg-row__sub">When {botName} needs an API key, token or password, it asks with a secure card. Values are encrypted on your server and never shown to the AI.</div>
            </div>
          </div>
        ) : secrets.map((s) => (
          <div className="cfg-row" key={s.name}>
            <span className="secret-card__tile" style={{ width: 28, height: 28, borderRadius: 8 }}><KeyGlyph size={14} color="#FFFFFF" /></span>
            <div className="cfg-row__text">
              <div className="cfg-row__title"><code>{s.name}</code></div>
              <div className="cfg-row__sub">{s.label} · saved {shortDate(s.updatedAt)}</div>
            </div>
            <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Delete" onConfirm={async () => {
              try { const d = await api.deleteSecret(botId, s.name); setSecrets(d.secrets); flash(`Deleted ${s.name}`); }
              catch (e) { flash((e as Error).message, 'error'); }
            }}>Delete</ConfirmButton>
          </div>
        ))}
      </div>
    </section>
  );
}

const SHAPE_ROWS = [PICKER_SHAPES.slice(0, 7), PICKER_SHAPES.slice(7)];

function LookPicker({ shape, color, onShape, onColor }: { shape: AvatarShape; color: AvatarColor; onShape: (s: AvatarShape) => void; onColor: (c: AvatarColor) => void }) {
  return (
    <div className="cfg-picker">
      <div className="shape-grid" role="radiogroup" aria-label="Character shape">
        {SHAPE_ROWS.map((row, i) => (
          <div key={i} className="shape-grid__row">
            {row.map((s) => (
              <button key={s} type="button" role="radio" aria-checked={shape === s} aria-label={s} className="shape-cell" onClick={() => onShape(s)}>
                <BotAvatar shape={s} color={color} size={34} ring={shape === s} />
              </button>
            ))}
          </div>
        ))}
      </div>
      <div className="swatches" role="radiogroup" aria-label="Character color">
        <div className="swatches__row">
          {COLOR_ORDER.map((c) => (
            <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} className="swatch-cell" onClick={() => onColor(c)}>
              <span className={`swatch${color === c ? ' is-selected' : ''}${c === 'white' ? ' is-white' : ''}`} style={{ background: palette(c).fill }} />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function SkillsTab({ bot, skills, onChange }: { bot: Bot; skills: Skill[] | undefined; onChange: () => void }) {
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  return (
    <div className="cfg-page">
      <div className="cfg-page__head">
        <div>
          <div className="cfg-page__title">Skills</div>
          <div className="cfg-page__sub">Step-by-step how-tos {bot.name} follows for specific jobs. Ask for one by name in chat.</div>
        </div>
        {editing !== 'new' && <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => setEditing('new')}><Icon name="plus" size={12} /> New skill</button>}
      </div>
      {editing === 'new' && <SkillEditor botId={bot.id} onDone={() => { setEditing(null); onChange(); }} />}
      {!skills ? <div className="cfg-empty">Loading…</div> : skills.length === 0 && editing !== 'new' ? (
        <div className="cfg-empty">
          No skills yet. Write down how you like something done, like “Prep for a sales call”, and {bot.name} will follow it every time.
        </div>
      ) : (
        <div className="cfg-list">
          {skills.map((s) => editing === s.id ? (
            <SkillEditor key={s.id} botId={bot.id} skill={s} onDone={() => { setEditing(null); onChange(); }} />
          ) : (
            <div key={s.id} className="cfg-item">
              <span className="cfg-item__icon"><Glyph name="spark" size={14} /></span>
              <div className="cfg-item__text">
                <div className="cfg-item__title">{s.name}</div>
                <div className="cfg-item__sub">{s.description || s.body.split('\n')[0]}</div>
              </div>
              <div className="cfg-item__actions">
                <button type="button" className="cfg-icon-btn" onClick={() => setEditing(s.id)} aria-label={`Edit ${s.name}`} title="Edit"><Icon name="edit" size={14} /></button>
                <ConfirmButton className="cfg-icon-btn" title="Delete" onConfirm={async () => { await configApi.deleteSkill(s.id); onChange(); }}><Glyph name="trash" size={14} /></ConfirmButton>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SkillEditor({ botId, skill, onDone }: { botId: string; skill?: Skill; onDone: () => void }) {
  const [name, setName] = useState(skill?.name ?? '');
  const [description, setDescription] = useState(skill?.description ?? '');
  const [body, setBody] = useState(skill?.body ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const can = name.trim() && body.trim() && !busy;
  const save = async () => {
    if (!can) return;
    setBusy(true); setError(null);
    try {
      if (skill) await configApi.updateSkill(skill.id, { name, description, body });
      else await configApi.createSkill(botId, { name, description, body });
      onDone();
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <form className="cfg-editor" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <input className="text-input" placeholder="Skill name, e.g. Weekly report" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus aria-label="Skill name" />
      <input className="text-input" placeholder="When to use it (optional)" value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} aria-label="Skill description" />
      <textarea className="text-input cfg-textarea cfg-textarea--tall" rows={8} placeholder={'Write the steps to follow:\n1. …\n2. …'} value={body} onChange={(e) => setBody(e.target.value)} aria-label="Skill steps" />
      {error && <div className="cfg-error">{error}</div>}
      <div className="cfg-editor__actions">
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={onDone}>Cancel</button>
        <button type="submit" className="cfg-btn cfg-btn--primary" disabled={!can}>{busy ? 'Saving…' : skill ? 'Save skill' : 'Add skill'}</button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------

function MemoriesTab({ bot, data, onChange }: { bot: Bot; data: BotSettingsBundle | null; onChange: () => void }) {
  const [q, setQ] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [memError, setMemError] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const memories = useMemo(() => (data?.memories ?? []).filter((m) => !hidden.has(m.id) && (!q || m.text.toLowerCase().includes(q.toLowerCase()))), [data, hidden, q]);
  const remove = async (m: Memory) => {
    setHidden((h) => new Set(h).add(m.id));
    try { await configApi.deleteMemory(m.id); onChange(); } catch { setHidden((h) => { const n = new Set(h); n.delete(m.id); return n; }); }
  };
  const agentBackend = normalizeMemoryBackend(data?.memoryBackends?.memoryBackend ?? bot.memoryBackend);
  const convoBackend = normalizeMemoryBackend(data?.memoryBackends?.conversationMemoryBackend ?? bot.conversationMemoryBackend ?? agentBackend);
  const convoInherited = data?.memoryBackends?.conversationMemoryInherited ?? bot.conversationMemoryInherited ?? (convoBackend === agentBackend);
  const switchBackend = async (scope: 'agent' | 'convo' | 'both', backend: 'obsidian' | 'honcho' | 'inherit') => {
    setBusy(true);
    setMemError(null);
    try {
      const res = await configApi.setMemoryBackend(bot.id, backend, scope, bot.generation);
      if (res.bot) {
        useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === res.bot.id ? res.bot : b)) }));
      }
      onChange();
    } catch (err: any) {
      setMemError(err?.message ?? 'Could not switch memory storage');
    } finally {
      setBusy(false);
    }
  };
  const fill = data ? Math.min(100, Math.round((data.memory.historyChars / data.memory.compactAtChars) * 100)) : 0;
  return (
    <div className="cfg-page">
      <div className="cfg-page__head">
        <div>
          <div className="cfg-page__title">What I know about you</div>
          <div className="cfg-page__sub">Choose where {bot.name} and each conversation keep long-term memory: in the local Obsidian vault on your server, or in Honcho. Never add a password or access key.</div>
        </div>
        <DownloadButton href={`/api/privacy/bots/${encodeURIComponent(bot.id)}/vault.zip`} filename="memory-vault.zip">Download vault (.zip)</DownloadButton>
      </div>
      <div className="cfg-card">
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Memory for this Bot</div>
            <div className="cfg-row__sub">{bot.memoryEnabled === false ? 'Off. Nothing new is saved, and existing notes are not used in the prompt.' : `On. Active memory uses ${MEMORY_BACKEND_LABEL[convoBackend]}.`}</div>
          </div>
          <Switch on={bot.memoryEnabled !== false} disabled={busy} label="Memory for this Bot" onChange={async (on) => { setBusy(true); try { await configApi.setBotMemory(bot.id, on); onChange(); } finally { setBusy(false); } }} />
        </div>
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Agent memory ({bot.name})</div>
            <div className="cfg-row__sub">{MEMORY_BACKEND_HINT[agentBackend]}</div>
          </div>
          <Segmented
            label={`Agent memory storage for ${bot.name}`}
            value={agentBackend}
            options={MEMORY_BACKEND_OPTIONS}
            onChange={(v) => { if (v !== agentBackend && !busy) void switchBackend('agent', v); }}
          />
        </div>
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">This conversation (Convo #{bot.generation})</div>
            <div className="cfg-row__sub">
              {convoInherited
                ? `Following Agent default (${MEMORY_BACKEND_LABEL[agentBackend]}).`
                : `Pinned to ${MEMORY_BACKEND_LABEL[convoBackend]} for this conversation.`}
              {!convoInherited && (
                <>
                  {' '}
                  <button type="button" className="link-btn link-btn--small" disabled={busy} onClick={() => void switchBackend('convo', 'inherit')}>
                    Follow agent
                  </button>
                </>
              )}
            </div>
          </div>
          <Segmented
            label={`Conversation memory storage for convo #${bot.generation}`}
            value={convoBackend}
            options={MEMORY_BACKEND_OPTIONS}
            onChange={(v) => { if ((v !== convoBackend || convoInherited) && !busy) void switchBackend('convo', v); }}
          />
        </div>
        {data?.honcho && (
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Honcho status</div>
              <div className="cfg-row__sub">
                {data.honcho.reachable
                  ? `Connected and healthy (${data.honcho.url})`
                  : data.honcho.configured
                    ? `Configured (${data.honcho.url}) · currently unreachable`
                    : 'Not configured in server environment; local fallback stays active.'}
              </div>
            </div>
            <span className={`cfg-chip${data.honcho.reachable ? '' : ' cfg-chip--muted'}`}>
              {data.honcho.reachable ? 'Honcho online' : 'Local active'}
            </span>
          </div>
        )}
      </div>
      {memError && <div className="cfg-error">{memError}</div>}
      <form className="cfg-inline-form" onSubmit={async(e)=>{e.preventDefault();if(!draft.trim())return;setBusy(true);try{await configApi.addMemory(bot.id,draft);setDraft('');onChange();}finally{setBusy(false);}}}>
        <input className="text-input" value={draft} onChange={e=>setDraft(e.target.value)} placeholder="Add a fact or preference…" aria-label="New memory" />
        <button className="cfg-btn cfg-btn--primary" disabled={busy||!draft.trim()}>{busy?'Adding…':'Add'}</button>
      </form>
      {(data?.memories.length ?? 0) > 6 && (
        <input className="text-input" placeholder="Search memories" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search memories" />
      )}
      {!data ? <div className="cfg-empty">Loading…</div> : memories.length === 0 ? (
        <div className="cfg-empty">{q ? 'No memories match.' : `Nothing yet. Tell ${bot.name} about yourself, or just chat. It’ll pick things up.`}</div>
      ) : (
        <div className="cfg-list">
          {memories.map((m) => <MemoryItem key={m.id} memory={m} onRemove={()=>remove(m)} onSave={async text=>{await configApi.updateMemory(m.id,text);onChange();}} />)}
        </div>
      )}
      {data && (
        <div className="cfg-meter" title="Older messages are summarized automatically when this fills up.">
          <div className="cfg-meter__label"><span>Conversation memory</span><span>{fill}% full</span></div>
          <div className="cfg-meter__track"><span style={{ width: `${Math.max(2, fill)}%` }} /></div>
          <div className="cfg-field__hint">
            When it fills up, older messages get summarized so {bot.name} can keep going.
            {data.memory.lastCompaction ? ` Last summarized ${shortDate(data.memory.lastCompaction.created_at)}.` : ''}
          </div>
        </div>
      )}
    </div>
  );
}

function MemoryItem({memory,onRemove,onSave}:{memory:Memory;onRemove:()=>void;onSave:(text:string)=>Promise<void>}) {
  const [editing,setEditing]=useState(false);const [draft,setDraft]=useState(memory.text);const [busy,setBusy]=useState(false);
  const backend = memory.backend === 'honcho' ? 'honcho' : 'obsidian';
  return <div className="cfg-item"><div className="cfg-item__text">{editing?<textarea className="cfg-textarea" value={draft} onChange={e=>setDraft(e.target.value)} aria-label="Edit memory"/>:<div className="cfg-item__body">{memory.text}</div>}<div className="cfg-item__meta"><span className={`cfg-chip${memory.source==='learned'?'':' cfg-chip--muted'}`}>{memory.source==='learned'?'Learned':'Saved'}</span><span className="cfg-chip cfg-chip--muted">{MEMORY_BACKEND_LABEL[backend]}</span><span>{shortDate(memory.createdAt)}</span></div></div><div className="cfg-item__actions">{editing?<><button type="button" className="cfg-btn cfg-btn--primary" disabled={busy||!draft.trim()} onClick={async()=>{setBusy(true);try{await onSave(draft);setEditing(false);}finally{setBusy(false);}}}>Save</button><button type="button" className="cfg-btn cfg-btn--secondary" onClick={()=>{setDraft(memory.text);setEditing(false);}}>Cancel</button></>:<button type="button" className="cfg-btn cfg-btn--secondary" onClick={()=>setEditing(true)}>Edit</button>}<button type="button" className="cfg-icon-btn" onClick={onRemove} aria-label="Forget this fact" title="Forget"><Glyph name="trash" size={14}/></button></div></div>;
}

// ---------------------------------------------------------------------------

function RoutinesTab({ bot, routines }: { bot: Bot; routines: Routine[] | undefined }) {
  const [flash, setFlash] = useState<string | null>(null);
  const say = (t: string) => { setFlash(t); setTimeout(() => setFlash(null), 2200); };
  return (
    <div className="cfg-page">
      <div className="cfg-page__head">
        <div>
          <div className="cfg-page__title">Routines</div>
          <div className="cfg-page__sub">Recurring jobs {bot.name} runs on a schedule. To add or change one, ask in chat.</div>
        </div>
        {flash && <span className="cfg-savebar__note" role="status">{flash}</span>}
      </div>
      {!routines ? <div className="cfg-empty">Loading…</div> : routines.length === 0 ? (
        <div className="cfg-empty">No routines yet. Try asking {bot.name}: “every Friday at 4pm, recap my week”.</div>
      ) : (
        <div className="cfg-list">
          {routines.map((r) => <RoutineItem key={r.id} r={r} onFlash={say} />)}
        </div>
      )}
    </div>
  );
}

function RoutineItem({ r, onFlash }: { r: Routine; onFlash: (t: string) => void }) {
  const [enabled, setEnabled] = useState(r.enabled);
  useEffect(() => setEnabled(r.enabled), [r.enabled]);
  const toggle = async (v: boolean) => {
    setEnabled(v);
    try { await configApi.setRoutine(r.id, v); onFlash(v ? 'Resumed' : 'Paused'); } catch { setEnabled(!v); }
  };
  return (
    <div className="cfg-item cfg-item--routine">
      <span className="cfg-item__icon"><Icon name="clock" size={14} /></span>
      <div className="cfg-item__text">
        <div className="cfg-item__title">{r.name}</div>
        <div className="cfg-item__sub">{enabled ? [r.description || r.schedule, nextRunLabel(r.nextRunAt, r.timezone)].filter(Boolean).join(' · ') : 'Paused'}</div>
        <div className="cfg-item__prompt">{r.prompt}</div>
      </div>
      <div className="cfg-item__actions">
        <button type="button" className="cfg-icon-btn" title="Run now" aria-label={`Run ${r.name} now`} onClick={() => configApi.runRoutine(r.id).then(() => onFlash('Running now')).catch((e) => onFlash(e.message))}>
          <Glyph name="play" size={13} />
        </button>
        <ConfirmButton className="cfg-icon-btn" title="Delete" onConfirm={() => configApi.deleteRoutine(r.id).then(() => onFlash('Deleted'))}><Glyph name="trash" size={14} /></ConfirmButton>
        <Switch on={enabled} onChange={toggle} label={`${r.name} ${enabled ? 'on' : 'paused'}`} />
      </div>
    </div>
  );
}

/** Voice provider switch + that provider's own voice list. Saves immediately and plays a sample. */
export function VoiceProviderFields({ bot }: { bot: Bot }) {
  const live = useStore((s) => s.bots.find((b) => b.id === bot.id)) ?? bot;
  const status = useVoiceProviderStatus();
  const [err, setErr] = useState<string | null>(null);
  const sv = spokenVoiceFor(live);
  const choices = voiceChoicesFor(sv.provider, status.xaiVoices);
  const list = choices.some((c) => c.id === sv.voice) ? choices : [{ id: sv.voice, label: sv.voice }, ...choices];
  const run = (p: Promise<void>) => { setErr(null); p.catch((e) => setErr((e as Error).message || 'Couldn’t save the voice.')); };
  const hint = sv.provider === 'xai'
    ? (status.xai === false ? 'xAI voice isn’t switched on for this server (it’s a paid service), so replies use Kokoro until it is.' : 'xAI text-to-speech. Paid: it may use xAI credits.')
    : 'Self-hosted Kokoro voice, free. French replies automatically use Siwis.';
  return (
    <>
      <Field label="Voice provider" hint="Who speaks this Bot’s replies in Talk and when you tap read-aloud. Changes apply right away.">
        <Segmented label="Voice provider" value={sv.provider} options={VOICE_PROVIDER_OPTIONS} onChange={(provider) => run(saveBotVoice(live, provider === 'xai' ? { voiceProvider: 'xai' } : { voiceProvider: 'kokoro' }))} />
      </Field>
      <Field label="Spoken voice" htmlFor="cfg-tts-voice" hint={err ?? hint}>
        <select id="cfg-tts-voice" className="text-input" value={sv.voice} onChange={(e) => run(saveBotVoice(live, voicePatch(sv.provider, e.target.value)))} aria-label="Spoken voice">
          {list.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
        </select>
      </Field>
    </>
  );
}
