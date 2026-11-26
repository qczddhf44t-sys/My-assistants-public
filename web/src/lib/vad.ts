// Voice activity detection for barge-in and end-of-turn. Energy-based with an adaptive noise floor, run on an
// echo-cancelled microphone stream, so the bot's own voice from the speakers is mostly removed before it is
// measured. No model download, works in every browser with getUserMedia. The detector itself is pure.

export interface VadOptions {
  /** Silence after speech that ends the turn. */
  silenceMs?: number;
  /** Sustained loudness needed to count as speech (longer while the bot is talking, to ignore echo). */
  minSpeechMs?: number;
  bargeInSpeechMs?: number;
}

export type VadEvent = 'speech-start' | 'speech-end' | null;

export class EnergyVad {
  private floor = 0.004;
  private speaking = false;
  private aboveSince: number | null = null;
  private lastLoud = 0;
  readonly silenceMs: number;
  readonly minSpeechMs: number;
  readonly bargeInSpeechMs: number;
  constructor(o: VadOptions = {}) {
    this.silenceMs = o.silenceMs ?? 600;
    this.minSpeechMs = o.minSpeechMs ?? 120;
    this.bargeInSpeechMs = o.bargeInSpeechMs ?? 220;
  }
  get isSpeaking() { return this.speaking; }
  /** Feed one RMS reading (0..1) at time `t` ms. `botTalking` raises the bar against residual echo. */
  push(rms: number, t: number, botTalking = false): VadEvent {
    const threshold = Math.max(this.floor * (botTalking ? 4.5 : 3), botTalking ? 0.03 : 0.012);
    const loud = rms > threshold;
    if (!this.speaking && !loud) this.floor = this.floor * 0.97 + Math.min(rms, 0.05) * 0.03; // track room noise
    if (loud) {
      this.lastLoud = t;
      if (!this.speaking) {
        this.aboveSince ??= t;
        if (t - this.aboveSince >= (botTalking ? this.bargeInSpeechMs : this.minSpeechMs)) { this.speaking = true; this.aboveSince = null; return 'speech-start'; }
      }
      return null;
    }
    this.aboveSince = null;
    if (this.speaking && t - this.lastLoud >= this.silenceMs) { this.speaking = false; return 'speech-end'; }
    return null;
  }
}

export interface MicVad { stop(): void; setBotTalking(on: boolean): void }

/** Open an echo-cancelled mic and report speech start/end. Resolves null if the mic or audio isn't available. */
export async function startMicVad(on: { start: () => void; end: () => void }, opts?: VadOptions): Promise<MicVad | null> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return null;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  } catch { return null; }
  const Ctx: typeof AudioContext | undefined = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) { stream.getTracks().forEach((t) => t.stop()); return null; }
  const ctx = new Ctx();
  void ctx.resume().catch(() => {});
  const src = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  src.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  const vad = new EnergyVad(opts);
  let botTalking = false;
  const timer = window.setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const ev = vad.push(Math.sqrt(sum / buf.length), performance.now(), botTalking);
    if (ev === 'speech-start') on.start();
    else if (ev === 'speech-end') on.end();
  }, 30);
  return {
    setBotTalking(v: boolean) { botTalking = v; },
    stop() {
      window.clearInterval(timer);
      try { src.disconnect(); } catch { /* ignore */ }
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close().catch(() => {});
    },
  };
}
