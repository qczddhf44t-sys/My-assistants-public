import { downloadFile } from '../lib/download';
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { configApi } from '../lib/configApi';
import { BotAvatarFor, moodFor } from '../avatar/BotAvatar';
import { api } from '../lib/api';
import { botVars } from '../lib/colors';
import { displayName, sortedRows, useSelectedBot, useStore } from '../store';
import { useConfigUI } from '../configStore';
import { Composer } from './Composer';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { Transcript } from './Transcript';
import { ErrorBoundary } from './ErrorBoundary';
import { ChatModelPicker } from './ChatModelPicker';
import { ChatEffortPicker } from './ChatEffortPicker';
import { ChatMemorySwitch } from './ChatMemorySwitch';
import { LiveTalkBar } from './LiveTalkBar';
import { VoiceCallBar } from './VoiceCallBar';
import { toggleMobileNav, useIsPhone } from '../lib/useIsPhone';
import { agentMemoryBackendOf, convoMemoryBackendOf, MEMORY_BACKEND_LABEL, oppositeMemoryBackend } from '../lib/memoryBackends';

export function ChatView() {
  const bot = useSelectedBot();
  const transcript = useStore((s) => (bot ? s.transcripts[bot.id] : undefined));
  const live = useStore((s) => (bot ? s.live[bot.id] : undefined));
  const detailsOpen = useStore((s) => s.detailsOpen);
  const set = useStore((s) => s.set);
  const user = useStore((s) => s.user);
  const [menu, setMenu] = useState(false);
  const [more, setMore] = useState(false);
  const phone = useIsPhone();
  const [toast, setToast] = useState<string | null>(null);
  const [incognitoBusy, setIncognitoBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepthRef = useRef(0);
  const dropHandlerRef = useRef<((files: FileList | File[]) => void) | null>(null);
  const rows = useMemo(() => sortedRows(transcript), [transcript]);

  // Prevent the browser / macOS WebView from navigating away if a file is dropped anywhere in the window.
  useEffect(() => {
    const prevent = (e: globalThis.DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
    };
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
    };
  }, []);

  useEffect(() => {
    dragDepthRef.current = 0;
    setDragging(false);
  }, [bot?.id]);

  const hasDraggedFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const onDragEnter = (e: DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };
  const onDragOver = (e: DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (e: DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };
  const onDrop = (e: DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    const files = e.dataTransfer?.files;
    if (files?.length) dropHandlerRef.current?.(files);
  };
  const dropOverlay = dragging ? (
    <div className="chat__drop-overlay" aria-hidden="true">
      <div className="chat__drop-card">
        <strong>Drop files to attach</strong>
        <span>Images, videos, PDFs, or text files (up to 4)</span>
      </div>
    </div>
  ) : null;

  if (!bot) {
    return (
      <main className="chat chat--empty">
        <div className="empty-chat"><div className="empty-chat__sub">No Bot selected.</div></div>
      </main>
    );
  }

  const flash = (t: string) => { setToast(t); setTimeout(() => setToast(null), 2000); };
  const exportConversation = () => { flash('Preparing conversation export…'); void downloadFile(`/api/bots/${encodeURIComponent(bot.id)}/export`, 'conversation.md').then(() => flash('Export prepared. Choose where to save it if prompted.')).catch(e => flash(e.message)); };
  const incognito = !!user?.incognito;
  const toggleIncognito = async () => {
    if (incognitoBusy) return;
    setIncognitoBusy(true);
    try {
      const next = await configApi.patchPrivacy({ incognito: !incognito });
      if (user) useStore.setState({ user: { ...user, incognito: next.settings.incognito, showPaidProviders: next.settings.showPaidProviders } });
      flash(next.settings.incognito ? 'Incognito is on — this chat is not saved to memory' : 'Incognito is off');
    } catch (e) { flash((e as Error).message); }
    finally { setIncognitoBusy(false); }
  };

  const botMenuItems = [
    { label: detailsOpen ? 'Hide details' : 'Show details', hint: phone ? undefined : '⇧⌘,', onSelect: () => set({ detailsOpen: !detailsOpen }) },
    { label: 'Open computer', onSelect: () => set({ viewerOpen: true }) },
    { label: 'New conversation', onSelect: () => api.fresh(bot.id).then(() => flash('Started a new conversation')).catch((e) => flash(e.message)) },
    { label: 'Export conversation', onSelect: exportConversation },
    { label: 'Memory settings', onSelect: () => useConfigUI.getState().openBotSettings(bot.id, 'memories') },
    { label: 'Bot settings', onSelect: () => useConfigUI.getState().openBotSettings(bot.id) },
  ];

  const convoBackend = convoMemoryBackendOf(bot);
  const agentBackend = agentMemoryBackendOf(bot);
  const switchConvoMemory = () => {
    const next = oppositeMemoryBackend(convoBackend);
    api.setMemoryBackend(bot.id, next, 'convo', bot.generation)
      .then(({ bot: updated }) => { useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === updated.id ? updated : b)) })); flash(`This convo now keeps memory on ${MEMORY_BACKEND_LABEL[next]}`); })
      .catch((e) => flash((e as Error).message || 'Could not switch memory storage'));
  };

  const phoneHeader = (
    <header className="chat__header chat__header--phone">
      <button type="button" className="chat__hdr-btn" onClick={toggleMobileNav} aria-label="Open conversations">
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5.5h14M3 10h14M3 14.5h14" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
      </button>
      <div className="chat__ident">
        <span className="chat__ident-anchor">
          <button type="button" className="chat__ident-main" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu} aria-label={`${displayName(bot)} options`}>
            <BotAvatarFor bot={bot} size={30} animated mood={moodFor(live)} />
          </button>
          {menu && <Menu align="left" onClose={() => setMenu(false)} items={botMenuItems} />}
        </span>
        <span className="chat__ident-text">
          <span className="chat__ident-name"><span className="chat__ident-name-text">{bot.name}</span>{incognito && <span className="chat__ident-badge" title="Incognito is on">Incognito</span>}</span>
          <ChatModelPicker bot={bot} onNote={flash} compact />
        </span>
        <ChatEffortPicker key={bot.id} bot={bot} onNote={flash} />
      </div>
      <span className="chat__overflow-anchor">
        <button type="button" className="chat__hdr-btn chat__overflow-btn" onClick={() => setMore(!more)} aria-haspopup="menu" aria-expanded={more} aria-label="More options">
          <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="4.5" cy="10" r="1.6" fill="currentColor" /><circle cx="10" cy="10" r="1.6" fill="currentColor" /><circle cx="15.5" cy="10" r="1.6" fill="currentColor" /></svg>
        </button>
        {more && (
          <Menu
            align="right"
            onClose={() => setMore(false)}
            items={[
              { label: 'Bot settings', onSelect: () => useConfigUI.getState().openBotSettings(bot.id) },
              { label: `Memory: ${MEMORY_BACKEND_LABEL[convoBackend]}${convoBackend !== agentBackend ? ' (convo)' : ''}`, hint: `→ ${MEMORY_BACKEND_LABEL[oppositeMemoryBackend(convoBackend)]}`, onSelect: switchConvoMemory },
              { label: 'Memory options…', onSelect: () => useConfigUI.getState().openBotSettings(bot.id, 'memories') },
              { label: incognito ? 'Turn off incognito' : 'Turn on incognito', hint: incognito ? 'On' : undefined, onSelect: () => void toggleIncognito() },
              { label: 'My tasks', onSelect: () => useConfigUI.getState().setView('tasks') },
              { label: detailsOpen ? 'Hide side panel' : 'Show side panel', onSelect: () => set({ detailsOpen: !detailsOpen }) },
              { label: 'Open computer', onSelect: () => set({ viewerOpen: true }) },
              { label: 'New conversation', onSelect: () => api.fresh(bot.id).then(() => flash('Started a new conversation')).catch((e) => flash(e.message)) },
            ]}
          />
        )}
      </span>
    </header>
  );

  if (phone) {
    return (
      <main
        className={`chat chat--phone${dragging ? ' is-drag-over' : ''}`}
        style={botVars(bot.avatarColor)}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {phoneHeader}
        <ErrorBoundary label="The chat hit a problem." resetKey={bot.id}>
          <Transcript bot={bot} rows={rows} live={live} loaded={!!transcript?.loaded} />
        </ErrorBoundary>
        <LiveTalkBar />
        <VoiceCallBar />
        <Composer bot={bot} running={!!live?.isRunning} dropHandlerRef={dropHandlerRef} />
        {dropOverlay}
        {toast && <div className="toast" role="status">{toast}</div>}
      </main>
    );
  }

  return (
    <main
      className={`chat${dragging ? ' is-drag-over' : ''}`}
      style={botVars(bot.avatarColor)}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <ErrorBoundary label="The chat hit a problem." resetKey={bot.id}>
          <Transcript bot={bot} rows={rows} live={live} loaded={!!transcript?.loaded} />
        </ErrorBoundary>
      <LiveTalkBar />
      <VoiceCallBar />
      <Composer bot={bot} running={!!live?.isRunning} dropHandlerRef={dropHandlerRef} />
      {dropOverlay}
      <header className="chat__header">
        <span className="chat__pill-anchor">
          <span className="chat__pill">
            <button type="button" className="chat__pill-main" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu}>
              <BotAvatarFor bot={bot} size={24} animated mood={moodFor(live)} />
              <span className="chat__pill-name">{displayName(bot)}</span>
            </button>
            <ChatModelPicker bot={bot} onNote={flash} />
            <ChatEffortPicker key={bot.id} bot={bot} onNote={flash} />
          </span>
          {menu && (
            <Menu
              align="center"
              onClose={() => setMenu(false)}
              items={botMenuItems}
            />
          )}
        </span>
        <div className="chat__header-right">
          <ChatMemorySwitch bot={bot} onNote={flash} />
          <button type="button" className={`chat__incognito${incognito ? ' is-on' : ''}`} onClick={() => void toggleIncognito()} aria-pressed={incognito} disabled={incognitoBusy} title={incognito ? 'Incognito is on. Click to turn off.' : 'Turn on incognito chat (no memory, transcript deleted when you start a new conversation).'}>
            {incognito ? 'Incognito on' : 'Incognito'}
          </button>
          {(
            <button type="button" className="icon-btn icon-btn--bordered" onClick={() => set({ detailsOpen: !detailsOpen })} aria-expanded={detailsOpen} aria-label={detailsOpen ? 'Hide details' : 'Show details'} title="Conversation details">
              <Icon name="sidebar" opacity={0.66} style={{ transform: 'scaleX(-1)' }} />
            </button>
          )}
          <button type="button" className="share-btn" onClick={() => useConfigUI.getState().setView('tasks')}>My tasks</button>
        </div>
      </header>
      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  );
}
