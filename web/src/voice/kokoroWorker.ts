/// <reference lib="webworker" />
// Runs Kokoro (kokoro-js) in the browser, off the main thread. WebGPU when present, otherwise WASM.
import { KokoroTTS, env } from 'kokoro-js';

type Msg = { type: 'load'; device: 'webgpu' | 'wasm' } | { type: 'speak'; id: number; text: string; voice: string; speed: number };

const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
let tts: KokoroTTS | null = null;
let loading: Promise<KokoroTTS> | null = null;

env.wasmPaths = `${self.location.origin}/ort/`;

function load(device: 'webgpu' | 'wasm'): Promise<KokoroTTS> {
  loading ??= KokoroTTS.from_pretrained(MODEL, { dtype: device === 'webgpu' ? 'fp32' : 'q8', device });
  return loading;
}

self.onmessage = async (e: MessageEvent<Msg>) => {
  const msg = e.data;
  if (msg.type === 'load') {
    const started = performance.now();
    try {
      tts = await load(msg.device);
      // Warm up the GPU shaders so the first real sentence is fast.
      await tts.generate('Hi.', { voice: 'af_heart' as never });
      self.postMessage({ type: 'ready', ms: Math.round(performance.now() - started) }); }
    catch (err) { loading = null; self.postMessage({ type: 'failed', error: String((err as Error)?.message ?? err) }); }
    return;
  }
  if (msg.type === 'speak') {
    try {
      if (!tts) throw new Error('not loaded');
      const voices = tts.voices as Record<string, unknown>;
      const voice = (msg.voice in voices ? msg.voice : 'af_heart') as keyof typeof voices;
      const started = performance.now();
      const audio = await tts.generate(msg.text, { voice: voice as never, speed: msg.speed });
      const blob = audio.toBlob();
      self.postMessage({ type: 'audio', id: msg.id, blob, ms: Math.round(performance.now() - started), seconds: audio.audio.length / audio.sampling_rate });
    } catch (err) {
      self.postMessage({ type: 'audio', id: msg.id, blob: null, error: String((err as Error)?.message ?? err) });
    }
  }
};
