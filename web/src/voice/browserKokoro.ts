// In-browser Kokoro: free, no server round trip. Used only where it is fast enough; otherwise the queue
// falls back to the server's Kokoro, then the device voice.
import { setBrowserSynth } from '../lib/speech';

type State = 'off' | 'loading' | 'ready' | 'failed';
let state: State = 'off';
let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, (b: Blob | null) => void>();
let slowStrikes = 0;

export function browserKokoroState(): State { return state; }

/**
 * WebGPU only, and never on iPhone/iPad or Android. Measured on a Mac M-series: WebGPU speaks ~3x faster than real
 * time; the WASM build (single-threaded without cross-origin isolation) was ~2.2x slower than real time, which
 * is slower than the server's Kokoro, so without WebGPU the server is used instead.
 */
export function browserKokoroDevice(nav: { userAgent?: string; maxTouchPoints?: number; gpu?: unknown } = typeof navigator === 'undefined' ? {} : navigator as never): 'webgpu' | null {
  const ua = nav.userAgent ?? '';
  if (/iPhone|iPad|iPod|Android/i.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1)) return null;
  return nav.gpu ? 'webgpu' : null;
}

/** Start downloading the model in the background (once). Until it's ready, speech uses the server. */
export function preloadBrowserKokoro(): void {
  if (state !== 'off' || typeof Worker === 'undefined') return;
  try { if (localStorage.getItem('assistant.browserKokoro') === 'off') return; } catch { /* private mode */ }
  const device = browserKokoroDevice();
  if (!device) return;
  state = 'loading';
  try {
    worker = new Worker(new URL('./kokoroWorker.ts', import.meta.url), { type: 'module' });
  } catch { state = 'failed'; return; }
  worker.onmessage = (e: MessageEvent) => {
    const m = e.data as { type: string; id?: number; blob?: Blob | null; ms?: number; seconds?: number };
    if (m.type === 'ready') { state = 'ready'; setBrowserSynth(synth); console.info(`[voice] browser Kokoro ready (${device}) in ${m.ms} ms`); return; }
    if (m.type === 'failed') { state = 'failed'; worker?.terminate(); worker = null; return; }
    if (m.type === 'audio' && m.id != null) {
      // Slower than real time twice: this machine can't keep up, use the server instead.
      if (m.blob && m.ms != null && m.seconds && m.ms > m.seconds * 1000 * 1.2) { if (++slowStrikes >= 2) disable(); }
      pending.get(m.id)?.(m.blob ?? null);
      pending.delete(m.id);
    }
  };
  worker.onerror = () => { disable(); };
  worker.postMessage({ type: 'load', device });
}

function disable(): void {
  state = 'failed';
  setBrowserSynth(null);
  worker?.terminate();
  worker = null;
  for (const r of pending.values()) r(null);
  pending.clear();
}

function synth(text: string, voice: string): Promise<Blob | null> {
  if (state !== 'ready' || !worker) return Promise.resolve(null);
  const id = nextId++;
  const w = worker;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve(null); }, 8000);
    pending.set(id, (b) => { clearTimeout(timer); resolve(b); });
    w.postMessage({ type: 'speak', id, text, voice, speed: 1 });
  });
}
