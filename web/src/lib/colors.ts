import { AVATAR_FILLS } from '@shared/avatar-colors';
import type { AvatarColor } from '@shared/types';

/**
 * Bot colors. `fill` is the avatar/swatch color, `bubble` the user message bubble, `action` the
 * accent for toggles and the send button, and `hover` its hover state.
 */
export interface BotPalette { fill: string; bubble: string; action: string; hover: string }

export const BOT_COLORS: Record<AvatarColor, BotPalette> = {
  // Black follows the theme (ink on light, light ink on dark), so it uses tokens instead of hex.
  black: { fill: AVATAR_FILLS.black, bubble: 'var(--color-bubble-user)', action: 'var(--color-primary)', hover: 'var(--color-bg-primary-hover)' },
  brown: { fill: AVATAR_FILLS.brown, bubble: '#86592E', action: '#9D6937', hover: '#86592E' },
  red: { fill: AVATAR_FILLS.red, bubble: '#C82532', action: '#E72E3B', hover: '#C82532' },
  orange: { fill: AVATAR_FILLS.orange, bubble: '#D2550A', action: '#EE620D', hover: '#D2550A' },
  yellow: { fill: AVATAR_FILLS.yellow, bubble: '#C2730B', action: '#DA830E', hover: '#C2730B' },
  green: { fill: AVATAR_FILLS.green, bubble: '#0D9655', action: '#10AB61', hover: '#0D9655' },
  cyan: { fill: AVATAR_FILLS.cyan, bubble: '#0D9381', action: '#10A693', hover: '#0D9381' },
  blue: { fill: AVATAR_FILLS.blue, bubble: '#126FD4', action: '#1680F3', hover: '#126FD4' },
  violet: { fill: AVATAR_FILLS.violet, bubble: '#7442D1', action: '#8351E4', hover: '#7442D1' },
  magenta: { fill: AVATAR_FILLS.magenta, bubble: '#C82779', action: '#E52F8B', hover: '#C82779' },
  gray: { fill: AVATAR_FILLS.gray, bubble: '#6E6E6E', action: '#7A7A7A', hover: '#6E6E6E' },
  white: { fill: AVATAR_FILLS.white, bubble: '#5F5A52', action: '#6B655C', hover: '#5F5A52' },
};

/** Swatch order in the Create New Bot picker. */
export const COLOR_ORDER: AvatarColor[] = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray', 'white'];

export const palette = (c: AvatarColor | string | undefined): BotPalette => BOT_COLORS[(c as AvatarColor) ?? 'black'] ?? BOT_COLORS.black;

/** CSS custom properties that theme a subtree with a bot's color. */
export function botVars(c: AvatarColor | string | undefined): React.CSSProperties {
  const p = palette(c);
  return {
    ['--bot-fill' as string]: p.fill, ['--bot-bubble' as string]: p.bubble, ['--bot-action' as string]: p.action, ['--bot-action-hover' as string]: p.hover,
    ['--bot-on-action' as string]: p === BOT_COLORS.black ? 'var(--color-on-primary)' : '#FFFFFF',
    ['--bot-action-soft' as string]: `color-mix(in srgb, ${p.action} 13%, transparent)`,
    ['--bot-action-text' as string]: p === BOT_COLORS.black ? 'var(--color-text-secondary)' : p.action,
  };
}
