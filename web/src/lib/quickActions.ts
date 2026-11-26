import { useEffect, useState } from 'react';

export const SUGGESTED_PROMPTS_KEY = 'grokbot.showSuggestedPrompts';

export type SuggestedPrompt = { id: string; label: string; prompt: string };

export type PromptBotContext = {
  name?: string;
  label?: string;
  description?: string;
  instructions?: string;
  tools?: string[] | string;
  skills?: Array<string | { name?: string; description?: string; body?: string }>;
  macAccess?: boolean;
};

/** Catalog of ready-to-edit starter prompts. Clicking one inserts `prompt` into the composer. */
export const suggestedPromptCatalog = {
  summarizeLink: {
    id: 'summarizeLink',
    label: 'Summarize this link',
    prompt: 'Summarize this link: ',
  },
  planWeek: {
    id: 'planWeek',
    label: 'Plan my week',
    prompt: 'Plan my week. If you can read my Google Calendar, use upcoming events and tasks; otherwise ask me for my priorities, deadlines, and must-dos first. Then propose a focused daily plan.',
  },
  catchMeUp: {
    id: 'catchMeUp',
    label: 'Catch me up',
    prompt: 'Catch me up. Summarize what needs my attention today — messages, tasks, and calendar if you have them — and suggest the next three things to do.',
  },
  reviewCode: {
    id: 'reviewCode',
    label: 'Review this code',
    prompt: 'Review this code and suggest concrete, safe fixes. Here is the code or diff: ',
  },
  debugError: {
    id: 'debugError',
    label: 'Debug this error',
    prompt: 'Help me debug this error. Explain the likely cause and a small fix. Here is the error and what I already tried: ',
  },
  planChange: {
    id: 'planChange',
    label: 'Plan the next change',
    prompt: 'Plan the next small, safe change for this project. List the files to touch, the risks, and how to test it. Here is the goal: ',
  },
  macStatus: {
    id: 'macStatus',
    label: "What's on my Mac",
    prompt: "Check what's going on with my Mac and give me a short status: running apps, obvious issues, and anything I should deal with.",
  },
  findOnMac: {
    id: 'findOnMac',
    label: 'Find a file',
    prompt: 'Search my approved Mac folders for this file or folder: ',
  },
  draftEmail: {
    id: 'draftEmail',
    label: 'Draft an email',
    prompt: 'Draft a clear, polite email I can edit before sending. Here is what it should say: ',
  },
} as const satisfies Record<string, SuggestedPrompt>;

/** @deprecated Use suggestedPromptCatalog. Kept so existing imports still work. */
export const quickActionTemplates = {
  summarizeLink: suggestedPromptCatalog.summarizeLink.prompt,
  planWeek: suggestedPromptCatalog.planWeek.prompt,
};

const DEV_RE = /\b(frip|livry|freebuff|dev(?:elop(?:er|ment)?)?|coding|code|engineer|programming|debug|github|frontend|backend|typescript|javascript|react|swift|xcode|refactor|bug|software)\b/i;
const MAC_RE = /\b(mac|macos|os x|companion|finder)\b/i;
const MAIL_RE = /\b(email|gmail|inbox|mailbox|imap)\b/i;
const CAL_RE = /\b(calendar|agenda|schedule)\b/i;

function skillText(skills: PromptBotContext['skills']): string {
  if (!skills?.length) return '';
  return skills.map((s) => (typeof s === 'string' ? s : [s.name, s.description, s.body].filter(Boolean).join(' '))).join(' ');
}

export function promptBotHaystack(bot: PromptBotContext = {}): string {
  const tools = Array.isArray(bot.tools) ? bot.tools.join(' ') : (bot.tools ?? '');
  return [
    bot.name,
    bot.label,
    bot.description,
    bot.instructions,
    skillText(bot.skills),
    tools,
    bot.macAccess ? 'mac macos companion' : '',
  ].filter(Boolean).join(' ');
}

const MAX_CHIPS = 3;

/** Pick at most three starter prompts that match a bot's name, description, tools, and Mac access. */
export function suggestedPromptsForBot(bot: PromptBotContext = {}): SuggestedPrompt[] {
  const text = promptBotHaystack(bot);
  const picked: SuggestedPrompt[] = [];
  const add = (...prompts: SuggestedPrompt[]) => {
    for (const prompt of prompts) {
      if (picked.length >= MAX_CHIPS) return;
      if (!picked.some((item) => item.id === prompt.id)) picked.push(prompt);
    }
  };

  if (DEV_RE.test(text)) {
    add(suggestedPromptCatalog.reviewCode, suggestedPromptCatalog.debugError, suggestedPromptCatalog.planChange);
  }
  if (bot.macAccess || MAC_RE.test(text)) {
    add(suggestedPromptCatalog.macStatus, suggestedPromptCatalog.findOnMac);
  }
  if (MAIL_RE.test(text)) add(suggestedPromptCatalog.draftEmail);
  if (CAL_RE.test(text)) add(suggestedPromptCatalog.planWeek);
  add(suggestedPromptCatalog.summarizeLink, suggestedPromptCatalog.planWeek, suggestedPromptCatalog.catchMeUp);
  return picked.slice(0, MAX_CHIPS);
}

export function transcriptHasMessages(rows: Array<{ kind?: string; body?: { type?: string } } | null | undefined>): boolean {
  return rows.some((row) => row?.kind === 'message' || row?.body?.type === 'message');
}

export function readSuggestedPromptsEnabled(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const raw = storage?.getItem(SUGGESTED_PROMPTS_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

const listeners = new Set<() => void>();

function browserStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function getSuggestedPromptsEnabled(): boolean {
  return readSuggestedPromptsEnabled(browserStorage());
}

export function setSuggestedPromptsEnabled(on: boolean): void {
  try {
    browserStorage()?.setItem(SUGGESTED_PROMPTS_KEY, on ? '1' : '0');
  } catch { /* ignore quota / private mode */ }
  for (const listener of listeners) listener();
}

export function subscribeSuggestedPromptsEnabled(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useSuggestedPromptsEnabled(): [boolean, (on: boolean) => void] {
  const [enabled, setEnabled] = useState(getSuggestedPromptsEnabled);
  useEffect(() => subscribeSuggestedPromptsEnabled(() => setEnabled(getSuggestedPromptsEnabled())), []);
  return [enabled, setSuggestedPromptsEnabled];
}
