import type { AvatarColor, AvatarShape, Bot } from '@shared/types';
import { palette } from '../lib/colors';
import { Icon } from '../components/Icon';
import { SHAPES, type ShapeDef } from './shapes.gen';

/** Shapes without an exported SVG fall back to the closest silhouette we have. */
const FALLBACK: Partial<Record<AvatarShape, string>> = {
  bean: 'teardrop', squircle: 'square', capsule: 'tablet', cylinder: 'tablet', gem: 'hex', crystal: 'hex',
  shield: 'house', dome: 'house', arch: 'house', leaf: 'teardrop',
};

export function shapeDef(shape: AvatarShape | string): ShapeDef {
  return SHAPES[shape] ?? SHAPES[FALLBACK[shape as AvatarShape] ?? 'blob'] ?? SHAPES.blob;
}

/** Shapes offered in the Create New Bot picker, in the design's order (rows of 5/5/3). */
export const PICKER_SHAPES: AvatarShape[] = ['blob', 'cloud', 'square', 'sparkle', 'clover', 'heart', 'flower', 'teardrop', 'tablet', 'wedge', 'house', 'star', 'hex'];

export type AvatarMood = 'idle' | 'working' | 'waiting';

interface Props {
  shape: AvatarShape | string;
  color: AvatarColor | string;
  /** Slot size in px. The drawing overflows the slot by the design's 1.533x ratio. */
  size: number;
  star?: boolean;
  /** Selected-shape ring (white gap + gray outline following the silhouette). */
  ring?: boolean;
  className?: string;
  title?: string;
  /** Turn on the living animations (breathing + blinking; wobble while working). */
  animated?: boolean;
  mood?: AvatarMood;
  /** Stable string (the bot id) that staggers blink timing so bots don't blink in unison. */
  seed?: string;
}

const OVERDRAW = 55.2 / 36;

/** Every exported shape is one body subpath followed by its two eye holes. */
const PARTS = new Map<string, { body: string; eyes: string[] }>();
function partsOf(def: ShapeDef) {
  let p = PARTS.get(def.d);
  if (!p) {
    const subs = def.d.split(/(?=M)/).filter((x) => x.trim());
    p = { body: subs[0] ?? def.d, eyes: subs.slice(1) };
    PARTS.set(def.d, p);
  }
  return p;
}

/** Deterministic 0..1 value for a seed (FNV-1a). */
export function seedUnit(seed: string): number {
  let h = 0x811c9dc5;
  for (const ch of seed) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return (h % 1000) / 1000;
}

const LIGHT = new Set(['white', 'yellow']);

export function BotAvatar({ shape, color, size, star, ring, className, title, animated, mood, seed }: Props) {
  const def = shapeDef(shape);
  const draw = size * OVERDRAW;
  const off = (draw - size) / 2;
  const fill = palette(color).fill;
  const { body, eyes } = partsOf(def);
  // Stroke widths in viewBox units: viewBox width maps to `draw` px.
  const vbw = Number(def.viewBox.split(/\s+/)[2]);
  const px = vbw / draw;
  const light = LIGHT.has(String(color));
  const eyeFill = String(color) === 'white' ? '#1C1C1C' : '#FFFFFF';
  const u = seed ? seedUnit(seed) : 0;
  const style = { width: size, height: size, ['--avatar-blink-delay' as string]: `${(-u * 6).toFixed(2)}s`, ['--avatar-breathe-delay' as string]: `${(-u * 4).toFixed(2)}s` } as React.CSSProperties;
  const cls = ['bot-avatar', animated ? 'is-animated' : '', animated && mood ? `is-${mood}` : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <span className={cls} style={style} title={title} role="img" aria-label={title}>
      <svg width={draw} height={draw} viewBox={def.viewBox} style={{ position: 'absolute', left: -off, top: -off, overflow: 'visible' }} aria-hidden>
        {ring && <path d={def.outline} fill="#1C1C1C3D" stroke="#1C1C1C3D" strokeWidth={px * 2 * 3.4} strokeLinejoin="round" />}
        {ring && <path d={def.outline} fill="#FFFFFF" stroke="#FFFFFF" strokeWidth={px * 2 * 2.4} strokeLinejoin="round" />}
        <g className="bot-avatar__body">
          <path d={def.outline} fill="#FFFFFF" />
          <path d={body} fill={fill} stroke={light ? '#1C1C1C24' : undefined} strokeWidth={light ? px * 0.8 : undefined} />
          {eyes.map((e, i) => <path key={i} className="bot-avatar__eye" d={e} fill={eyeFill} />)}
        </g>
      </svg>
      {star && (
        <span className="bot-avatar__star" style={{ width: size * 0.2667, height: size * 0.2667 }}>
          <Icon name="star" size={size * 0.1333} color="#FFFFFF" />
        </span>
      )}
    </span>
  );
}

type AvatarBot = Pick<Bot, 'avatarShape' | 'avatarColor' | 'name'> & { id?: string; isPrimary?: boolean };

export function BotAvatarFor({ bot, size, star, className, animated, mood }: { bot: AvatarBot; size: number; star?: boolean; className?: string; animated?: boolean; mood?: AvatarMood }) {
  return <BotAvatar shape={bot.avatarShape} color={bot.avatarColor} size={size} star={star} className={className} title={bot.name} animated={animated} mood={mood} seed={bot.id ?? bot.name} />;
}

/** Mood for a bot from its live state. */
export function moodFor(live: { isRunning?: boolean; awaiting?: unknown; activity?: { kind?: string } | null } | undefined): AvatarMood {
  if (!live) return 'idle';
  if (!live.isRunning && (live.awaiting || live.activity?.kind === 'waiting_for_you')) return 'waiting';
  return live.isRunning ? 'working' : 'idle';
}
