export type ModelTaskId = 'coding' | 'tools' | 'chat' | 'writing' | 'long_docs';

export const MODEL_TASKS: { id: ModelTaskId; label: string; short: string }[] = [
  { id: 'coding', label: 'Coding', short: 'Coding' },
  { id: 'tools', label: 'Tools / agents', short: 'Tools' },
  { id: 'chat', label: 'Chat', short: 'Chat' },
  { id: 'writing', label: 'Writing', short: 'Writing' },
  { id: 'long_docs', label: 'Long docs', short: 'Long docs' },
];

export type RankEntry = { provider: string; model: string; accountId?: string };

export type RankedCandidate = {
  provider: string;
  model: string;
  displayName: string;
  accountId: string;
  rankAccountId?: string;
  accountLabel: string;
  connected: boolean;
  available: boolean;
  atLimit: boolean;
  hint?: string;
  usable: boolean;
};

export type ModelTag = { task: ModelTaskId; label: string; short: string; rank: number };

export type RankingsPayload = {
  tasks: { id: ModelTaskId; label: string; short: string; ranks: RankedCandidate[]; unranked: RankedCandidate[] }[];
  tags: (RankEntry & { tags: ModelTag[] })[];
};

function norm(id: string): string {
  return String(id || '').trim().toLowerCase().replace(/-preview$/, '');
}

function idsMatch(a: string, b: string): boolean {
  const left = norm(a), right = norm(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.replace(/:free$/, '') === right.replace(/:free$/, '')) return true;
  if (left.includes(right) || right.includes(left)) return left.endsWith(right) || right.endsWith(left);
  return false;
}

export function tagsForModel(payload: RankingsPayload | null | undefined, provider: string, model: string, accountId?: string): ModelTag[] {
  if (!payload) return [];
  const family = String(provider || '').toLowerCase();
  const matches = payload.tags.filter((t) => t.provider === family && idsMatch(t.model, model));
  const found = matches.find((t) => t.accountId === accountId) ?? matches.find((t) => !t.accountId);
  return found?.tags ?? [];
}

/** Best rank for each task among an account's models, then by rank. */
export function tagsForAccount(payload: RankingsPayload | null | undefined, provider: string, models: { id: string }[], accountId?: string): ModelTag[] {
  const best = new Map<ModelTaskId, ModelTag>();
  for (const model of models) {
    for (const tag of tagsForModel(payload, provider, model.id, accountId)) {
      const prev = best.get(tag.task);
      if (!prev || tag.rank < prev.rank) best.set(tag.task, tag);
    }
  }
  return [...best.values()].sort((a, b) => a.rank - b.rank || a.task.localeCompare(b.task));
}

export function formatTag(tag: ModelTag): string {
  return `${tag.short} #${tag.rank}`;
}

export function taskLabel(id: string | null | undefined): string {
  return MODEL_TASKS.find((t) => t.id === id)?.label || String(id || '');
}
