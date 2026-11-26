import type { Bot, MemoryBackend } from '@shared/types';

export const MEMORY_BACKEND_OPTIONS: { value: MemoryBackend; label: string }[] = [
  { value: 'obsidian', label: 'Obsidian & Local' },
  { value: 'honcho', label: 'Honcho' },
];

export const MEMORY_BACKEND_LABEL: Record<MemoryBackend, string> = {
  obsidian: 'Obsidian & Local',
  honcho: 'Honcho',
};

export const MEMORY_BACKEND_HINT: Record<MemoryBackend, string> = {
  obsidian: 'Stored locally on your server in SQLite and an Obsidian Markdown vault (keyword/BM25 search).',
  honcho: 'Stored in your Honcho v3 service (sessions, peers, conclusions, and semantic recall).',
};

export function normalizeMemoryBackend(value: unknown): MemoryBackend {
  return value === 'honcho' ? 'honcho' : 'obsidian';
}

export function oppositeMemoryBackend(value: unknown): MemoryBackend {
  return normalizeMemoryBackend(value) === 'honcho' ? 'obsidian' : 'honcho';
}

export function agentMemoryBackendOf(bot: Pick<Bot, 'memoryBackend'> | null | undefined): MemoryBackend {
  return normalizeMemoryBackend(bot?.memoryBackend);
}

export function convoMemoryBackendOf(bot: Pick<Bot, 'memoryBackend' | 'conversationMemoryBackend'> | null | undefined): MemoryBackend {
  return normalizeMemoryBackend(bot?.conversationMemoryBackend ?? bot?.memoryBackend);
}
