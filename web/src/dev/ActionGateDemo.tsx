// Static preview of the "Only act when I say so" setting, a blocked-action card and the cleaned-up
// sidebar rows (open /#action-gate-demo). Fake data, no sign-in needed; buttons do nothing useful here.
import { useEffect } from 'react';
import type { Bot } from '@shared/types';
import { useStore } from '../store';
import { BotRow } from '../components/Sidebar';
import { ActionGateSettings } from '../components/config/AppSettings';
import { ApprovalCard } from '../components/cards/Cards';

const mk = (id: string, name: string, color: string, preview: string, memoryBackend: string) =>
  ({ id, name, label: '', avatarShape: 'sparkle', avatarColor: color, kind: 'bot', unread: 0, lastPreview: preview, memoryBackend, actionGate: true, permissionMode: 'ask_risky' }) as unknown as Bot;
const bots = [
  mk('q', 'Quinn', 'blue', 'Here is the summary you asked for.', 'convo_local'),
  mk('f', 'Financer', 'green', 'Your spending this week is on track.', 'honcho'),
  mk('t', 'Trippie', 'orange', 'Three hotel options for Lisbon.', 'honcho'),
];
const card = { type: 'card', card: 'approval', gate: true, status: 'pending', approvalId: 'demo', tool: 'send_email', title: "Blocked: wants to send an email. Say or type 'do it' to allow.", detail: 'To sam@example.com: “Draft of the Q3 notes”' } as never;

export function ActionGateDemo() {
  useEffect(() => { useStore.setState({ bots } as never); }, []);
  return (
    <div style={{ display: 'flex', minHeight: '100vh', background: 'var(--color-bg-pane, #161616)', color: 'var(--color-text-primary)' }}>
      <aside className="sidebar" style={{ width: 300, flex: '0 0 300px', paddingTop: 16 }}>
        {bots.map((b, i) => <BotRow key={b.id} bot={b} selected={i === 0} running={false} awaiting={null} onSelect={() => {}} />)}
      </aside>
      <main style={{ flex: 1, padding: 32, maxWidth: 760 }}>
        <ActionGateSettings />
        <div style={{ marginTop: 28 }}><ApprovalCard body={card} /></div>
      </main>
    </div>
  );
}
