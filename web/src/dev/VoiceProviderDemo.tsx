// Static preview of the per-Bot voice provider switch (open /#voice-provider-demo). Fake bots, no sign-in.
import { useEffect } from 'react';
import type { Bot } from '@shared/types';
import { useStore } from '../store';
import { VoiceProviderFields } from '../components/config/BotSettingsModal';

const mk = (id: string, name: string, voiceProvider: 'kokoro' | 'xai', ttsVoice: string, voice: string) =>
  ({ id, name, label: '', avatarShape: 'sparkle', avatarColor: 'blue', kind: 'agent', unread: 0, ttsVoice, voice, voiceProvider }) as unknown as Bot;
const bots = [mk('q', 'Quinn', 'kokoro', 'af_heart', 'luna'), mk('f', 'Financer', 'xai', 'af_heart', 'eve')];

export function VoiceProviderDemo() {
  useEffect(() => { useStore.setState({ bots } as never); }, []);
  return (
    <div style={{ minHeight: '100vh', background: 'var(--color-bg-pane, #fff)', color: 'var(--color-text-primary)', padding: 32, display: 'grid', gap: 28, maxWidth: 620 }}>
      {bots.map((b) => (
        <section key={b.id} className="cfg-section">
          <div className="cfg-section__label">{b.name} · Voice</div>
          <div className="cfg-card" style={{ padding: 16, display: 'grid', gap: 12 }}><VoiceProviderFields bot={b} /></div>
        </section>
      ))}
    </div>
  );
}
