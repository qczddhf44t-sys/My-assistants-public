/** Call-panel preferences (speed, voice, language, position), kept in localStorage. */
import { create } from 'zustand';

export const CALL_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

export const CALL_LANGUAGES: { code: string; name: string }[] = [
  { code: 'en-US', name: 'English (US)' },
  { code: 'en-GB', name: 'English (UK)' },
  { code: 'fr-FR', name: 'Français' },
  { code: 'ar-SA', name: 'العربية' },
  { code: 'es-ES', name: 'Español' },
  { code: 'de-DE', name: 'Deutsch' },
  { code: 'it-IT', name: 'Italiano' },
  { code: 'pt-BR', name: 'Português' },
  { code: 'nl-NL', name: 'Nederlands' },
  { code: 'tr-TR', name: 'Türkçe' },
  { code: 'hi-IN', name: 'हिन्दी' },
  { code: 'ja-JP', name: '日本語' },
  { code: 'zh-CN', name: '中文' },
];

export interface CallPrefs {
  speed: number;
  /** 'auto' or a BCP-47 code from CALL_LANGUAGES. */
  language: string;
  pos: { x: number; y: number } | null;
  /** Quick spoken replies from a fast free model (Groq), with real work handed to the bot. */
  fast: boolean;
}

const KEY = 'assistant.callPanel';
const DEFAULTS: CallPrefs = { speed: 1, language: 'auto', pos: null, fast: true };

function load(): CallPrefs {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
    if (!raw) return { ...DEFAULTS };
    const p = JSON.parse(raw) as Partial<CallPrefs>;
    return {
      speed: typeof p.speed === 'number' && (CALL_SPEEDS as readonly number[]).includes(p.speed) ? p.speed : 1,
      fast: p.fast !== false,
      language: typeof p.language === 'string' && (p.language === 'auto' || CALL_LANGUAGES.some((l) => l.code === p.language)) ? p.language : 'auto',
      pos: p.pos && Number.isFinite(p.pos.x) && Number.isFinite(p.pos.y) ? { x: p.pos.x, y: p.pos.y } : null,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export const useCallPrefs = create<CallPrefs>(() => load());

export function setCallPrefs(patch: Partial<CallPrefs>): void {
  useCallPrefs.setState(patch);
  try { localStorage.setItem(KEY, JSON.stringify(useCallPrefs.getState())); } catch { /* private mode */ }
}

export function languageName(code: string): string {
  return CALL_LANGUAGES.find((l) => l.code === code)?.name
    ?? CALL_LANGUAGES.find((l) => l.code.split('-')[0] === code.split('-')[0])?.name
    ?? code;
}

const STOP: Record<string, string[]> = {
  'fr-FR': ['le', 'la', 'les', 'est', 'et', 'je', 'tu', 'vous', 'que', 'pas', 'une', 'des', 'pour', 'avec', 'dans', 'mais', 'oui', 'merci', 'bonjour', 'c\'est', 'ça', 'sur', 'qui', 'nous'],
  'en-US': ['the', 'is', 'and', 'you', 'i', 'to', 'of', 'it', 'that', 'what', 'are', 'with', 'for', 'this', 'can', 'yes', 'hello', 'thanks', 'do', 'my', 'your', 'have'],
  'es-ES': ['el', 'los', 'las', 'es', 'y', 'yo', 'que', 'una', 'por', 'con', 'para', 'pero', 'sí', 'gracias', 'hola', 'está', 'como', 'muy', 'del'],
  'de-DE': ['der', 'die', 'das', 'ist', 'und', 'ich', 'du', 'nicht', 'ein', 'eine', 'mit', 'für', 'ja', 'danke', 'hallo', 'wie', 'auch', 'auf'],
  'it-IT': ['il', 'lo', 'gli', 'è', 'e', 'io', 'che', 'non', 'una', 'per', 'con', 'ma', 'sì', 'grazie', 'ciao', 'sono', 'della', 'come'],
  'pt-BR': ['o', 'os', 'as', 'é', 'e', 'eu', 'que', 'não', 'uma', 'para', 'com', 'mas', 'sim', 'obrigado', 'olá', 'você', 'muito', 'do', 'da'],
  'nl-NL': ['de', 'het', 'een', 'is', 'en', 'ik', 'je', 'niet', 'dat', 'met', 'voor', 'maar', 'ja', 'dank', 'hallo', 'wat', 'van'],
  'tr-TR': ['bir', 've', 'bu', 'ben', 'sen', 'ne', 'değil', 'için', 'ile', 'evet', 'teşekkürler', 'merhaba', 'çok', 'var', 'mi'],
};

/** Tiny offline language guess for auto mode (script first, then common words). Returns null when unsure. */
export function detectLanguage(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  if (/[\u0600-\u06FF]/.test(t)) return 'ar-SA';
  if (/[\u3040-\u30FF]/.test(t)) return 'ja-JP';
  if (/[\u4E00-\u9FFF]/.test(t)) return 'zh-CN';
  if (/[\u0900-\u097F]/.test(t)) return 'hi-IN';
  const words = t.toLowerCase().replace(/[^\p{L}'\s]/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  let best: string | null = null;
  let bestScore = 0;
  for (const [code, list] of Object.entries(STOP)) {
    const set = new Set(list);
    const score = words.reduce((n, w) => n + (set.has(w) ? 1 : 0), 0);
    if (score > bestScore) { best = code; bestScore = score; }
  }
  if (/[àâçéèêëîïôûùüÿœ]/i.test(t) && (best === null || best === 'en-US')) return 'fr-FR';
  return bestScore >= (words.length < 4 ? 1 : 2) ? best : null;
}
