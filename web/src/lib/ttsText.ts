
/** Strip markdown so text-to-speech sounds natural. */
export function stripForSpeech(text: string): string {
  let s = text.replace(/\r\n/g, '\n');
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/!\[[^\]]*\]\([^)]+\)/g, ' ');
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  s = s.replace(/^#{1,6}\s+/gm, '');
  s = s.replace(/(\*\*|__)(.*?)\1/g, '$2');
  s = s.replace(/(\*|_)(.*?)\1/g, '$2');
  s = s.replace(/^\s*[-*+]\s+/gm, '');
  s = s.replace(/^\s*\d+\.\s+/gm, '');
  s = s.replace(/^\s*>+\s?/gm, '');
  s = s.replace(/[ \t]+\n/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.replace(/[ \t]{2,}/g, ' ').trim();
}

/** Language → Kokoro voice. Prefix letters: a English (US), b English (GB), f French, e Spanish, etc. */
const VOICES: Record<string, string> = {
  en: 'af_heart',
  'en-us': 'af_heart',
  'en-gb': 'bf_emma',
  fr: 'ff_siwis',
  es: 'ef_dora',
  it: 'if_sara',
  pt: 'pf_dora',
  'pt-br': 'pf_dora',
  hi: 'hf_alpha',
  ja: 'jf_alpha',
  zh: 'zf_xiaobei',
};

export const DEFAULT_KOKORO_VOICE = 'af_heart';
export const TTS_CHUNK_CHARS = 450;
export const TTS_MAX_CHARS = 8000;

export function voiceForLang(lang = 'en-US'): string {
  const normalized = lang.trim().toLowerCase().replace(/_/g, '-');
  if (VOICES[normalized]) return VOICES[normalized];
  const base = normalized.split('-')[0] ?? 'en';
  return VOICES[base] ?? DEFAULT_KOKORO_VOICE;
}

/** Split spoken text into Kokoro-sized chunks, keeping sentence boundaries when possible. */
export function chunkTextForTts(text: string, maxChars = TTS_CHUNK_CHARS): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const sentences = clean.split(/(?<=[.!?…;:])\s+/);
  const chunks: string[] = [];
  let current = '';
  const pushCurrent = () => {
    if (current) chunks.push(current);
    current = '';
  };
  for (const sentence of sentences) {
    if (!sentence) continue;
    if (sentence.length > maxChars) {
      pushCurrent();
      for (const piece of splitLong(sentence, maxChars)) chunks.push(piece);
      continue;
    }
    const next = current ? `${current} ${sentence}` : sentence;
    if (next.length > maxChars) {
      pushCurrent();
      current = sentence;
    } else {
      current = next;
    }
  }
  pushCurrent();
  return chunks;
}

function splitLong(text: string, maxChars: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const breakAt = Math.max(window.lastIndexOf(', '), window.lastIndexOf(' '), window.lastIndexOf(' '));
    const cut = breakAt >= maxChars * 0.4 ? breakAt + 1 : maxChars;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

export const KOKORO_VOICE_CHOICES = [
  { id: 'af_heart', label: 'Heart', locale: 'English (US)' },
  { id: 'af_bella', label: 'Bella', locale: 'English (US)' },
  { id: 'am_michael', label: 'Michael', locale: 'English (US)' },
  { id: 'bf_emma', label: 'Emma', locale: 'English (GB)' },
  { id: 'ff_siwis', label: 'Siwis', locale: 'French' },
] as const;

const KOKORO_VOICE_IDS = new Set<string>(KOKORO_VOICE_CHOICES.map((v) => v.id));

export function parseKokoroVoice(value: unknown): string | null {
  const id = String(value ?? '').trim();
  return KOKORO_VOICE_IDS.has(id) ? id : null;
}

/**
 * Chunks for the browser: a short first chunk so the first words arrive quickly, then medium chunks that are
 * synthesized while the previous one plays. The self-hosted CPU Kokoro needs roughly 65 ms per character, so a
 * 450-character first chunk took ~25 s and blew the old 12 s timeout, which silently switched to the device voice.
 */
export const FIRST_SPEECH_CHUNK = 140;
export const SPEECH_CHUNK = 240;
export function speechChunks(text: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const first = chunkTextForTts(clean, FIRST_SPEECH_CHUNK)[0];
  const rest = clean.slice(first.length).trim();
  return rest ? [first, ...chunkTextForTts(rest, SPEECH_CHUNK)] : [first];
}

/** Per-chunk wait before giving up on Kokoro: generous enough for the CPU server, capped at a minute. */
export function kokoroChunkTimeoutMs(chars: number): number {
  return Math.min(60_000, 8_000 + Math.max(0, chars) * 90);
}

/** The Kokoro voice to speak with for a bot: its saved pick, read at speak time so a change applies at once. */
export function botSpokenVoice(bot?: { ttsVoice?: string | null } | null): string {
  return parseKokoroVoice(bot?.ttsVoice) ?? DEFAULT_KOKORO_VOICE;
}

export type VoiceProviderId = 'kokoro' | 'xai';
/** Who speaks a bot's replies and with which voice id. Read at speak time so a settings change applies at once. */
export interface SpokenVoice { provider: VoiceProviderId; voice: string; botId?: string; kokoroVoice: string }
export function spokenVoiceFor(bot?: { id?: string; voiceProvider?: string | null; voice?: string | null; ttsVoice?: string | null } | null): SpokenVoice {
  const kokoroVoice = botSpokenVoice(bot);
  if (bot?.voiceProvider === 'xai') return { provider: 'xai', voice: String(bot.voice || 'luna'), botId: bot.id, kokoroVoice };
  return { provider: 'kokoro', voice: kokoroVoice, botId: bot?.id, kokoroVoice };
}
/** Request for one chunk on the bot's provider: xAI goes through the app's own /api/voice/preview, Kokoro through /api/tts. */
export function ttsRequestFor(sv: SpokenVoice, text: string, lang: string): { url: string; body: Record<string, unknown> } {
  if (sv.provider === 'xai') return { url: '/api/voice/preview', body: { botId: sv.botId, voice: sv.voice, text, codec: 'mp3' } };
  return { url: '/api/tts', body: { text, lang, voice: sv.voice } };
}

export const VOICE_PROVIDER_OPTIONS: readonly { value: VoiceProviderId; label: string }[] = [
  { value: 'kokoro', label: 'Kokoro (free)' },
  { value: 'xai', label: 'xAI (paid)' },
];

/** Same ids as the server's fallback list; replaced by the live list from /api/voice/options when xAI is on. */
export const XAI_FALLBACK_VOICES = ['ara', 'eve', 'leo', 'luna', 'rex', 'sal', 'aurora', 'orion', 'celeste', 'atlas']
  .map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) }));

export function voiceChoicesFor(provider: VoiceProviderId, xaiVoices = XAI_FALLBACK_VOICES): { id: string; label: string }[] {
  return provider === 'xai' ? xaiVoices : KOKORO_VOICE_CHOICES.map((v) => ({ id: v.id, label: `${v.label} — ${v.locale}` }));
}

/** The patch that selecting `voice` on `provider` writes: xAI ids go to `voice`, Kokoro ids to `ttsVoice`. */
export function voicePatch(provider: VoiceProviderId, voice: string): { voice?: string; ttsVoice?: string; voiceProvider?: VoiceProviderId } {
  return provider === 'xai' ? { voiceProvider: 'xai', voice } : { voiceProvider: 'kokoro', ttsVoice: voice };
}

