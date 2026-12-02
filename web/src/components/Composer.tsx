import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import type { Bot, PermissionMode } from '@shared/types';
import { api } from '../lib/api';
import { configApi } from '../lib/configApi';
import { PERMISSION_MODE_HINT, PERMISSION_MODE_OPTIONS } from '../lib/permissionModes';
import { displayName, useStore } from '../store';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { endCall, isCallActive, useVoice } from '../voice/call';
import { mergeDictation, speechRecognitionConstructor, type BrowserSpeechRecognition } from '../lib/speech';
import { endLiveTalk, startLiveTalk, useLiveTalk } from '../lib/liveTalk';
import { suggestedPromptsForBot, transcriptHasMessages, useSuggestedPromptsEnabled } from '../lib/quickActions';
import { PERMISSION_MODE_LABEL } from '../lib/permissionModes';
import { ComposerMemorySwitches } from './ChatMemorySwitch';
import { useKeyboardInset } from '../lib/useKeyboardInset';

const MAX_H = 200;
const PERMISSION_SHORT: Record<PermissionMode, string> = { always_ask: 'Always ask', ask_risky: 'Ask if risky', never_ask: 'Full access' };
const drafts = new Map<string, string>();
interface UploadedFile { name:string;url:string;mime:string;kind:'image'|'pdf'|'text'|'video' }

export function Composer({ bot, running, dropHandlerRef }: { bot: Bot; running: boolean; dropHandlerRef?: MutableRefObject<((files: FileList | File[]) => void) | null> }) {
  useKeyboardInset();
  const [text, setText] = useState(() => drafts.get(bot.id) ?? '');
  const [sending, setSending] = useState(false);
  const [savingPermissions, setSavingPermissions] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [listening, setListening] = useState(false);
  const [attachments,setAttachments]=useState<UploadedFile[]>([]);
  const [uploading,setUploading]=useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef=useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const setModal = useStore((s) => s.setModal);
  const permissionMode = bot.permissionMode ?? 'ask_risky';
  const [macAccess, setMacAccess] = useState(false);
  const [macConnected, setMacConnected] = useState(false);
  const [macPaired, setMacPaired] = useState(false);
  const [macDeviceName, setMacDeviceName] = useState<string | null>(null);
  const [macGrants, setMacGrants] = useState<Record<string, boolean>>({});
  const [macRoots, setMacRoots] = useState<string[]>([]);
  const [macNewRoot, setMacNewRoot] = useState('');
  const [macTcc, setMacTcc] = useState<{ accessibility?: boolean; screenRecording?: boolean; guidance?: { accessibility?: string; screenRecording?: string } } | null>(null);
  const [macPairingCode, setMacPairingCode] = useState<string | null>(null);
  const [macBusy, setMacBusy] = useState(false);
  const [macNotice, setMacNotice] = useState('');
  const macPermissions = [
    ['files.read', 'Read approved files'], ['files.write', 'Edit approved files'],
    ['shell', 'Run terminal commands'], ['apps', 'Open apps'],
    ['browser', 'Open websites'], ['computer', 'View Mac screen'], ['computer.input', 'Use Mac keyboard and mouse'],
  ] as const;
  const applyMacStatus = (status: any) => {
    setMacConnected(!!status.connected);
    setMacPaired(!!status.paired);
    setMacDeviceName(status.deviceName ?? null);
    setMacAccess(!!status.enabled);
    setMacGrants(status.permissions ?? {});
    setMacRoots(Array.isArray(status.roots) ? status.roots : []);
    setMacTcc(status.tcc ?? null);
  };
  const macRequest = async (path: string, body: unknown = {}) => {
    const response = await fetch(`/api/mac-companion/${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? 'Mac companion unavailable');
    return result;
  };
  const loadMacStatus = async () => {
    setMacBusy(true);
    try {
      const status = await macRequest('status');
      applyMacStatus(status);
      setMacNotice('');
    } catch (e) {
      setMacNotice((e as Error).message);
    } finally {
      setMacBusy(false);
    }
  };
  const updateMacControl = async (enabled: boolean, permissions = macGrants, roots = macRoots) => {
    setMacBusy(true);
    try {
      let effectivePermissions = permissions;
      if (enabled && !permissions['computer'] && !permissions['computer.input'] && !permissions['apps']) {
        effectivePermissions = {
          ...permissions,
          computer: true,
          screenshot: true,
          'computer.input': true,
          input: true,
          mouse: true,
          keyboard: true,
          apps: true,
        };
      }
      const status = await macRequest('permissions', { enabled, permissions: effectivePermissions, roots });
      applyMacStatus(status);
      setMacNotice(enabled ? 'Mac access is on.' : 'Mac access disabled.');
      window.dispatchEvent(new Event('assistant-mac-companion-updated'));
    } catch (e) {
      setMacNotice((e as Error).message);
    } finally {
      setMacBusy(false);
    }
  };
  const triggerEmergencyStop = async () => {
    setMacBusy(true);
    try {
      (window as any).assistantMacCompanion?.emergencyStop?.();
      const status = await macRequest('emergency-stop', { reason: 'Emergency stop clicked in web UI' });
      applyMacStatus(status);
      setMacNotice('Emergency stop activated. All Mac access disabled.');
    } catch (e) {
      setMacNotice((e as Error).message);
    } finally {
      setMacBusy(false);
    }
  };
  const startMacPairingFlow = async () => {
    setMacBusy(true);
    try {
      const res = await macRequest('pair/start', { deviceName: 'My Mac' });
      setMacPairingCode(res.pairingCode);
      if ((window as any).assistantMacCompanion?.pair) {
        (window as any).assistantMacCompanion.pair(res.pairingCode, window.location.origin);
        setMacNotice('Pairing with this Mac…');
      } else {
        setMacNotice('Enter this code in the Mac app (Server → Pair This Mac…).');
      }
    } catch (e) {
      setMacNotice((e as Error).message);
    } finally {
      setMacBusy(false);
    }
  };
  const revokeMacPairingFlow = async () => {
    setMacBusy(true);
    try {
      const status = await macRequest('revoke', {});
      applyMacStatus(status);
      setMacPairingCode(null);
      setMacNotice('Mac pairing revoked.');
    } catch (e) {
      setMacNotice((e as Error).message);
    } finally {
      setMacBusy(false);
    }
  };
  const addApprovedRoot = async () => {
    const trimmed = macNewRoot.trim();
    if (!trimmed) return;
    const nextRoots = [...new Set([...macRoots, trimmed])];
    setMacNewRoot('');
    await updateMacControl(macAccess, macGrants, nextRoots);
  };
  const removeApprovedRoot = async (target: string) => {
    const nextRoots = macRoots.filter((r) => r !== target);
    await updateMacControl(macAccess, macGrants, nextRoots);
  };
  useEffect(() => {
    if (bot.kind !== 'room') void loadMacStatus();
    const onCompanionUpdated = () => { void loadMacStatus(); };
    window.addEventListener('assistant-mac-companion-updated', onCompanionUpdated);
    return () => window.removeEventListener('assistant-mac-companion-updated', onCompanionUpdated);
  }, [bot.kind]);

  const changePermissionMode = async (mode: PermissionMode) => {
    setSavingPermissions(true);
    setError(null);
    try {
      const { bot: updated } = await configApi.updateBot(bot.id, { permissionMode: mode });
      useStore.setState((s) => ({
        bots: s.bots.map((b) => b.id === updated.id ? { ...b, permissionMode: updated.permissionMode } : b),
      }));
    } catch (e) {
      setError((e as Error).message || 'Could not change permissions');
    } finally {
      setSavingPermissions(false);
    }
  };

  // Per-bot drafts.
  useEffect(() => { setText(drafts.get(bot.id) ?? ''); setAttachments([]);setError(null); ref.current?.focus(); }, [bot.id]);
  useEffect(() => { drafts.set(bot.id, text); }, [bot.id, text]);
  useEffect(() => {
    setListening(false);
    return () => {
      const recognition = recognitionRef.current;
      recognitionRef.current = null;
      recognition?.abort();
    };
  }, [bot.id]);

  // Escape closes the phone settings sheet.
  useEffect(() => {
    if (!sheet) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setSheet(false); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [sheet]);
  useEffect(() => { setSheet(false); }, [bot.id]);

  // Auto-grow.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(el.scrollHeight, MAX_H)}px`;
    el.style.overflowY = el.scrollHeight > MAX_H ? 'auto' : 'hidden';
  }, [text]);

  // ⌘I focuses the prompt.
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') { e.preventDefault(); ref.current?.focus(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const send = async () => {
    const t = text.trim();
    if ((!t&&!attachments.length) || sending||uploading||savingPermissions || recognitionRef.current) return;
    setSending(true); setError(null);
    try {
      await api.send(bot.id, t,attachments.map(file=>({name:file.name})));
      setText('');
      setAttachments([]);
      drafts.delete(bot.id);
    } catch (e) {
      setError((e as Error).message || 'Message failed to send');
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };

  const stop = () => api.interrupt(bot.id).catch((e) => setError(e.message));
  const fresh = () => api.fresh(bot.id).catch((e) => setError(e.message));
  const uploadFiles=async(files:FileList|File[]|null)=>{
    const list = files ? [...files] : [];
    if(!list.length)return;setUploading(true);setError(null);
    try{const available=Math.max(0,4-attachments.length);const picked=list.slice(0,available);if(!picked.length)throw new Error('Four attachments maximum.');
      const uploaded=await Promise.all(picked.map(async file=>{const form=new FormData();form.append('file',file);const response=await fetch(`/api/bots/${bot.id}/uploads`,{method:'POST',credentials:'include',body:form});const data=await response.json();if(!response.ok)throw new Error(data.error||'Upload failed.');return data as UploadedFile;}));setAttachments(current=>[...current,...uploaded]);ref.current?.focus();
    }catch(e){setError((e as Error).message);}finally{setUploading(false);if(fileRef.current)fileRef.current.value='';}
  };
  const uploadFilesRef = useRef(uploadFiles);
  uploadFilesRef.current = uploadFiles;
  useEffect(() => {
    if (!dropHandlerRef) return;
    dropHandlerRef.current = (files) => { void uploadFilesRef.current(files); };
    return () => { dropHandlerRef.current = null; };
  }, [dropHandlerRef]);
  const dictate = () => {
    if (recognitionRef.current) {
      recognitionRef.current.stop();
      return;
    }
    const Constructor = speechRecognitionConstructor();
    if (!Constructor) return;
    const recognition = new Constructor();
    const prefix = text;
    const finish = () => {
      if (recognitionRef.current !== recognition) return;
      recognitionRef.current = null;
      setListening(false);
      ref.current?.focus();
    };
    recognition.lang = navigator.language || 'en-US';
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      if (recognitionRef.current !== recognition) return;
      const spoken = Array.from(event.results, (result) => result[0].transcript).join(' ');
      setText(mergeDictation(prefix, spoken));
    };
    recognition.onerror = (event) => {
      if (recognitionRef.current !== recognition) return;
      setError(event.error === 'not-allowed' ? 'Allow microphone access in your device or browser settings.' : 'Dictation was interrupted.');
      finish();
    };
    recognition.onend = finish;
    recognitionRef.current = recognition;
    setListening(true);
    setError(null);
    try { recognition.start(); }
    catch {
      setError('Could not start dictation.');
      finish();
    }
  };

  const inCall = useVoice((s) => isCallActive(s) && s.botId === bot.id);
  const serverCallActive = useVoice(isCallActive);
  const liveActive = useLiveTalk((s) => s.active && s.botId === bot.id);
  const liveCallActive = useLiveTalk((s) => s.active);
  const [showSuggested, setShowSuggested] = useSuggestedPromptsEnabled();
  const chatIsEmpty = useStore((s) => {
    const t = s.transcripts[bot.id];
    return !!t?.loaded && !transcriptHasMessages(Object.values(t.bySeq));
  });
  const canDictate = !!speechRecognitionConstructor();
  const toggleTalk = () => {
    if (liveActive) { endLiveTalk(); return; }
    startLiveTalk(bot.id);
  };


  const hasText = text.trim().length > 0;
  const hasContent=hasText||attachments.length>0;
  const multiline = text.includes('\n') || (ref.current?.scrollHeight ?? 0) > 30;
  const suggestedPrompts = suggestedPromptsForBot({
    name: bot.name,
    label: bot.label,
    description: bot.description,
    instructions: bot.instructions,
    macAccess,
  });
  const showPromptChips = showSuggested && !running && !hasContent && chatIsEmpty && suggestedPrompts.length > 0;

  const template = (value: string) => {
    setText(value);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      const end = value.length;
      try { el.setSelectionRange(end, end); } catch { /* ignore */ }
    });
  };


  const pasteAndInterpret = async () => {
    let pasted = '';
    try {
      pasted = (await navigator.clipboard.readText()).trim();
    } catch {
      // Clipboard read may be blocked on some browsers; fall back to template prompt
    }
    const promptText = pasted
      ? `Interpret this social media post / link and summarize what happens:\n${pasted}`
      : 'Interpret this Instagram Reel or social media link: ';
    template(promptText);
  };

  return (
    <div className="composer-area">
      {error && <div className="composer__error">{error} <button type="button" className="link-btn" onClick={() => setError(null)}>Dismiss</button></div>}
      {(attachments.length || uploading) ? <div className="composer__attachments">{attachments.map(file=><span className="attachment-chip" key={file.name}>{file.kind==='image'?'🖼️':file.kind==='video'?'🎬':file.kind==='pdf'?'PDF':'TXT'} {file.name}<button type="button" onClick={()=>setAttachments(current=>current.filter(item=>item.name!==file.name))} aria-label={`Remove ${file.name}`}>×</button></span>)}{uploading ? <span className="attachment-chip attachment-chip--uploading" role="status">Uploading…</span> : null}</div> : null}
      <input ref={fileRef} className="visually-hidden" type="file" accept="image/*,video/*,.mp4,.mov,.webm,application/pdf,text/*,.md,.csv,.json" multiple onChange={event=>void uploadFiles(event.target.files)} />
      {showPromptChips ? (
        <div className="composer__templates" role="group" aria-label="Suggested prompts">
          {suggestedPrompts.map((item) => (
            <button key={item.id} type="button" onClick={() => template(item.prompt)}>{item.label}</button>
          ))}
          <button
            type="button"
            className="composer__templates-hide"
            aria-label="Hide suggested prompts"
            title="Hide suggested prompts"
            onClick={() => setShowSuggested(false)}
          >×</button>
        </div>
      ) : null}
      <div className={`composer${multiline ? ' is-multiline' : ''}`}>
        <div className="composer__left">
          <span className="composer__plus-anchor">
            <button type="button" className="composer__btn" onClick={() => setMenu(!menu)} aria-label="More actions" aria-expanded={menu}>
              <Icon name="composer_plus" opacity={0.56} />
            </button>
            {menu && (
              <Menu
                placement="above"
                onClose={() => setMenu(false)}
                items={[
                  { label: 'New conversation', onSelect: fresh },
                  { label: 'Add photo, video or file', onSelect: () => fileRef.current?.click() },
                  { label: 'Paste & interpret Reel / link', onSelect: () => void pasteAndInterpret() },
                  { label: 'Connect apps', onSelect: () => setModal('apps') },
                ]}
              />
            )}
          </span>
          <button
            type="button"
            className={`composer__settings-btn is-${bot.kind === 'room' ? 'room' : permissionMode}`}
            onClick={() => { const next = !sheet; setSheet(next); if (next && bot.kind !== 'room') void loadMacStatus(); }}
            aria-haspopup="dialog"
            aria-expanded={sheet}
            aria-label={`Chat settings: ${bot.kind === 'room' ? 'memory' : PERMISSION_MODE_LABEL[permissionMode]}`}
            title="Permissions, Mac access and memory"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5 2.75 3.4v4.1c0 3.2 2.2 5.9 5.25 7 3.05-1.1 5.25-3.8 5.25-7V3.4L8 1.5Z" fill="currentColor" fillOpacity=".18" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /></svg>
            <span className="composer__settings-label">{bot.kind === 'room' ? 'Memory' : PERMISSION_SHORT[permissionMode]}</span>
            {bot.kind !== 'room' && <span className={`composer__mac-dot${macConnected && macAccess ? ' is-online' : macConnected ? ' is-standby' : ''}`} aria-hidden="true" />}
          </button>
          <textarea
            ref={ref}
            className="composer__input"
            rows={1}
            value={text}
            readOnly={listening}
            placeholder={running ? "Add instructions to the current job…" : `Message ${displayName(bot)}`}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
            }}
            onPaste={(e) => {
              const files = [...(e.clipboardData?.files ?? [])];
              if (files.length) {
                e.preventDefault();
                void uploadFiles(files);
              }
            }}
            aria-label={`Message ${bot.name}`}
          />
        </div>
        <div className="composer__right">
          {canDictate ? (
            <button type="button" className={`composer__btn composer__dictate${listening ? ' is-listening' : ''}`}
              onClick={dictate} aria-label={listening ? 'Stop dictation' : 'Dictate a message'}
              title={listening ? 'Stop dictation' : 'Dictate a message'} disabled={liveCallActive || serverCallActive || sending}>
              <Icon name={listening ? 'stop' : 'mic'} size={18} />
            </button>
          ) : null}
          <button type="button" className={`composer__talk${liveActive ? ' is-active' : ''}`}
            onClick={toggleTalk} aria-label={liveActive ? 'End call' : 'Start a voice call'}
            title={liveActive ? 'End call' : 'Start a voice call'} disabled={serverCallActive || listening}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M3 11v2m4-5v8m5-12v16m5-12v8m4-5v2" />
            </svg>
            <span>{liveActive ? 'End call' : 'Call'}</span>
          </button>
          {inCall && !hasContent ? (
            <button type="button" className="composer__cta is-in-call" onClick={endCall} aria-label="End voice call" title="End voice call">
              <Icon name="voice_a" size={16} />
            </button>
          ) : running && !hasContent ? (
            <button type="button" className="composer__cta" onClick={stop} aria-label="Stop" title="Stop">
              <Icon name="stop" size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="composer__cta"
              onClick={send}
              disabled={!hasContent || sending || uploading || savingPermissions || listening}
              aria-label="Send"
              title="Send (Enter)"
            >
              <Icon name="arrow_up" size={16} />
            </button>
          )}
        </div>
      </div>
      {sheet && <button type="button" className="composer__sheet-scrim" aria-label="Close chat settings" onClick={() => setSheet(false)} />}
      {bot.kind !== 'room' && (
        <div className={`composer__permissions${sheet ? ' is-sheet-open' : ''}`} role={sheet ? 'dialog' : undefined} aria-label={sheet ? 'Chat settings' : undefined}>
          <div className="composer__sheet-head">
            <strong>Chat settings</strong>
            <button type="button" onClick={() => setSheet(false)}>Done</button>
          </div>
          {macAccess && (
            <button
              type="button"
              className="composer__sheet-emergency-stop"
              disabled={macBusy}
              onClick={() => void triggerEmergencyStop()}
            >
              ■ Emergency stop Mac access ({macConnected ? 'Online' : 'Offline'})
            </button>
          )}
          <span className="composer__sheet-label">Permissions</span>
          <select
            aria-label="Change permissions"
            title={PERMISSION_MODE_HINT[permissionMode]}
            className={permissionMode === 'never_ask' ? 'is-full-access' : undefined}
            value={permissionMode}
            disabled={savingPermissions}
            onChange={(e) => {
              const mode = PERMISSION_MODE_OPTIONS.find((option) => option.value === e.target.value);
              if (mode) void changePermissionMode(mode.value);
            }}
          >
            {PERMISSION_MODE_OPTIONS.map(({ value, label }) => (
              <option key={value} value={value}>
                {value === 'never_ask' ? 'Full access' : label}
              </option>
            ))}
          </select>
          <span className="composer__sheet-hint">{PERMISSION_MODE_HINT[permissionMode]}</span>
          <details className="composer__mac-access" onToggle={(event) => { if ((event.currentTarget as HTMLDetailsElement).open) void loadMacStatus(); }}>
            <summary>
              <span>Mac access</span>
              <span className="composer__mac-summary-state">
                {macConnected && macAccess ? 'Online · Active' : macConnected ? 'Online · Standby' : macPaired ? 'Offline' : 'Not paired'}
                <span className={`composer__mac-dot${macConnected && macAccess ? ' is-online' : macConnected ? ' is-standby' : ''}`} aria-hidden="true" />
              </span>
            </summary>
            <div className="composer__mac-panel">
              <div className="composer__mac-status">
                <span>{macConnected ? 'Relay online' : 'Relay offline'} · {macPaired ? (macDeviceName || 'Paired Mac') : 'Not paired'}</span>
                <strong>{macAccess ? 'Enabled' : 'Disabled'}</strong>
              </div>
              <div className="composer__mac-actions">
                {macPaired && (
                  <>
                    <button
                      type="button"
                      disabled={macBusy || macAccess}
                      onClick={() => void updateMacControl(true)}
                    >
                      {macBusy && !macAccess ? 'Working…' : 'Enable'}
                    </button>
                    <button
                      type="button"
                      disabled={macBusy || !macAccess}
                      onClick={() => void updateMacControl(false)}
                    >
                      {macBusy && macAccess ? 'Working…' : 'Disable'}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="composer__mac-stop"
                  disabled={macBusy}
                  onClick={() => void triggerEmergencyStop()}
                >
                  Emergency stop
                </button>
              </div>
              <div className="composer__mac-pair">
                {!macPaired ? (
                  <button type="button" disabled={macBusy} onClick={() => void startMacPairingFlow()}>
                    Pair this Mac
                  </button>
                ) : (
                  <button type="button" disabled={macBusy} onClick={() => void revokeMacPairingFlow()}>
                    Revoke Mac pairing
                  </button>
                )}
                {macPairingCode && (
                  <small className="composer__mac-code">
                    Pairing code: <code>{macPairingCode}</code>
                  </small>
                )}
              </div>
              <p>Files are strictly limited to user-approved folders.</p>
              <div className="composer__mac-roots">
                {macRoots.length === 0 ? (
                  <small>No folders approved yet.</small>
                ) : (
                  macRoots.map((root) => (
                    <div key={root} className="composer__mac-root-item">
                      <span title={root}>{root}</span>
                      <button type="button" disabled={macBusy || !macPaired} onClick={() => void removeApprovedRoot(root)} aria-label={`Remove ${root}`}>×</button>
                    </div>
                  ))
                )}
                {macPaired && (
                  <div className="composer__mac-root-add">
                    <input
                      type="text"
                      value={macNewRoot}
                      placeholder="/Users/you/Documents/Project"
                      disabled={macBusy}
                      onChange={(e) => setMacNewRoot(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void addApprovedRoot(); } }}
                    />
                    <button type="button" disabled={macBusy || !macNewRoot.trim()} onClick={() => void addApprovedRoot()}>Add</button>
                  </div>
                )}
              </div>
              {macPermissions.map(([key, label]) => (
                <label key={key}>
                  <input
                    type="checkbox"
                    checked={!!macGrants[key]}
                    disabled={macBusy || !macPaired}
                    onChange={(e) => void updateMacControl(macAccess, { ...macGrants, [key]: e.target.checked })}
                  />
                  {label}
                </label>
              ))}
              {macTcc && (!macTcc.screenRecording || !macTcc.accessibility) && (
                <small className="composer__mac-tcc">
                  {!macTcc.screenRecording && macGrants['computer'] ? (macTcc.guidance?.screenRecording ?? 'Enable Screen Recording in macOS System Settings. ') : ''}
                  {!macTcc.accessibility && macGrants['computer.input'] ? (macTcc.guidance?.accessibility ?? 'Enable Accessibility in macOS System Settings.') : ''}
                </small>
              )}
              {macNotice && <small role="status">{macNotice}</small>}
            </div>
          </details>
          <span className="composer__sheet-label">Memory · tap to switch</span>
          <ComposerMemorySwitches bot={bot} onError={setError} />
          <span className="composer__permission-hint">{PERMISSION_MODE_LABEL[permissionMode]}</span>
        </div>
      )}
      {bot.kind === 'room' && (
        <div className={`composer__permissions${sheet ? ' is-sheet-open' : ''}`} role={sheet ? 'dialog' : undefined} aria-label={sheet ? 'Chat settings' : undefined}>
          <div className="composer__sheet-head">
            <strong>Chat settings</strong>
            <button type="button" onClick={() => setSheet(false)}>Done</button>
          </div>
          <span className="composer__sheet-label">Memory · tap to switch</span>
          <ComposerMemorySwitches bot={bot} onError={setError} />
        </div>
      )}
    </div>
  );
}
