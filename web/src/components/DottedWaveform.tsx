// Dotted call waveform for the floating call panel (Grok Bot style: a row of small red dots that swell
// with the voice). Adapted from open-source, permissively licensed code:
//  - ElevenLabs UI "LiveWaveform" (MIT) https://github.com/elevenlabs/ui/blob/main/apps/www/registry/elevenlabs-ui/ui/live-waveform.tsx
//    borrowed: DPR-aware canvas resize via ResizeObserver, the 3-sine "processing" idle wave with centre
//    weighting, and the faded left/right edges.
//  - LiveKit components-js agent bar visualizer (Apache-2.0)
//    https://github.com/livekit/components-js/blob/main/packages/shadcn/hooks/agents-ui/use-agent-audio-visualizer-bar.ts
//    borrowed: per-state dot sequences (connecting = sweep inward from both ends, thinking/listening =
//    centre dot pulses, speaking = every dot driven by level).
import { useEffect, useRef } from 'react';

export type WaveState = 'connecting' | 'listening' | 'thinking' | 'speaking' | 'muted';

export function DottedWaveform({ state, level, color = 'var(--bot-action, #ff2a39)', dots = 14, width = 96, height = 24 }: {
  state: WaveState;
  /** 0..1 live level (mic while listening, playback while speaking); a getter so it is read every frame. */
  level: () => number;
  color?: string;
  dots?: number;
  width?: number;
  height?: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    // Resolve CSS var colours once.
    const probe = document.createElement('span');
    probe.style.color = color;
    canvas.parentElement?.appendChild(probe);
    const rgb = getComputedStyle(probe).color;
    probe.remove();

    const pitch = width / dots;
    const r = 1.5; // 3px dots, 7px pitch at 14 dots / 96px, like the screenshot
    let t = 0;
    let smooth = 0;
    let raf = 0;
    const draw = () => {
      t += 1 / 60;
      const st = stateRef.current;
      smooth = smooth * 0.75 + Math.min(1, level()) * 0.25;
      ctx.clearRect(0, 0, width, height);
      const mid = (dots - 1) / 2;
      const step = Math.floor(t * 12);
      for (let i = 0; i < dots; i++) {
        const n = (i - mid) / mid; // -1..1
        const centre = 1 - Math.abs(n) * 0.4;
        // ElevenLabs processing wave
        const wave = (Math.sin(t * 1.5 * 3 + n * 3) * 0.25 + Math.sin(t * 0.8 * 3 - n * 2) * 0.2 + Math.cos(t * 2 * 3 + n) * 0.15);
        let amp = 0; // extra height in px
        let alpha = 0.42; // resting dots are the dim red in the screenshot (#7b2128 on #1d1d1d)
        if (st === 'speaking' || st === 'listening') {
          amp = Math.max(0, (0.25 + wave) * centre) * smooth * (height - 4);
          alpha = 0.42 + 0.58 * Math.min(1, smooth * 2 * centre);
        } else if (st === 'connecting') {
          const k = step % dots; // LiveKit sweep: lights i and dots-1-i
          if (i === k || i === dots - 1 - k) alpha = 1;
        } else if (st === 'thinking') {
          alpha = 0.42 + 0.4 * Math.max(0, (0.2 + wave) * centre);
        } else if (st === 'muted') {
          alpha = 0.25;
        }
        const x = pitch * i + pitch / 2;
        const h = r * 2 + amp;
        ctx.globalAlpha = alpha * (1 - Math.max(0, Math.abs(n) - 0.8) * 2.5); // faded edges
        ctx.fillStyle = rgb;
        ctx.beginPath();
        ctx.roundRect(x - r, height / 2 - h / 2, r * 2, h, r);
        ctx.fill();
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [color, dots, width, height, level]);

  return <canvas ref={ref} className="callpanel__wave" style={{ width, height }} aria-hidden />;
}
