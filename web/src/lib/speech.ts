import { stripForSpeech } from './liveVoice';
import { kokoroChunkTimeoutMs, speechChunks, ttsRequestFor, type SpokenVoice } from './ttsText';
import { canUseWhisperFallback, WhisperRecognition } from './whisperRecognition';

export function mergeDictation(prefix: string, transcript: string) {
  const before = prefix.trimEnd();
  const spoken = transcript.trim();
  return before && spoken ? `${before} ${spoken}` : before || spoken;
}

export interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: { resultIndex: number; results: ArrayLike<{ isFinal?: boolean; 0: { transcript: string } }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
}
export type SpeechRecognitionConstructor = new () => BrowserSpeechRecognition;

export interface SpeechVoiceLike {
  name: string;
  lang: string;
  default?: boolean;
  localService?: boolean;
  voiceURI?: string;
}

type NativeVoiceWindow = Window & {
  webkit?: { messageHandlers?: { assistantVoice?: { postMessage: (msg: unknown) => void } } };
  __ASSISTANT_NATIVE_VOICE__?: boolean;
  __assistantVoiceFromNative?: (event: NativeVoiceEvent) => void;
};

type NativeVoiceEvent = {
  type: string;
  text?: string;
  error?: string;
  id?: number;
};

type SpeakHooks = { onend?: () => void; onerror?: () => void };

let nativeListener: BrowserSpeechRecognition | null = null;
let speakHooks: SpeakHooks | null = null;
let speakSettled = false;
let speakGen = 0;
let bridgeBound = false;
let htmlAudio: HTMLAudioElement | null = null;
let ttsAbort: AbortController | null = null;
let objectUrl: string | null = null;

function nativeWindow(): NativeVoiceWindow | undefined {
  if (typeof window === 'undefined') return undefined;
  return window as NativeVoiceWindow;
}

function nativeHandler(): { postMessage: (msg: unknown) => void } | undefined {
  return nativeWindow()?.webkit?.messageHandlers?.assistantVoice;
}

export function hasNativeVoiceBridge(): boolean {
  const w = nativeWindow();
  if (!w) return false;
  return !!nativeHandler() || w.__ASSISTANT_NATIVE_VOICE__ === true;
}

function postNative(msg: Record<string, unknown>): boolean {
  const handler = nativeHandler();
  if (!handler) return false;
  try {
    handler.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

function bindNativeBridge(): void {
  if (bridgeBound) return;
  const w = nativeWindow();
  if (!w) return;
  bridgeBound = true;
  w.__assistantVoiceFromNative = (event: NativeVoiceEvent) => {
    const rec = nativeListener;
    switch (event.type) {
      case 'partial':
      case 'final':
        if (rec?.onresult && event.text) {
          rec.onresult({ resultIndex: 0, results: [{ isFinal: event.type === 'final', 0: { transcript: event.text } }] });
        }
        break;
      case 'listenEnded':
        if (rec) {
          if (nativeListener === rec) nativeListener = null;
          rec.onend?.();
        }
        break;
      case 'error':
        rec?.onerror?.({ error: event.error || 'audio-capture' });
        break;
      case 'speakEnd':
        finishSpeak(true, event.id);
        break;
      default:
        break;
    }
  };
}

function adoptNativeListener(rec: BrowserSpeechRecognition | null): void {
  nativeListener = rec;
}

class NativeSpeechRecognition implements BrowserSpeechRecognition {
  lang = 'en-US';
  continuous = false;
  interimResults = true;
  onresult: BrowserSpeechRecognition['onresult'] = null;
  onend: BrowserSpeechRecognition['onend'] = null;
  onerror: BrowserSpeechRecognition['onerror'] = null;

  start(): void {
    bindNativeBridge();
    adoptNativeListener(this);
    if (!postNative({ type: 'listen', lang: this.lang })) {
      this.onerror?.({ error: 'not-available' });
      this.onend?.();
    }
  }

  stop(): void {
    if (nativeListener !== this) return;
    adoptNativeListener(null);
    postNative({ type: 'stopListen' });
    this.onend?.();
  }

  abort(): void {
    this.stop();
  }
}

export function speechRecognitionConstructor(): SpeechRecognitionConstructor | undefined {
  if (hasNativeVoiceBridge() && nativeHandler()) return NativeSpeechRecognition;
  if (typeof window === 'undefined') return undefined;
  const w = window as typeof window & { SpeechRecognition?: SpeechRecognitionConstructor; webkitSpeechRecognition?: SpeechRecognitionConstructor };
  const native = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  if (native) return native;
  // No Web Speech (Firefox, some WebViews): free Groq Whisper on the user's own Groq account.
  return canUseWhisperFallback() ? WhisperRecognition : undefined;
}

export function isLiveVoiceSupported(): boolean {
  if (hasNativeVoiceBridge() && nativeHandler()) return true;
  // Replies are spoken by Kokoro (server) with the device voice as fallback, so recognition is what matters.
  return !!speechRecognitionConstructor() && typeof window !== 'undefined';
}

/** Human-readable microphone / speech-recognition errors. */
export function micErrorMessage(error: unknown): string {
  const code = normalizeMicError(error);
  switch (code) {
    case 'not-allowed':
    case 'denied':
    case 'service-not-allowed':
      return 'Allow the microphone in your browser or system settings, then try Talk again.';
    case 'no-speech':
      return "I didn't hear anything. Tap the bar to try again.";
    case 'audio-capture':
      return "The microphone couldn't be started. Check that no other app is using it, then try again.";
    case 'network':
      return 'Speech recognition lost its network connection. Check your internet and try again.';
    case 'not-available':
      return 'Speech recognition is not available on this device yet.';
    case 'aborted':
      return '';
    default:
      if (code && /\s/.test(code)) return code; // already a sentence (e.g. from the Whisper fallback)
      return code ? `Microphone error: ${code}` : 'The microphone had a problem. Try Talk again.';
  }
}

export function normalizeMicError(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const rec = error as { error?: unknown; message?: unknown; name?: unknown };
    if (typeof rec.error === 'string') return rec.error;
    if (typeof rec.name === 'string' && rec.name !== 'Error') return rec.name;
    if (typeof rec.message === 'string') return rec.message;
  }
  return '';
}

/** Score a speechSynthesis voice for a language. Higher is more natural. */
export function scoreSpeechVoice(voice: SpeechVoiceLike, lang: string): number {
  const target = (lang || 'en-US').replace('_', '-').toLowerCase();
  const targetBase = target.split('-')[0] || 'en';
  const voiceLang = (voice.lang || '').replace('_', '-').toLowerCase();
  let langScore = 0;
  if (voiceLang === target) langScore = 3;
  else if (voiceLang === targetBase || voiceLang.startsWith(`${targetBase}-`)) langScore = 2;
  else return -1;

  const blob = `${voice.name} ${voice.voiceURI ?? ''}`.toLowerCase();
  let quality = 0;
  if (/\bpremium\b/.test(blob)) quality += 80;
  if (/\benhanced\b/.test(blob)) quality += 70;
  if (/\b(natural|neural)\b/.test(blob)) quality += 60;
  if (/\b(siri|personal)\b/.test(blob)) quality += 55;
  if (/\bgoogle\b/.test(blob)) quality += 50;
  if (/\b(microsoft|online)\b/.test(blob)) quality += 30;
  if (/\bsamantha\b/.test(blob)) quality += 25;
  if (/\b(daniel|karen|moira|kate|oliver|serena|nicky|aaron)\b/.test(blob)) quality += 15;
  if (/\bcompact\b/.test(blob)) quality -= 40;
  if (voice.localService) quality += 5;
  if (voice.default) quality += 2;
  return langScore * 1000 + quality;
}

export function pickBestSpeechVoice<T extends SpeechVoiceLike>(lang: string, voices: readonly T[]): T | undefined {
  let best: T | undefined;
  let bestScore = -1;
  for (const voice of voices) {
    const score = scoreSpeechVoice(voice, lang);
    if (score > bestScore) {
      best = voice;
      bestScore = score;
    }
  }
  return best;
}

function withVoices(cb: (voices: SpeechSynthesisVoice[]) => void): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    cb([]);
    return;
  }
  const existing = window.speechSynthesis.getVoices();
  if (existing.length) {
    cb(existing);
    return;
  }
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    window.speechSynthesis.removeEventListener('voiceschanged', onChange);
    window.clearTimeout(timer);
    cb(window.speechSynthesis.getVoices());
  };
  const onChange = () => finish();
  const timer = window.setTimeout(finish, 700);
  window.speechSynthesis.addEventListener('voiceschanged', onChange);
}

function applyBrowserVoice(utterance: SpeechSynthesisUtterance, lang: string, voices: SpeechSynthesisVoice[]): void {
  const voice = pickBestSpeechVoice(lang, voices);
  if (voice) {
    utterance.voice = voice;
    if (voice.lang) utterance.lang = voice.lang;
  } else {
    utterance.lang = lang;
  }
  utterance.rate = Math.min(2, 0.96 * speechRate);
  utterance.pitch = 1;
  utterance.volume = 1;
}

/** Speaking-speed multiplier chosen in the call panel (1 = normal). */
let speechRate = 1;
export function setSpeechRate(rate: number): void {
  speechRate = Number.isFinite(rate) ? Math.min(2, Math.max(0.5, rate)) : 1;
  if (htmlAudio) applyPlaybackRate(htmlAudio);
}
export function getSpeechRate(): number { return speechRate; }
function applyPlaybackRate(el: HTMLAudioElement): void {
  try {
    el.playbackRate = speechRate;
    (el as HTMLAudioElement & { preservesPitch?: boolean; webkitPreservesPitch?: boolean }).preservesPitch = true;
    (el as HTMLAudioElement & { webkitPreservesPitch?: boolean }).webkitPreservesPitch = true;
  } catch { /* ignore */ }
}

export type TtsEngine = 'kokoro' | 'device';
/** New key after the Kokoro release so a leftover or unset preference cannot pin Device voice. */
export const TTS_ENGINE_KEY = 'assistant.spokenEngine.v2';

export function parseTtsEngine(value: string | null | undefined): TtsEngine {
  return value === 'device' ? 'device' : 'kokoro';
}

export function getTtsEngine(): TtsEngine {
  if (typeof window === 'undefined') return 'kokoro';
  try { return parseTtsEngine(window.localStorage.getItem(TTS_ENGINE_KEY)); }
  catch { return 'kokoro'; }
}

export function setTtsEngine(engine: TtsEngine): void {
  if (typeof window === 'undefined') return;
  try { window.localStorage.setItem(TTS_ENGINE_KEY, engine); } catch { /* ignore */ }
}

/** Preferred engine after a Kokoro attempt. Device is used when selected or when Kokoro fails. */
export function spokenEngineAfterAttempt(preferred: TtsEngine, kokoroSucceeded: boolean): TtsEngine {
  if (preferred === 'device' || !kokoroSucceeded) return 'device';
  return 'kokoro';
}

export type SpokenPlayback = { engine: 'kokoro' | 'xai' | 'device' | 'idle'; label: string };

const PLAYBACK_LABEL: Record<SpokenPlayback['engine'], string> = {
  kokoro: 'Natural voice',
  xai: 'xAI voice',
  device: 'Device voice',
  idle: '',
};

let spokenPlayback: SpokenPlayback = { engine: 'idle', label: '' };
const playbackListeners = new Set<(status: SpokenPlayback) => void>();

export function getSpokenPlayback(): SpokenPlayback {
  return spokenPlayback;
}

export function subscribeSpokenPlayback(listener: (status: SpokenPlayback) => void): () => void {
  playbackListeners.add(listener);
  return () => { playbackListeners.delete(listener); };
}

function setSpokenPlayback(engine: SpokenPlayback['engine']): void {
  spokenPlayback = { engine, label: PLAYBACK_LABEL[engine] };
  for (const listener of playbackListeners) listener(spokenPlayback);
}

function reportTtsError(error: unknown, context: string): void {
  const err = error as { message?: string; status?: number; name?: string };
  const message = err?.message || (error instanceof Error ? error.message : String(error));
  const status = typeof err?.status === 'number' ? err.status : 0;
  console.warn('[tts]', context, message, status || '');
  if (typeof fetch === 'undefined') return;
  void fetch('/api/tts/client-error', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: String(message).slice(0, 400), status, context }),
  }).catch(() => { /* best-effort */ });
}

export function canSpeakAloud(): boolean {
  if (typeof window === 'undefined') return false;
  return true;
}

const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQQAAAAAAA==';

function htmlAudioEl(): HTMLAudioElement | null {
  if (typeof Audio === 'undefined') return null;
  if (!htmlAudio) htmlAudio = new Audio();
  return htmlAudio;
}

function unlockHtmlAudio(): void {
  const el = htmlAudioEl();
  if (!el) return;
  try {
    el.src = SILENT_WAV;
    el.muted = true;
    const play = el.play();
    if (play && typeof play.then === 'function') play.catch(() => { /* gesture may still be required later */ }).then(() => { el.muted = false; el.pause(); });
  } catch { /* ignore */ }
}

function releaseObjectUrl(): void {
  if (objectUrl) {
    try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
    objectUrl = null;
  }
}

function stopHtmlAudio(): void {
  ttsAbort?.abort();
  ttsAbort = null;
  const el = htmlAudio;
  if (el) {
    try { el.pause(); } catch { /* ignore */ }
    el.removeAttribute('src');
    el.load?.();
  }
  releaseObjectUrl();
}

async function fetchKokoroChunk(text: string, lang: string, parent: AbortSignal, voice?: string | SpokenVoice): Promise<Blob> {
  // Each chunk gets its own deadline sized to its length; stopping speech (parent) aborts it too.
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  parent.addEventListener('abort', onAbort, { once: true });
  const timer = window.setTimeout(() => ac.abort(), kokoroChunkTimeoutMs(text.length));
  try { return await fetchKokoroOnce(text, lang, ac.signal, voice); }
  finally { window.clearTimeout(timer); parent.removeEventListener('abort', onAbort); }
}

async function fetchKokoroOnce(text: string, lang: string, signal: AbortSignal, voice?: string | SpokenVoice): Promise<Blob> {
  const req = typeof voice === 'object' ? ttsRequestFor(voice, text, lang) : { url: '/api/tts', body: { text, lang, voice } };
  const res = await fetch(req.url, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req.body),
    signal,
  });
  if (!res.ok) {
    let message = res.statusText;
    try { message = ((await res.json()) as { error?: string }).error ?? message; } catch { /* not json */ }
    const error = new Error(message || 'Natural voice is temporarily unavailable.') as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  return res.blob();
}

function playBlob(blob: Blob, gen: number): Promise<void> {
  const el = htmlAudioEl();
  if (!el) return Promise.reject(new Error('no audio'));
  releaseObjectUrl();
  objectUrl = URL.createObjectURL(blob);
  el.muted = false;
  el.src = objectUrl;
  applyPlaybackRate(el);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      window.clearInterval(watch);
      el.onended = null;
      el.onerror = null;
      if (error) reject(error);
      else resolve();
    };
    el.onended = () => { finish(); };
    el.onerror = () => { finish(new Error('audio playback failed')); };
    const play = el.play();
    if (play && typeof play.then === 'function') play.catch((error) => { finish(error); });
    const watch = window.setInterval(() => {
      if (gen !== speakGen) {
        try { el.pause(); } catch { /* ignore */ }
        finish();
      }
    }, 200);
  });
}

async function speakWithKokoro(text: string, lang: string, hooks: SpeakHooks | undefined, gen: number, voice?: string | SpokenVoice): Promise<boolean> {
  const spoken = stripForSpeech(text);
  if (!spoken) { if (gen === speakGen) hooks?.onend?.(); return true; }
  const chunks = speechChunks(spoken);
  ttsAbort?.abort();
  const ac = new AbortController();
  ttsAbort = ac;
  try {
    let pending = fetchKokoroChunk(chunks[0], lang, ac.signal, voice);
    for (let i = 0; i < chunks.length; i++) {
      if (gen !== speakGen) return true;
      const blob = await pending;
      if (i + 1 < chunks.length) pending = fetchKokoroChunk(chunks[i + 1], lang, ac.signal, voice);
      if (gen === speakGen) setSpokenPlayback(typeof voice === 'object' && voice.provider === 'xai' ? 'xai' : 'kokoro');
      await playBlob(blob, gen);
    }
    if (gen === speakGen) {
      setSpokenPlayback('idle');
      hooks?.onend?.();
    }
    return true;
  } catch (error) {
    if (gen !== speakGen) return true;
    reportTtsError(error, typeof voice === 'object' && voice.provider === 'xai' ? 'speakWithXai' : 'speakWithKokoro');
    return false;
  } finally {
    if (ttsAbort === ac) ttsAbort = null;
  }
}

function speakWithDevice(text: string, lang: string, hooks: SpeakHooks | undefined, gen: number): boolean {
  if (gen === speakGen) setSpokenPlayback('device');
  if (hasNativeVoiceBridge() && nativeHandler()) {
    speakHooks = hooks ?? null;
    speakSettled = false;
    if (!postNative({ type: 'speak', text, lang, id: gen, rate: speechRate })) {
      if (gen === speakGen) { setSpokenPlayback('idle'); hooks?.onend?.(); }
      return false;
    }
    return true;
  }
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    if (gen === speakGen) setSpokenPlayback('idle');
    hooks?.onend?.();
    return false;
  }
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = lang;
  let settled = false;
  const finish = (ok: boolean) => {
    if (gen !== speakGen || settled) return;
    settled = true;
    setSpokenPlayback('idle');
    if (ok) hooks?.onend?.();
    else (hooks?.onerror ?? hooks?.onend)?.();
  };
  utterance.onend = () => finish(true);
  utterance.onerror = () => finish(false);
  withVoices((voices) => {
    if (gen !== speakGen || settled) return;
    applyBrowserVoice(utterance, lang, voices);
    if (hooks?.onend || hooks?.onerror) {
      const started = Date.now();
      const poll = window.setInterval(() => {
        if (settled || gen !== speakGen) { window.clearInterval(poll); return; }
        const elapsed = Date.now() - started;
        if (elapsed > 500 && !window.speechSynthesis.speaking && !window.speechSynthesis.pending) {
          window.clearInterval(poll);
          finish(true);
        } else if (elapsed > 120_000) {
          window.clearInterval(poll);
          window.speechSynthesis.cancel();
          finish(true);
        }
      }, 200);
    }
    window.speechSynthesis.speak(utterance);
    try { window.speechSynthesis.resume(); } catch { /* ignore */ }
  });
  return true;
}

/** Prime speech during a user gesture so later spoken replies and Kokoro audio work on iOS. */
export function unlockSpeech(): void {
  bindNativeBridge();
  unlockHtmlAudio();
  if (hasNativeVoiceBridge()) postNative({ type: 'warmup' });
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.resume();
    const warm = new SpeechSynthesisUtterance(' ');
    warm.volume = 0;
    warm.rate = 10;
    window.speechSynthesis.speak(warm);
  } catch { /* ignore */ }
}

export function stopSpeaking(): void {
  setSpokenPlayback('idle');
  speakGen += 1;
  speakHooks = null;
  speakSettled = true;
  stopHtmlAudio();
  if (hasNativeVoiceBridge()) postNative({ type: 'stopSpeak' });
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) window.speechSynthesis.cancel();
}

function finishSpeak(ok: boolean, gen?: number): void {
  if (gen !== undefined && gen !== speakGen) return;
  if (speakSettled) return;
  speakSettled = true;
  if (gen === undefined || gen === speakGen) setSpokenPlayback('idle');
  const hooks = speakHooks;
  speakHooks = null;
  if (ok) hooks?.onend?.();
  else (hooks?.onerror ?? hooks?.onend)?.();
}

/**
 * Speak a reply. `voice` is a Kokoro voice id, or a bot's SpokenVoice (see spokenVoiceFor) to use its provider:
 * xAI TTS through the app's server, then Kokoro, then the device voice as the very last resort.
 */
export function speakText(text: string, lang = 'en-US', hooks?: SpeakHooks, voice?: string | SpokenVoice): boolean {
  if (!text.trim()) {
    hooks?.onend?.();
    return false;
  }
  bindNativeBridge();
  unlockHtmlAudio();
  const gen = ++speakGen;
  stopHtmlAudio();
  // Kokoro is first everywhere, including WKWebView apps. The native bridge is fallback only.
  const preferred = getTtsEngine();
  if (preferred === 'kokoro' && typeof voice === 'object' && voice.provider === 'xai') {
    void speakWithKokoro(text, lang, hooks, gen, voice).then(async (ok) => {
      if (ok || gen !== speakGen) return;
      reportTtsError(new Error('xAI voice failed; falling back to Kokoro.'), 'fallback');
      const kokoroOk = await speakWithKokoro(text, lang, hooks, gen, voice.kokoroVoice);
      if (!kokoroOk && gen === speakGen) speakWithDevice(text, lang, hooks, gen);
    });
    return true;
  }
  if (preferred === 'kokoro') {
    void speakWithKokoro(text, lang, hooks, gen, typeof voice === 'object' ? voice.voice : voice).then((ok) => {
      if (spokenEngineAfterAttempt(preferred, ok) === 'device' && gen === speakGen) {
        reportTtsError(new Error('Natural voice failed; falling back to the device voice.'), 'fallback');
        speakWithDevice(text, lang, hooks, gen);
      }
    });
    return true;
  }
  return speakWithDevice(text, lang, hooks, gen);
}

// ---------- Streaming speech: sentences spoken in order while the reply is still being written ----------

/** Optional in-browser synthesizer (kokoro-js). Returns null when it isn't ready or can't speak this. */
export type BrowserSynth = (text: string, voice: string, lang: string) => Promise<Blob | null>;
let browserSynth: BrowserSynth | null = null;
export function setBrowserSynth(fn: BrowserSynth | null): void { browserSynth = fn; }

export interface SpeechQueue {
  push(text: string): void;
  /** No more sentences are coming; onend fires after the last one has played. */
  end(): void;
  /** Stop now (barge-in): drop everything queued. */
  cancel(): void;
  readonly started: boolean;
}

const QUEUE_PREFETCH = 2;
const ackCache = new Map<string, Blob>();

/**
 * Ordered sentence queue. Each sentence is synthesized as soon as it arrives (up to two ahead of playback)
 * and played strictly in order: in-browser Kokoro → the server's voice (/api/tts or xAI) → device voice.
 */
export function createSpeechQueue(voice: SpokenVoice, langFor: (text: string) => string, hooks: { onstart?: () => void; onend?: () => void; onfirstaudio?: (ms: number) => void } = {}): SpeechQueue {
  bindNativeBridge();
  unlockHtmlAudio();
  stopHtmlAudio();
  const gen = ++speakGen;
  const ac = new AbortController();
  ttsAbort = ac;
  const createdAt = Date.now();
  const items: { text: string; lang: string; audio: Promise<Blob | null> | null }[] = [];
  let playing = false;
  let ended = false;
  let cancelled = false;
  let started = false;
  let index = 0;
  const device = getTtsEngine() === 'device';

  const synth = async (text: string, lang: string): Promise<Blob | null> => {
    if (device) return null;
    const cacheKey = `${voice.provider}:${voice.voice}:${lang}:${text}`;
    const hit = ackCache.get(cacheKey);
    if (hit) return hit;
    const blob = await synthFresh(text, lang);
    // Short acknowledgements ("Sure, give me a second.") repeat a lot: keep them for an instant replay.
    if (blob && text.length <= 60) { ackCache.set(cacheKey, blob); if (ackCache.size > 24) ackCache.delete(ackCache.keys().next().value!); }
    return blob;
  };
  const synthFresh = async (text: string, lang: string): Promise<Blob | null> => {
    if (browserSynth && voice.provider === 'kokoro' && /^en/i.test(lang)) {
      try { const b = await browserSynth(text, voice.voice, lang); if (b) return b; } catch (e) { reportTtsError(e, 'browserKokoro'); }
    }
    try { return await fetchKokoroChunk(text, lang, ac.signal, voice); }
    catch (e) {
      if (ac.signal.aborted) return null;
      if (voice.provider === 'xai') {
        try { return await fetchKokoroChunk(text, lang, ac.signal, voice.kokoroVoice); } catch { /* device next */ }
      }
      reportTtsError(e, 'speechQueue');
      return null;
    }
  };
  const prefetch = () => {
    for (let i = index; i < Math.min(items.length, index + 1 + QUEUE_PREFETCH); i++) items[i].audio ??= synth(items[i].text, items[i].lang);
  };
  const live = () => !cancelled && gen === speakGen;
  const deviceSay = (text: string, lang: string) => new Promise<void>((resolve) => {
    const ok = speakWithDevice(text, lang, { onend: () => resolve(), onerror: () => resolve() }, gen);
    if (!ok) resolve();
  });
  const pump = async () => {
    if (playing) return;
    playing = true;
    try {
      while (live() && index < items.length) {
        prefetch();
        const item = items[index];
        const blob = await item.audio;
        if (!live()) return;
        if (!started) { started = true; hooks.onstart?.(); hooks.onfirstaudio?.(Date.now() - createdAt); }
        if (blob) { setSpokenPlayback(voice.provider === 'xai' ? 'xai' : 'kokoro'); try { await playBlob(blob, gen); } catch { await deviceSay(item.text, item.lang); } }
        else await deviceSay(item.text, item.lang);
        index++;
      }
      if (live() && ended && index >= items.length) { setSpokenPlayback('idle'); if (ttsAbort === ac) ttsAbort = null; hooks.onend?.(); }
    } finally { playing = false; }
  };
  return {
    get started() { return started; },
    push(text: string) {
      const t = text.trim();
      if (!t || cancelled || ended) return;
      items.push({ text: t, lang: langFor(t), audio: null });
      prefetch();
      void pump();
    },
    end() { if (ended) return; ended = true; void pump(); },
    cancel() { if (cancelled) return; cancelled = true; ac.abort(); if (gen === speakGen) stopSpeaking(); },
  };
}
