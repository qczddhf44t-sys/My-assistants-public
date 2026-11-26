import type { PermissionMode } from '@shared/types';

export const PERMISSION_MODE_OPTIONS: { value: PermissionMode; label: string }[] = [
  { value: 'always_ask', label: 'Always ask' },
  { value: 'ask_risky', label: 'Only if risky' },
  { value: 'never_ask', label: 'Never ask' },
];

export const PERMISSION_MODE_HINT: Record<PermissionMode, string> = {
  always_ask: 'Asks before every action that changes anything — saving files or memories, reminders, messages, computer use, apps. Read-only lookups still run.',
  ask_risky: 'Recommended. Asks only for important or risky actions like sending email, adding calendar events, shell or computer use; safe reads run directly.',
  never_ask: 'Acts on its own best judgement without approval cards. Tools you set to “Never allowed” stay blocked; everything is still logged.',
};

export const PERMISSION_MODE_LABEL: Record<PermissionMode, string> = {
  always_ask: 'Always ask',
  ask_risky: 'Only ask if important or risky',
  never_ask: 'Never ask',
};
