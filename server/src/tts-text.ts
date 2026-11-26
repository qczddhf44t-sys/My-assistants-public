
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

export const KOKORO_VOICE_CHOICES = [
  { id: 'af_heart', label: 'Heart', locale: 'English (US)' },
  { id: 'af_bella', label: 'Bella', locale: 'English (US)' },
  { id: 'am_michael', label: 'Michael', locale: 'English (US)' },
  { id: 'bf_emma', label: 'Emma', locale: 'English (GB)' },
  { id: 'ff_siwis', label: 'Siwis', locale: 'French' },
] as const;

export type KokoroVoiceId = (typeof KOKORO_VOICE_CHOICES)[number]['id'];
const KOKORO_VOICE_IDS = new Set<string>(KOKORO_VOICE_CHOICES.map((v) => v.id));

export function parseKokoroVoice(value: unknown): string | null {
  const id = String(value ?? '').trim();
  return KOKORO_VOICE_IDS.has(id) ? id : null;
}

export function voiceForLang(lang = 'en-US'): string {
  const normalized = lang.trim().toLowerCase().replace(/_/g, '-');
  if (VOICES[normalized]) return VOICES[normalized];
  const base = normalized.split('-')[0] ?? 'en';
  return VOICES[base] ?? DEFAULT_KOKORO_VOICE;
}

/** Prefer an explicit bot voice, but switch to Siwis when the text is French and the pick is not. */
export function resolveKokoroVoice(lang = 'en-US', preferred?: unknown): string {
  const chosen = parseKokoroVoice(preferred);
  if (!chosen) return voiceForLang(lang);
  const base = lang.trim().toLowerCase().replace(/_/g, '-').split('-')[0] ?? 'en';
  if (base === 'fr' && !chosen.startsWith('ff_')) return 'ff_siwis';
  return chosen;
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
