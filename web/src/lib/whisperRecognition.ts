/**
 * Speech-recognition fallback for browsers and WebViews without Web Speech (Firefox, some WKWebViews):
 * records one utterance with MediaRecorder, ends it on ~0.9 s of silence, and transcribes it with Groq
 * Whisper through /api/stt/groq on the user's own free Groq account. Same shape as webkitSpeechRecognition,
 * so live talk and dictation use it unchanged.
 */
import type { BrowserSpeechRecognition } from './speech';
import { useCallPrefs } from './callPrefs';

const SILENCE_MS = 900;
const NO_SPEECH_MS = 9000;
const MAX_MS = 30_000;
const THRESHOLD = 0.035;

export function canUseWhisperFallback(): boolean {
  return typeof window !== 'undefined' && typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
}

function pickMime(): string {
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
    try { if (MediaRecorder.isTypeSupported(m)) return m; } catch { /* ignore */ }
  }
  return '';
}

export class WhisperRecognition implements BrowserSpeechRecognition {
  lang = 'en-US';
  continuous = false;
  interimResults = true;
  onresult: BrowserSpeechRecognition['onresult'] = null;
  onend: BrowserSpeechRecognition['onend'] = null;
  onerror: BrowserSpeechRecognition['onerror'] = null;
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private rec: MediaRecorder | null = null;
  private raf = 0;
  private aborted = false;
  private ended = false;

  start(): void {
    this.aborted = false;
    this.ended = false;
    void this.run();
  }

  stop(): void { this.finishRecording(); }

  abort(): void {
    this.aborted = true;
    this.finishRecording();
  }

  private emitEnd(): void {
    if (this.ended) return;
    this.ended = true;
    this.onend?.();
  }

  private cleanup(): void {
    cancelAnimationFrame(this.raf);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }

  private finishRecording(): void {
    const rec = this.rec;
    if (rec && rec.state !== 'inactive') { try { rec.stop(); } catch { /* ignore */ } }
    else if (!rec) { this.cleanup(); this.emitEnd(); }
  }

  private async run(): Promise<void> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      const name = (e as { name?: string }).name;
      this.onerror?.({ error: name === 'NotAllowedError' ? 'not-allowed' : 'audio-capture' });
      this.emitEnd();
      return;
    }
    if (this.aborted || this.ended) { this.cleanup(); this.emitEnd(); return; }
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new AC();
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 1024;
    this.ctx.createMediaStreamSource(this.stream).connect(analyser);
    const mime = pickMime();
    const rec = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    this.rec = rec;
    const chunks: Blob[] = [];
    let heard = false;
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      this.cleanup();
      this.rec = null;
      if (this.aborted || !heard) { if (!heard && !this.aborted) this.onerror?.({ error: 'no-speech' }); this.emitEnd(); return; }
      void this.transcribe(new Blob(chunks, { type: rec.mimeType || mime || 'audio/webm' }));
    };
    rec.start(250);
    const started = performance.now();
    let lastLoud = started;
    const buf = new Uint8Array(analyser.fftSize);
    const tick = () => {
      if (rec.state === 'inactive') return;
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / buf.length);
      const t = performance.now();
      if (rms > THRESHOLD) { heard = true; lastLoud = t; }
      if ((heard && t - lastLoud > SILENCE_MS) || (!heard && t - started > NO_SPEECH_MS) || t - started > MAX_MS) { try { rec.stop(); } catch { /* ignore */ } return; }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  private async transcribe(blob: Blob): Promise<void> {
    const fd = new FormData();
    const pick = useCallPrefs.getState().language;
    // Auto-detect: let Whisper pick the language; otherwise pin it.
    if (pick && pick !== 'auto') fd.append('language', pick.split('-')[0]);
    const ext = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
    fd.append('file', blob, `speech.${ext}`);
    try {
      const res = await fetch('/api/stt/groq', { method: 'POST', credentials: 'include', body: fd });
      const j = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
      if (!res.ok) throw new Error(j.error || 'Transcription failed');
      if (this.aborted) return;
      const text = (j.text ?? '').trim();
      this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: text } }] });
    } catch (e) {
      if (!this.aborted) this.onerror?.({ error: (e as Error).message || 'network' });
    } finally {
      this.emitEnd();
    }
  }
}
