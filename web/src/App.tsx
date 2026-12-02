import { useEffect, useState } from 'react';
import { startEvents } from './lib/events';
import { useStore } from './store';
import { ChatView } from './components/ChatView';
import { ComputerViewer } from './components/ComputerViewer';
import { DetailsPanel } from './components/DetailsPanel';
import { Sidebar } from './components/Sidebar';
import { SignIn } from './components/SignIn';
import { ConnectAppsModal } from './components/modals/ConnectAppsModal';
import { CreateBotModal } from './components/modals/CreateBotModal';
import { CreateGroupModal } from './components/modals/CreateGroupModal';
import { SearchModal } from './components/modals/SearchModal';
import { ConfigLayer } from './components/config/ConfigLayer';
import { AssistantWorkspace } from './components/AssistantWorkspace';
import { useConfigUI } from './configStore';
import { Onboarding } from './components/Onboarding';
import { ErrorBoundary } from './components/ErrorBoundary';
import { MOBILE_NAV_EVENT } from './lib/useIsPhone';

function Shell() {
  const detailsOpen = useStore((s) => s.detailsOpen);
  const modal = useStore((s) => s.modal);
  const viewerOpen = useStore((s) => s.viewerOpen);
  const collapsed = useStore((s) => s.sidebarCollapsed);
  const hasBot = useStore((s) => !!s.selectedBotId);
  const view = useConfigUI((s) => s.view);
  const selectedBotId=useStore(s=>s.selectedBotId);
  const [mobileNav,setMobileNav]=useState(false);
  useEffect(() => {
    const compact = window.matchMedia('(max-width: 1100px)');
    const fit = () => { if (compact.matches) useStore.getState().set({ detailsOpen: false }); };
    fit(); compact.addEventListener('change', fit);
    return () => compact.removeEventListener('change', fit);
  }, []);
  useEffect(()=>{setMobileNav(false);},[selectedBotId,view]);
  useEffect(()=>{const t=()=>setMobileNav(v=>!v);window.addEventListener(MOBILE_NAV_EVENT,t);return()=>window.removeEventListener(MOBILE_NAV_EVENT,t);},[]);

  useEffect(() => {
    const st = useStore.getState();
    st.loadBots().catch(console.error);
    st.loadComputer().catch(console.error);
    const stop = startEvents();
    // OAuth popups post back here; refresh connection-dependent views and the open transcript.
    const onMsg = (e: MessageEvent) => {
      if ((e.data as { type?: string })?.type !== 'grokbot-connected') return;
      const s = useStore.getState();
      s.set({ connectionsVersion: s.connectionsVersion + 1 });
      if (s.selectedBotId) s.loadRows(s.selectedBotId).catch(() => {});
    };
    const onNativeReply = (e: Event) => {
      const botId = (e as CustomEvent<{ botId?: string }>).detail?.botId;
      const s = useStore.getState();
      s.loadBots().catch(() => {});
      if (botId) s.loadRows(botId).catch(() => {});
      else if (s.selectedBotId) s.loadRows(s.selectedBotId).catch(() => {});
    };
    (window as unknown as { __assistantSelectBot?: (id: string) => void }).__assistantSelectBot = (id: string) => {
      useConfigUI.getState().setView('chat');
      useStore.getState().selectBot(id);
    };
    window.addEventListener('message', onMsg);
    window.addEventListener('assistant-native-reply-sent', onNativeReply);
    return () => {
      stop();
      window.removeEventListener('message', onMsg);
      window.removeEventListener('assistant-native-reply-sent', onNativeReply);
    };
  }, []);

  // Global shortcuts: ⌘K search, ⌘B sidebar, ⇧⌘, details, ⌘N new bot.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const st = useStore.getState();
      const key = e.key.toLowerCase();
      if (key === 'k') { e.preventDefault(); st.setModal(st.modal === 'search' ? null : 'search'); }
      else if (key === 'b') { e.preventDefault(); st.set({ sidebarCollapsed: !st.sidebarCollapsed }); }
      else if (e.shiftKey && (key === ',' || key === '<')) { e.preventDefault(); st.set({ detailsOpen: !st.detailsOpen }); }
      else if (key === ',') { e.preventDefault(); useConfigUI.getState().openAppSettings(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  return (
    <div className={`app${mobileNav ? ' mobile-nav-open' : ''}${collapsed ? ' is-sidebar-collapsed' : ''}${detailsOpen && hasBot && view === 'chat' ? ' has-details' : ''}${hasBot && view === 'chat' ? ' is-chat-view' : ''}`}>
      <div className="mobile-toolbar"><button aria-label="Open conversations" onClick={()=>setMobileNav(!mobileNav)}>☰</button><strong>My Assistants</strong>{view === 'tasks' ? <button onClick={()=>{useConfigUI.getState().setView('chat');setMobileNav(false);}}>Chat</button> : <button onClick={()=>{useConfigUI.getState().setView('tasks');setMobileNav(false);}}>My tasks</button>}<button aria-label="Open the computer" onClick={()=>useStore.getState().set({viewerOpen:true})}>▣</button></div>
      {mobileNav && <button className="mobile-nav-scrim" aria-label="Close conversations" onClick={()=>setMobileNav(false)}/>}
      <Sidebar />
      {view === 'tasks' ? <AssistantWorkspace /> : (
        <ErrorBoundary label="The chat hit a problem." resetKey={selectedBotId}>
          <ChatView />
        </ErrorBoundary>
      )}
      {detailsOpen && hasBot && view === 'chat' && (
        <ErrorBoundary label="The side panel hit a problem." resetKey={selectedBotId}>
          <DetailsPanel />
        </ErrorBoundary>
      )}
      {modal === 'create' && <CreateBotModal />}
      {modal === 'group' && <CreateGroupModal />}
      {modal === 'search' && <SearchModal />}
      {modal === 'apps' && <ConnectAppsModal />}
      {viewerOpen && (
        <ErrorBoundary label="The computer view hit a problem." resetKey={selectedBotId}>
          <ComputerViewer />
        </ErrorBoundary>
      )}
      <ConfigLayer />
      <Onboarding />
    </div>
  );
}

export function App() {
  const authChecked = useStore((s) => s.authChecked);
  const user = useStore((s) => s.user);
  useEffect(() => { useStore.getState().checkAuth(); }, []);
  if (!authChecked) return <div className="boot" />;
  return user ? <Shell /> : <SignIn />;
}
