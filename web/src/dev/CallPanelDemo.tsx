// Static preview of the floating call panel (open /#call-panel-demo). No API calls, no mic: it fakes a
// live call so the look can be checked and screenshotted on any build, signed in or not.
import { useEffect } from 'react';
import type { Bot } from '@shared/types';
import { CallPanel } from '../components/CallPanel';
import { useLiveTalk } from '../lib/liveTalk';

const bot = { id: 'demo', name: 'Grok', label: '', avatarShape: 'sparkle', avatarColor: 'red' } as unknown as Bot;

export function CallPanelDemo() {
  useEffect(() => {
    useLiveTalk.setState({
      active: true, botId: 'demo', phase: 'listening', muted: false, error: null, needsGesture: false,
      interim: "Uh, hey listen, on the clone, can you add, uh, this little interactive display I get on, uh, on Grokbot? I'll send you a screenshot, just give me a",
      lastUser: '', lastReply: '', detectedLang: 'en-US',
    });
  }, []);
  return (
    <div style={{ minHeight: '100vh', background: 'var(--color-bg-pane, #161616)', color: 'var(--color-text-primary)', padding: 40, fontSize: 18 }}>
      <p style={{ maxWidth: 560, opacity: .8 }}>Building all four now. Please keep your Mac open while it runs.</p>
      <CallPanel bot={bot} />
    </div>
  );
}
