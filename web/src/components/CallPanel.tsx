/*
 * Floating voice-call panel, a pixel copy of Grok Bot's call card (sizes in ~/.assistant-credentials SPEC).
 * Dotted waveform: ./DottedWaveform.tsx (adapted from ElevenLabs UI live-waveform, MIT, and LiveKit
 * components-js agent bar visualizer, Apache-2.0; credits inside). Mic level via an AnalyserNode on a
 * requestAnimationFrame loop, the pattern used by openai-realtime-console (MIT) and pipecat voice-ui-kit
 * (BSD-2-Clause). Control layout follows LiveKit agent-control-bar / pipecat ControlBar.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Bot } from '@shared/types';
import { endLiveTalk, interruptOrContinueLiveTalk, restartLiveTalkListening, toggleLiveTalkMute, useLiveTalk } from '../lib/liveTalk';
import { CALL_LANGUAGES, CALL_SPEEDS, languageName, setCallPrefs, useCallPrefs } from '../lib/callPrefs';
import { getTtsEngine, hasNativeVoiceBridge } from '../lib/speech';
import { KOKORO_VOICE_CHOICES, spokenVoiceFor } from '../lib/ttsText';
import { saveBotVoice, useVoiceProviderStatus, voiceChoicesFor, voicePatch } from '../lib/voiceProviders';
import { sortedRows, useStore } from '../store';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { botVars } from '../lib/colors';
import { DottedWaveform, type WaveState } from './DottedWaveform';

const MARGIN = 8;

/* ---------- glyphs ---------- */
const Gear = () => (
  <svg viewBox="0 0 24 24" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 8.96 4.6 1.7 1.7 0 0 0 10 3.04V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9c.26.6.85 1 1.51 1.03H21a2 2 0 1 1 0 4h-.09A1.7 1.7 0 0 0 19.4 15Z" />
  </svg>
);
const Bubble = () => (
  <svg viewBox="0 0 24 24" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
    <path d="M12 3.5c-4.97 0-9 3.36-9 7.5 0 2.1 1.04 4 2.72 5.37L5 20.5l4.3-2.04c.86.2 1.76.3 2.7.3 4.97 0 9-3.36 9-7.5s-4.03-7.76-9-7.76Z" />
    <circle cx="8" cy="11.2" r="1.05" fill="currentColor" stroke="none" />
    <circle cx="12" cy="11.2" r="1.05" fill="currentColor" stroke="none" />
    <circle cx="16" cy="11.2" r="1.05" fill="currentColor" stroke="none" />
  </svg>
);
const Mic = ({ off }: { off?: boolean }) => (
  <svg viewBox="0 0 24 24" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="2.8" width="6" height="11.5" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
    {off && <path d="M4 3.5 20 20" />}
  </svg>
);
const PhoneDown = () => (
  <svg viewBox="0 0 24 24" aria-hidden>
    <path fill="currentColor" d="M12 8.6c-3 0-5.85.62-8.3 1.86-.86.43-1.4 1.32-1.4 2.28v2.15c0 1.02.9 1.8 1.9 1.65l3.18-.48c.8-.12 1.4-.8 1.4-1.6v-1.83a12.4 12.4 0 0 1 6.44 0v1.83c0 .8.6 1.48 1.4 1.6l3.18.48c1 .15 1.9-.63 1.9-1.65v-2.15c0-.96-.54-1.85-1.4-2.28C17.85 9.22 15 8.6 12 8.6Z" />
  </svg>
);

/* ---------- mic level (desktop browsers only; native bridges own the mic) ---------- */
function isAppleTouch(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function useMicLevel(enabled: boolean): React.MutableRefObject<number> {
  const level = useRef(0);
  useEffect(() => {
    level.current = 0;
    if (!enabled || hasNativeVoiceBridge() || isAppleTouch() || !navigator.mediaDevices?.getUserMedia) return;
    let stopped = false;
    let raf = 0;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    void navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).then((s) => {
      if (stopped) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s;
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new AC();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.6;
      ctx.createMediaStreamSource(s).connect(analyser);
      const buf = new Uint8Array(analyser.fftSize);
      const tick = () => {
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
        level.current = Math.min(1, Math.sqrt(sum / buf.length) * 4.5);
        raf = requestAnimationFrame(tick);
      };
      tick();
    }).catch(() => { /* no level: the waveform falls back to the synthetic animation */ });
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
      void ctx?.close().catch(() => undefined);
      level.current = 0;
    };
  }, [enabled]);
  return level;
}

/* ---------- drag + persisted position ---------- */
function safeTop(): number {
  if (typeof document === 'undefined') return 0;
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:0;left:0;visibility:hidden;padding-top:env(safe-area-inset-top);';
  document.body.appendChild(probe);
  const v = parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return v;
}

function clampPos(x: number, y: number, w: number, h: number): { x: number; y: number } {
  const vw = window.visualViewport?.width ?? window.innerWidth;
  const vh = window.visualViewport?.height ?? window.innerHeight;
  const top = MARGIN + safeTop();
  return {
    x: Math.round(Math.min(Math.max(MARGIN, x), Math.max(MARGIN, vw - w - MARGIN))),
    y: Math.round(Math.min(Math.max(top, y), Math.max(top, vh - h - MARGIN))),
  };
}

function useDrag(cardRef: React.RefObject<HTMLDivElement>) {
  const saved = useCallPrefs((s) => s.pos);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const posRef = useRef(pos);
  posRef.current = pos;

  const place = (want: { x: number; y: number } | null) => {
    const el = cardRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.visualViewport?.height ?? window.innerHeight;
    const base = want ?? { x: (vw - width) / 2, y: vh - height - (vw < 700 ? 150 : 140) };
    setPos(clampPos(base.x, base.y, width, height));
  };

  useLayoutEffect(() => { place(saved); }, []);

  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const keep = () => place(posRef.current);
    const ro = new ResizeObserver(keep);
    ro.observe(el);
    window.addEventListener('resize', keep);
    window.visualViewport?.addEventListener('resize', keep);
    return () => { ro.disconnect(); window.removeEventListener('resize', keep); window.visualViewport?.removeEventListener('resize', keep); };
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest('button, select, input, textarea, a, .cpanel__settings, .cpanel__log')) return;
    const el = cardRef.current;
    const start = posRef.current;
    if (!el || !start) return;
    const ox = e.clientX - start.x;
    const oy = e.clientY - start.y;
    const { width, height } = el.getBoundingClientRect();
    el.setPointerCapture(e.pointerId);
    el.classList.add('is-dragging');
    let last = start;
    const move = (ev: PointerEvent) => { last = clampPos(ev.clientX - ox, ev.clientY - oy, width, height); setPos(last); };
    const up = () => {
      el.classList.remove('is-dragging');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setCallPrefs({ pos: last });
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    e.preventDefault();
  };

  return { pos, onPointerDown };
}

/* ---------- natural-voice availability (decides whether the voice picker appears) ---------- */
let kokoroCheck: Promise<boolean> | null = null;
function useNaturalVoices(): boolean {
  const [ok, setOk] = useState(false);
  useEffect(() => {
    if (getTtsEngine() !== 'kokoro') return;
    kokoroCheck ??= fetch('/api/tts/status', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : { available: false }))
      .then((j: { available?: boolean }) => !!j.available)
      .catch(() => false);
    let live = true;
    void kokoroCheck.then((v) => { if (live) setOk(v); });
    return () => { live = false; };
  }, []);
  return ok;
}

/* ---------- panel ---------- */
export function CallPanel({ bot }: { bot: Bot }) {
  const talk = useLiveTalk();
  const prefs = useCallPrefs();
  const cardRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const { pos, onPointerDown } = useDrag(cardRef);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const natural = useNaturalVoices();
  // 0 = desktop card, 1 = phone (shorter dots), 2 = very narrow (no dots).
  const narrowOf = () => (typeof window === 'undefined' ? 0 : window.innerWidth <= 350 ? 2 : window.innerWidth <= 430 ? 1 : 0);
  const [narrow, setNarrow] = useState(narrowOf);
  useEffect(() => { const on = () => setNarrow(narrowOf()); window.addEventListener('resize', on); return () => window.removeEventListener('resize', on); }, []);
  const micLevel = useMicLevel(talk.active && !talk.muted && talk.phase === 'listening');
  const transcript = useStore((s) => s.transcripts[bot.id]);
  // Level getter read every frame: real mic level when we have one, word pulses otherwise, a speech envelope while speaking.
  const levelState = useRef({ phase: 'idle', bump: 0, words: 0 });
  levelState.current.phase = talk.phase;
  const words = talk.interim.split(/\s+/).filter(Boolean).length;
  if (words > levelState.current.words) levelState.current.bump = 1;
  levelState.current.words = words;
  const levelFn = useMemo(() => () => {
    const st = levelState.current;
    st.bump *= 0.93;
    if (st.phase === 'speaking') { const t = performance.now() / 1000; return 0.45 + 0.4 * Math.abs(Math.sin(t * 7.3) * Math.sin(t * 2.9 + 1)); }
    if (st.phase === 'listening') return Math.max(micLevel.current, st.bump * 0.6);
    return 0;
  }, [micLevel]);

  const history = useMemo(() => sortedRows(transcript).flatMap((r) => {
    const b = r.body as { type: string; role?: string; text?: string };
    const text = (b.text ?? '').trim();
    if (b.type !== 'message' || (b.role !== 'user' && b.role !== 'assistant') || !text) return [];
    return [{ id: r.seq, role: b.role as 'user' | 'assistant', text }];
  }).slice(-12), [transcript]);

  useLayoutEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [showLog, history.length, talk.interim, talk.lastReply]);

  useEffect(() => {
    if (!settingsOpen) return;
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') setSettingsOpen(false); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [settingsOpen]);

  const phase = talk.phase;
  const userText = talk.interim || (phase === 'listening' ? '' : talk.lastUser);
  const replyText = phase === 'speaking' || (phase === 'listening' && !talk.interim) ? talk.lastReply : '';
  const status = talk.error ? talk.error
    : talk.needsGesture ? 'Tap the card to keep talking'
    : talk.muted ? 'Muted'
    : phase === 'thinking' ? 'Thinking…'
    : phase === 'speaking' ? 'Speaking — tap to interrupt'
    : 'Listening';
  const detected = prefs.language === 'auto' ? (talk.detectedLang ?? (typeof navigator !== 'undefined' ? navigator.language : 'en-US')) : prefs.language;
  const waveState: WaveState = talk.muted && phase === 'listening' ? 'muted' : phase === 'idle' ? 'connecting' : phase;
  const voicePicker = natural && KOKORO_VOICE_CHOICES.length > 1;
  // One source of truth: the gear changes the bot's saved voice (same as Bot settings), used from the next reply.
  const liveBot = useStore((s) => s.bots.find((b) => b.id === bot.id)) ?? bot;
  const providerStatus = useVoiceProviderStatus();
  const sv = spokenVoiceFor(liveBot);
  const liveVoice = sv.voice;
  const gearVoices = voiceChoicesFor(sv.provider, providerStatus.xaiVoices);
  const changeVoice = async (voice: string) => { try { await saveBotVoice(liveBot, voicePatch(sv.provider, voice), false); } catch { /* reverted */ } };

  const typeInstead = () => {
    if (!talk.muted) toggleLiveTalkMute();
    const box = document.querySelector<HTMLTextAreaElement>('.composer textarea');
    box?.focus();
  };

  const onCardClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, select, input, .cpanel__settings, .cpanel__log')) return;
    if (phase === 'speaking' || talk.needsGesture) interruptOrContinueLiveTalk();
  };

  const card = (
    <div
      ref={cardRef}
      className={`cpanel is-${phase}${talk.muted ? ' is-muted' : ''}${showLog ? ' has-log' : ''}`}
      style={{ ...botVars(bot.avatarColor), ...(pos ? { left: pos.x, top: pos.y } : { visibility: 'hidden' }) }}
      role="dialog"
      aria-label={`Voice call with ${bot.name}`}
      onPointerDown={onPointerDown}
      onClick={onCardClick}
    >
      <div className="cpanel__top">
        <div className="cpanel__left">
          <span className={`cpanel__mascot is-${phase}`} aria-hidden><BotAvatarFor bot={bot} size={44} /></span>
          {narrow < 2 && <DottedWaveform state={waveState} level={levelFn} width={narrow ? 56 : 96} dots={narrow ? 8 : 14} />}
          <span className="cpanel__sr" aria-live="polite">{status}</span>
        </div>
        <div className="cpanel__buttons">
          <button type="button" className={`cpanel__btn${settingsOpen ? ' is-on' : ''}`} onClick={() => setSettingsOpen((v) => !v)} aria-expanded={settingsOpen} aria-label="Call settings" title="Settings"><Gear /></button>
          <button type="button" className={`cpanel__btn${showLog ? ' is-on' : ''}`} onClick={() => setShowLog((v) => !v)} aria-pressed={showLog} aria-label={showLog ? 'Hide conversation' : 'Show conversation'} title={showLog ? 'Hide conversation' : 'Conversation'}><Bubble /></button>
          <button type="button" className={`cpanel__btn${talk.muted ? ' is-muted' : ''}`} onClick={toggleLiveTalkMute} aria-pressed={talk.muted} aria-label={talk.muted ? 'Unmute' : 'Mute'} title={talk.muted ? 'Unmute' : 'Mute'}><Mic off={talk.muted} /></button>
          <button type="button" className="cpanel__btn cpanel__btn--end" onClick={() => endLiveTalk()} aria-label="End call" title="End call"><PhoneDown /></button>
        </div>
      </div>
      <div className="cpanel__divider" />
      <div className="cpanel__body">
        {(talk.error || talk.needsGesture) && <div className="cpanel__note" role="status">{status}</div>}
        {showLog ? (
          <div className="cpanel__log" ref={logRef}>
            {history.map((m) => (
              <div key={m.id} className={`cpanel__msg is-${m.role}`}>{m.text}</div>
            ))}
            {talk.interim && <div className="cpanel__msg is-user is-partial">{talk.interim}</div>}
            {!history.length && !talk.interim && <div className="cpanel__empty">No messages yet. Say something to {bot.name}.</div>}
            <button type="button" className="cpanel__type" onClick={typeInstead}>Type instead</button>
          </div>
        ) : (
          <>
            {replyText && <div className="cpanel__reply">{replyText}</div>}
            <div className={`cpanel__said${userText ? '' : ' is-empty'}${talk.interim ? ' is-partial' : ''}`}>
              {userText || (talk.muted ? 'You’re muted' : `Say something to ${bot.name}…`)}
            </div>
          </>
        )}
      </div>

      {settingsOpen && (
        <div className="cpanel__settings" role="group" aria-label="Call settings">
          <div className="cpanel__setting">
            <span className="cpanel__label">Speaking speed</span>
            <div className="cpanel__seg" role="radiogroup" aria-label="Speaking speed">
              {CALL_SPEEDS.map((s) => (
                <button key={s} type="button" role="radio" aria-checked={prefs.speed === s} className={prefs.speed === s ? 'is-on' : ''} onClick={() => setCallPrefs({ speed: s })}>{s}×</button>
              ))}
            </div>
          </div>
          {voicePicker && (
            <label className="cpanel__setting">
              <span className="cpanel__label">Voice</span>
              <select value={liveVoice} onChange={(e) => void changeVoice(e.target.value)} aria-label="Voice">
                {(gearVoices.some((v) => v.id === liveVoice) ? gearVoices : [{ id: liveVoice, label: liveVoice }, ...gearVoices]).map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
              </select>
            </label>
          )}
          <label className="cpanel__setting">
            <span className="cpanel__label">Language</span>
            <select value={prefs.language} onChange={(e) => { setCallPrefs({ language: e.target.value }); if (e.target.value !== 'auto') useLiveTalk.setState({ detectedLang: null }); restartLiveTalkListening(); }} aria-label="Language">
              <option value="auto">Auto-detect{prefs.language === 'auto' ? ` (${languageName(detected)})` : ''}</option>
              {CALL_LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
            </select>
          </label>
          <label className="cpanel__setting cpanel__setting--toggle">
            <span className="cpanel__label">Quick replies</span>
            <input type="checkbox" checked={prefs.fast} onChange={(e) => setCallPrefs({ fast: e.target.checked })} aria-label="Quick replies" />
          </label>
          {talk.lastLatencyMs != null && <p className="cpanel__hint">First word in {(talk.lastLatencyMs / 1000).toFixed(1)} s</p>}
        </div>
      )}
    </div>
  );

  return createPortal(card, document.body);
}
