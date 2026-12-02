import type { AvatarColor } from './types.js';

export const AVATAR_FILLS = {
  black: '#000000',
  brown: '#A06B39',
  red: '#FB2B3E',
  orange: '#FD690F',
  yellow: '#F59312',
  green: '#14C16F',
  cyan: '#13B7A2',
  blue: '#1E86FC',
  violet: '#8F59F9',
  magenta: '#F93498',
  gray: '#959595',
  white: '#F7F4EE',
} satisfies Record<AvatarColor, string>;
