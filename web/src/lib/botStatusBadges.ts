// Pure helpers for the compact model + permission badges in the sidebar bot list.

import type { Bot, PermissionMode } from '@shared/types';
import { PERMISSION_MODE_HINT } from './permissionModes';

export type SidebarBadgeTone = 'warn' | 'ask' | 'muted';

export interface SidebarBadge {
  kind: 'permission' | 'model' | 'memory';
  label: string;
  title: string;
  tone: SidebarBadgeTone;
}

const PROVIDER_SHORT: Record<string, string> = {
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
  claude: 'Claude',
  custom: 'Custom',
};

export function shortModelName(model: string | null | undefined): string {
  if (!model) return '';
  const raw = model.trim();
  const base = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  return base.length > 22 ? `${base.slice(0, 20)}…` : base;
}

export function sidebarPermissionBadge(mode: PermissionMode | undefined | null): SidebarBadge | null {
  // Default "Only if risky" is omitted so the list stays clean; Always ask / Never ask are called out.
  if (mode === 'never_ask') {
    return { kind: 'permission', label: 'Never ask', title: PERMISSION_MODE_HINT.never_ask, tone: 'warn' };
  }
  if (mode === 'always_ask') {
    return { kind: 'permission', label: 'Always ask', title: PERMISSION_MODE_HINT.always_ask, tone: 'ask' };
  }
  return null;
}

function providerShort(provider: string, resolvedLabel?: string): string {
  if (PROVIDER_SHORT[provider]) return PROVIDER_SHORT[provider];
  if (resolvedLabel) {
    const cut = resolvedLabel.split('(')[0]?.trim();
    if (cut) return cut;
  }
  return provider || 'Custom';
}

type BadgeBot = Pick<Bot, 'kind' | 'llmProvider' | 'llmModel' | 'resolvedLlm' | 'permissionMode'> &
  Partial<Pick<Bot, 'memoryBackend' | 'conversationMemoryBackend' | 'conversationMemoryInherited'>>;

export function sidebarMemoryBadge(bot: BadgeBot): SidebarBadge | null {
  const agent = bot.memoryBackend === 'honcho' ? 'honcho' : 'obsidian';
  const convo = bot.conversationMemoryBackend ? (bot.conversationMemoryBackend === 'honcho' ? 'honcho' : 'obsidian') : agent;
  const inherited = bot.conversationMemoryInherited ?? (convo === agent);
  if (agent === 'obsidian' && convo === 'obsidian' && inherited) return null;
  if (!inherited && convo !== agent) {
    return {
      kind: 'memory',
      label: convo === 'honcho' ? 'Convo: Honcho' : 'Convo: Local',
      title: `This conversation keeps memory on ${convo === 'honcho' ? 'Honcho' : 'Obsidian & Local'} (Agent default: ${agent === 'honcho' ? 'Honcho' : 'Obsidian & Local'})`,
      tone: 'ask',
    };
  }
  if (convo === 'honcho') {
    return {
      kind: 'memory',
      label: 'Honcho',
      title: 'Memory is kept on Honcho',
      tone: 'ask',
    };
  }
  return null;
}

export function sidebarModelBadge(bot: BadgeBot): SidebarBadge | null {
  if (bot.kind === 'room') return null;
  const r = bot.resolvedLlm;
  const model = shortModelName(bot.llmModel || r?.model);
  const provider = providerShort(bot.llmProvider || r?.provider || '', r?.label);
  const label = model || provider;
  if (!label) return null;
  const chosen = [provider, bot.llmModel || r?.model].filter(Boolean).join(' · ');
  const title = r?.didFallback
    ? `This chat is set to ${chosen || provider}, currently falling back to ${r.label}${r.model ? ` · ${r.model}` : ''}`
    : `This chat uses ${chosen || provider}`;
  return { kind: 'model', label, title, tone: 'muted' };
}

export function sidebarBotBadges(bot: BadgeBot): SidebarBadge[] {
  const out: SidebarBadge[] = [];
  if (bot.kind !== 'room') {
    const permission = sidebarPermissionBadge(bot.permissionMode);
    if (permission) out.push(permission);
    const model = sidebarModelBadge(bot);
    if (model) out.push(model);
  }
  // The blue memory badge ("Honcho", "Convo: Local") is no longer shown in the sidebar: it made rows cramped.
  // Memory storage is still visible in each Bot's settings.
  return out;
}

export function linkedAccountSummary(bot: Pick<Bot, 'resolvedLlm'>): { label: string; title: string } | null {
  const resolved = bot.resolvedLlm;
  const identity = resolved?.accountIdentity?.trim();
  if (identity) return { label: `Signed in as ${identity}`, title: `Signed in as ${identity}` };
  const account = resolved?.accountLabel?.trim();
  if (account) return { label: `Account: ${account}`, title: `Using account ${account}` };
  return null;
}

export function sidebarRowTitle(name: string, bot: BadgeBot): string {
  const badges = sidebarBotBadges(bot);
  const account = linkedAccountSummary(bot);
  return [name, ...badges.map((b) => b.label), ...(account ? [account.title] : [])].join(' · ');
}
