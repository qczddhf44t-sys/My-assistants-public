// The two voices a Bot can speak with: self-hosted Kokoro (free, default) and xAI TTS (paid, opt-in).
// Shared by Bot settings and the call panel gear so both edit the same saved setting.
import { useEffect, useState } from 'react';
import type { Bot } from '@shared/types';
import { useStore } from '../store';
import { configApi } from './configApi';
import { voiceApi } from '../voice/api';
import { spokenVoiceFor } from './ttsText';
import { speakText, unlockSpeech } from './speech';

export { VOICE_PROVIDER_OPTIONS, XAI_FALLBACK_VOICES, voiceChoicesFor, voicePatch } from './ttsText';
import { XAI_FALLBACK_VOICES } from './ttsText';

export interface ProviderStatus { kokoro: boolean | null; xai: boolean | null; xaiVoices: { id: string; label: string }[] }

let statusPromise: Promise<{ available?: boolean; xai?: boolean }> | null = null;
export function useVoiceProviderStatus(): ProviderStatus {
  const [st, setSt] = useState<ProviderStatus>({ kokoro: null, xai: null, xaiVoices: XAI_FALLBACK_VOICES });
  useEffect(() => {
    let live = true;
    statusPromise ??= fetch('/api/tts/status', { credentials: 'include' }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
    void statusPromise.then(async (s) => {
      if (!live) return;
      setSt((p) => ({ ...p, kokoro: !!s.available, xai: !!s.xai }));
      if (!s.xai) return;
      try {
        const o = await voiceApi.options();
        if (live && o.voices.length) setSt((p) => ({ ...p, xaiVoices: o.voices.map((v) => ({ id: v.id, label: v.name })) }));
      } catch { /* keep the fallback list */ }
    });
    return () => { live = false; };
  }, []);
  return st;
}

/** Save a voice change right away (no Save button) and play a short sample in the new voice. */
export async function saveBotVoice(bot: Bot, patch: Partial<Pick<Bot, 'voice' | 'ttsVoice' | 'voiceProvider'>>, sample = true): Promise<void> {
  const prev = useStore.getState().bots.find((b) => b.id === bot.id) ?? bot;
  const optimistic = { ...prev, ...patch };
  useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === bot.id ? optimistic : b)) }));
  if (sample) { unlockSpeech(); speakText(`Hi, I'm ${bot.name}. This is my voice now.`, 'en-US', undefined, spokenVoiceFor(optimistic)); }
  try {
    const { bot: next } = await configApi.updateBot(bot.id, patch);
    useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === next.id ? next : b)) }));
  } catch (e) {
    useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === bot.id ? prev : b)) }));
    throw e;
  }
}
