import { create } from 'zustand';
import { api } from './api';
import { createSpeechQueue, hasNativeVoiceBridge, isLiveVoiceSupported, micErrorMessage, normalizeMicError, setSpeechRate, speechRecognitionConstructor, stopSpeaking, unlockSpeech, type BrowserSpeechRecognition, type SpeechQueue } from './speech';
import { ReplyFeeder, SentenceStream } from './sentenceStream';
import { startMicVad, type MicVad } from './vad';
import { preloadBrowserKokoro } from '../voice/browserKokoro';
import { detectLanguage, useCallPrefs } from './callPrefs';
import { spokenVoiceFor } from './ttsText';
import { LIVE_VOICE_UNSUPPORTED, nextLiveVoicePhase, spokenTranscript, type LiveVoiceEvent, type LiveVoicePhase } from './liveVoice';
import { sortedRows, useStore } from '../store';

export interface LiveTalkState {
  active: boolean;
  botId: string | null;
  phase: LiveVoicePhase;
  interim: string;
  error: string | null;
  needsGesture: boolean;
  /** Mic muted from the call panel: recognition stays off until unmuted. */
  muted: boolean;
  /** Last finished user turn and last spoken reply, for the call panel. */
  lastUser: string;
  lastReply: string;
  /** Language guessed in auto mode (BCP-47), or null before the first turn. */
  detectedLang: string | null;
  /** Time from the end of the user's turn to the first audio of the reply, for the last turn. */
  lastLatencyMs: number | null;
}

export const useLiveTalk = create<LiveTalkState>(() => ({
  active: false,
  botId: null,
  phase: 'idle',
  interim: '',
  error: null,
  needsGesture: false,
  muted: false,
  lastUser: '',
  lastReply: '',
  detectedLang: null,
  lastLatencyMs: null,
}));

setSpeechRate(useCallPrefs.getState().speed);
useCallPrefs.subscribe((p) => setSpeechRate(p.speed));

const RESTART_MS = 280;
const REPLY_GRACE_MS = 450;

let session = 0;
let recognition: BrowserSpeechRecognition | null = null;
let unsub: (() => void) | null = null;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let replyTimer: ReturnType<typeof setTimeout> | null = null;
let turnId = 0;
let queue: SpeechQueue | null = null;
let feeder: ReplyFeeder | null = null;
let vad: MicVad | null = null;
const END_OF_TURN_MS = 600;

function bumpSession(): number {
  session += 1;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (replyTimer) { clearTimeout(replyTimer); replyTimer = null; }
  return session;
}

function apply(event: LiveVoiceEvent, patch?: Partial<LiveTalkState>): void {
  useLiveTalk.setState((s) => ({ ...s, phase: nextLiveVoicePhase(s.phase, event), ...patch }));
}

function stopRecognition(): void {
  const rec = recognition;
  recognition = null;
  if (!rec) return;
  rec.onresult = null;
  rec.onend = null;
  rec.onerror = null;
  try { rec.stop(); } catch { /* already stopped */ }
}

function deviceLanguage(): string {
  return (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
}

/** Listening language: the manual pick, or in auto mode the last detected language, else the device's. */
function language(): string {
  const pick = useCallPrefs.getState().language;
  if (pick && pick !== 'auto') return pick;
  return useLiveTalk.getState().detectedLang ?? deviceLanguage();
}

/** Speaking language: the manual pick, or in auto mode a guess from the reply text itself. */
function replyLanguage(text: string): string {
  const pick = useCallPrefs.getState().language;
  if (pick && pick !== 'auto') return pick;
  const guess = detectLanguage(text);
  if (guess) useLiveTalk.setState({ detectedLang: guess });
  return guess ?? language();
}

function currentAfterSeq(botId: string): number {
  return sortedRows(useStore.getState().transcripts[botId]).reduce((max, row) => Math.max(max, row.seq), 0);
}

function startRecognition(): void {
  const st = useLiveTalk.getState();
  if (!st.active || st.phase !== 'listening' || st.muted) return;
  const Constructor = speechRecognitionConstructor();
  if (!Constructor) {
    useLiveTalk.setState({ active: false, phase: 'idle', error: LIVE_VOICE_UNSUPPORTED, needsGesture: false });
    return;
  }
  stopRecognition();
  const rec = new Constructor();
  const mySession = session;
  rec.lang = language();
  rec.continuous = false;
  rec.interimResults = true;
  rec.onresult = (event) => {
    if (session !== mySession) return;
    useLiveTalk.setState({ interim: spokenTranscript(event.results, 'all') });
  };
  rec.onerror = (event) => {
    if (session !== mySession) return;
    const code = normalizeMicError(event);
    // Transient: recognition ended without hearing speech, or we stopped it. Restart via onend.
    if (code === 'no-speech' || code === 'aborted' || code === 'no-match') return;
    const message = micErrorMessage(code);
    if (code === 'not-allowed' || code === 'denied' || code === 'service-not-allowed') {
      useLiveTalk.setState({ error: message, needsGesture: false });
      endLiveTalk({ keepError: true });
      return;
    }
    useLiveTalk.setState({ error: message || null, needsGesture: code === 'audio-capture' || code === 'not-available' });
    if (code === 'audio-capture' || code === 'not-available') {
      // These usually need a user tap (or a settings change) before retrying.
      return;
    }
  };
  rec.onend = () => {
    if (session !== mySession) return;
    recognition = null;
    const current = useLiveTalk.getState();
    if (!current.active || current.phase !== 'listening') return;
    const text = current.interim.trim();
    if (text) { void sendHeard(text); return; }
    scheduleListen();
  };
  recognition = rec;
  try {
    rec.start();
    useLiveTalk.setState({ needsGesture: false, error: currentErrorToKeep() });
  } catch {
    useLiveTalk.setState({ needsGesture: true });
  }
}

function currentErrorToKeep(): string | null {
  const error = useLiveTalk.getState().error;
  if (!error) return null;
  if (error === LIVE_VOICE_UNSUPPORTED || error.startsWith('Allow the microphone') || error.startsWith("I didn't hear") || error.startsWith('The microphone') || error.startsWith('Speech recognition')) return error;
  // Drop transient send errors once listening resumes.
  return null;
}

function scheduleListen(): void {
  if (restartTimer) clearTimeout(restartTimer);
  const mySession = session;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (session !== mySession) return;
    const st = useLiveTalk.getState();
    if (!st.active || st.phase !== 'listening') return;
    startRecognition();
  }, RESTART_MS);
}

async function sendHeard(text: string): Promise<void> {
  const { botId } = useLiveTalk.getState();
  if (!botId) return;
  stopRecognition();
  const turn = ++turnId;
  const auto = useCallPrefs.getState().language === 'auto';
  const guess = auto ? detectLanguage(text) : null;
  apply('heard', { interim: text, lastUser: text, error: null, needsGesture: false, ...(guess ? { detectedLang: guess } : {}) });
  const mySession = session;
  // The bot's saved voice and provider, read now, so a settings change applies to this reply.
  const voice = spokenVoiceFor(useStore.getState().bots.find((b) => b.id === botId));
  let spoken = '';
  queue?.cancel();
  queue = createSpeechQueue(voice, replyLanguage, {
    onfirstaudio: (ms) => { if (turn === turnId) useLiveTalk.setState({ lastLatencyMs: ms }); },
    onstart: () => { if (turn !== turnId || session !== mySession) return; vad?.setBotTalking(true); apply('reply-ready', { interim: '', error: null }); },
    onend: () => {
      if (turn !== turnId || session !== mySession || !useLiveTalk.getState().active) return;
      vad?.setBotTalking(false);
      apply(useLiveTalk.getState().phase === 'thinking' ? 'reply-empty' : 'spoken', { interim: '' });
      scheduleListen();
    },
  });
  const say = (sentences: string[]) => {
    for (const s of sentences) { spoken = `${spoken} ${s}`.trim(); queue?.push(s); }
    if (sentences.length) useLiveTalk.setState({ lastReply: spoken });
  };
  // 1. Quick spoken reply from a fast free model (no tools). Real work goes to the main agent below.
  if (useCallPrefs.getState().fast) {
    const fast = await talkFast(botId, text);
    if (turn !== turnId || session !== mySession) return;
    if (fast && !fast.handoff && fast.say) {
      const s = new SentenceStream();
      say([...s.feed(fast.say), ...s.finish()]);
      queue.end();
      return;
    }
    if (fast?.say) say([fast.say]); // short "On it" while the main agent works
  }
  // 2. The main agent gets the user's own words as a normal message, so the action gate applies in full.
  try {
    const before = currentAfterSeq(botId);
    const { row } = await api.send(botId, text);
    if (turn !== turnId || session !== mySession) return;
    feeder = new ReplyFeeder(row?.seq ?? before, true);
    pumpReply();
  } catch (e) {
    if (turn !== turnId) return;
    queue.cancel();
    apply('reply-empty', { error: (e as Error).message || 'Message failed to send', interim: '' });
    scheduleListen();
  }
}

/** Push newly streamed sentences into the speech queue; end the queue once the job is finished. */
function pumpReply(): void {
  const st = useLiveTalk.getState();
  if (!st.active || !st.botId || !feeder || !queue) return;
  const rows = sortedRows(useStore.getState().transcripts[st.botId]);
  const running = !!useStore.getState().live[st.botId]?.isRunning;
  const { sentences, done } = feeder.update(rows, running);
  for (const s of sentences) { queue.push(s); useLiveTalk.setState({ lastReply: `${useLiveTalk.getState().lastReply} ${s}`.trim() }); }
  if (!done) { if (replyTimer) { clearTimeout(replyTimer); replyTimer = null; } return; }
  if (replyTimer) return;
  const myFeeder = feeder;
  // A short grace period: the final message row can land just after the job stops.
  replyTimer = setTimeout(() => {
    replyTimer = null;
    if (feeder !== myFeeder || !queue) return;
    const again = myFeeder.update(sortedRows(useStore.getState().transcripts[st.botId!]), !!useStore.getState().live[st.botId!]?.isRunning);
    for (const s of again.sentences) queue.push(s);
    if (!again.done) return;
    feeder = null;
    queue.end();
  }, REPLY_GRACE_MS);
}

async function talkFast(botId: string, text: string): Promise<{ handoff: boolean; say: string } | null> {
  try {
    const res = await fetch('/api/talk/fast', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ botId, text }), signal: AbortSignal.timeout(7000) });
    if (!res.ok) return null;
    return (await res.json()) as { handoff: boolean; say: string };
  } catch { return null; }
}

/** The user started talking over the bot: stop the voice now and listen. The agent's work itself continues. */
export function bargeIn(): void {
  const st = useLiveTalk.getState();
  if (!st.active || st.muted) return;
  if (st.phase !== 'speaking') return;
  turnId++;
  feeder = null;
  queue?.cancel();
  queue = null;
  vad?.setBotTalking(false);
  apply('interrupt', { needsGesture: false, interim: '', error: null });
  startRecognition();
}

/** ~600 ms of silence after speech: end the turn now instead of waiting for the browser's own timeout. */
function endOfTurn(): void {
  const st = useLiveTalk.getState();
  if (!st.active || st.muted || st.phase !== 'listening' || !recognition) return;
  const rec = recognition;
  // Give recognition a moment to deliver words if they lag behind the audio.
  setTimeout(() => {
    if (recognition !== rec || !useLiveTalk.getState().interim.trim()) return;
    try { rec.stop(); } catch { /* onend still fires */ }
  }, 150);
}

function watchBot(botId: string): void {
  unsub?.();
  unsub = useStore.subscribe(() => {
    const st = useLiveTalk.getState();
    if (!st.active || st.botId !== botId || !feeder) return;
    pumpReply();
  });
}

async function startVad(mySession: number): Promise<void> {
  vad?.stop();
  vad = null;
  if (!vadSupported()) return;
  const v = await startMicVad({ start: () => bargeIn(), end: () => endOfTurn() }, { silenceMs: END_OF_TURN_MS });
  if (session !== mySession || !useLiveTalk.getState().active) { v?.stop(); return; }
  vad = v;
}

/** Barge-in needs a mic stream next to speech recognition. iOS and the native app wrappers don't allow both. */
function vadSupported(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (hasNativeVoiceBridge()) return false;
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1)) return false;
  return !!navigator.mediaDevices?.getUserMedia;
}

export function startLiveTalk(botId: string): boolean {
  if (!isLiveVoiceSupported()) {
    useLiveTalk.setState({ active: false, botId, phase: 'idle', interim: '', needsGesture: false, error: LIVE_VOICE_UNSUPPORTED });
    return false;
  }
  bumpSession();
  stopSpeaking();
  stopRecognition();
  turnId++;
  feeder = null;
  queue?.cancel();
  queue = null;
  unlockSpeech();
  setSpeechRate(useCallPrefs.getState().speed);
  useLiveTalk.setState({ active: true, botId, phase: 'listening', interim: '', error: null, needsGesture: false, muted: false, lastUser: '', lastReply: '' });
  watchBot(botId);
  startRecognition();
  void startVad(session);
  preloadBrowserKokoro();
  return true;
}

export function endLiveTalk(opts?: { keepError?: boolean }): void {
  bumpSession();
  turnId++;
  feeder = null;
  queue?.cancel();
  queue = null;
  vad?.stop();
  vad = null;
  stopRecognition();
  stopSpeaking();
  unsub?.();
  unsub = null;
  const error = opts?.keepError ? useLiveTalk.getState().error : null;
  useLiveTalk.setState({ active: false, botId: opts?.keepError ? useLiveTalk.getState().botId : null, phase: 'idle', interim: '', error, needsGesture: false, muted: false });
}

/** User tap on the bar: interrupt speech or resume listening after iOS blocks auto-restart. */
export function interruptOrContinueLiveTalk(): void {
  const st = useLiveTalk.getState();
  if (!st.active) return;
  if (st.phase !== 'speaking' && !st.needsGesture) return;
  if (st.phase === 'speaking') { turnId++; feeder = null; queue?.cancel(); queue = null; vad?.setBotTalking(false); }
  stopSpeaking();
  if (st.phase === 'speaking') apply('interrupt', { needsGesture: false, interim: '', error: null });
  else useLiveTalk.setState({ needsGesture: false, error: null });
  startRecognition();
}

export function dismissLiveTalkError(): void {
  if (useLiveTalk.getState().active) useLiveTalk.setState({ error: null });
  else useLiveTalk.setState({ error: null, botId: null });
}

/** Mic button in the call panel. Muting stops listening; replies already on the way still play. */
export function toggleLiveTalkMute(): void {
  const st = useLiveTalk.getState();
  if (!st.active) return;
  if (!st.muted) {
    useLiveTalk.setState({ muted: true, interim: st.phase === 'listening' ? '' : st.interim });
    if (st.phase === 'listening') stopRecognition();
    return;
  }
  useLiveTalk.setState({ muted: false, needsGesture: false });
  if (st.phase === 'listening') startRecognition();
}

/** Restart listening right away, e.g. after the language changed mid-call. */
export function restartLiveTalkListening(): void {
  const st = useLiveTalk.getState();
  if (!st.active || st.phase !== 'listening' || st.muted) return;
  stopRecognition();
  startRecognition();
}
