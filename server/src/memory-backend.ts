import { db, now } from './db.js';
import type { MemoryBackend } from './types.js';

export const MEMORY_BACKENDS: readonly MemoryBackend[] = ['obsidian', 'honcho'];
export const DEFAULT_MEMORY_BACKEND: MemoryBackend = 'obsidian';

export function isMemoryBackend(v: unknown): v is MemoryBackend {
  return MEMORY_BACKENDS.includes(v as MemoryBackend);
}

export function normalizeMemoryBackend(v: unknown): MemoryBackend {
  return isMemoryBackend(v) ? v : DEFAULT_MEMORY_BACKEND;
}

export function memoryBackendLabel(v: unknown): string {
  return normalizeMemoryBackend(v) === 'honcho' ? 'Honcho' : 'Obsidian & Local';
}

export interface ResolvedMemoryBackends {
  memoryBackend: MemoryBackend;
  conversationMemoryBackend: MemoryBackend;
  conversationMemoryInherited: boolean;
  generation: number;
}

export function getBotMemoryBackends(botId: string, generation?: number): ResolvedMemoryBackends {
  const bot = db.prepare('SELECT memory_backend, generation FROM bots WHERE id=?').get(botId) as { memory_backend?: string; generation?: number } | undefined;
  const agentBackend = normalizeMemoryBackend(bot?.memory_backend);
  const gen = generation ?? bot?.generation ?? 1;
  const override = db
    .prepare('SELECT backend FROM conversation_memory_backends WHERE bot_id=? AND generation=?')
    .get(botId, gen) as { backend?: string } | undefined;
  if (override && isMemoryBackend(override.backend)) {
    return {
      memoryBackend: agentBackend,
      conversationMemoryBackend: override.backend,
      conversationMemoryInherited: false,
      generation: gen,
    };
  }
  return {
    memoryBackend: agentBackend,
    conversationMemoryBackend: agentBackend,
    conversationMemoryInherited: true,
    generation: gen,
  };
}

export function effectiveMemoryBackend(botId: string, generation?: number): MemoryBackend {
  return getBotMemoryBackends(botId, generation).conversationMemoryBackend;
}

export function setAgentMemoryBackend(
  userId: string,
  botId: string,
  backendRaw: unknown,
  opts: { applyToCurrentConvo?: boolean } = {},
): ResolvedMemoryBackends {
  if (!isMemoryBackend(backendRaw)) {
    throw new Error('memoryBackend must be obsidian or honcho');
  }
  const bot = db.prepare('SELECT id, generation FROM bots WHERE id=? AND user_id=?').get(botId, userId) as { id: string; generation: number } | undefined;
  if (!bot) throw new Error('Bot not found.');
  db.prepare('UPDATE bots SET memory_backend=?, updated_at=? WHERE id=? AND user_id=?').run(backendRaw, now(), botId, userId);
  if (opts.applyToCurrentConvo) {
    db.prepare('DELETE FROM conversation_memory_backends WHERE bot_id=? AND generation=?').run(botId, bot.generation);
  }
  return getBotMemoryBackends(botId, bot.generation);
}

export function setConversationMemoryBackend(
  userId: string,
  botId: string,
  backendRaw: unknown,
  generation?: number,
): ResolvedMemoryBackends {
  const bot = db.prepare('SELECT id, generation FROM bots WHERE id=? AND user_id=?').get(botId, userId) as { id: string; generation: number } | undefined;
  if (!bot) throw new Error('Bot not found.');
  const gen = typeof generation === 'number' && Number.isFinite(generation) && generation > 0 ? Math.floor(generation) : bot.generation;
  const raw = typeof backendRaw === 'string' ? backendRaw.trim().toLowerCase() : backendRaw;
  if (raw === 'inherit' || raw === 'default' || raw === '' || raw === null) {
    db.prepare('DELETE FROM conversation_memory_backends WHERE bot_id=? AND generation=?').run(botId, gen);
  } else {
    if (!isMemoryBackend(raw)) {
      throw new Error('conversationMemoryBackend must be obsidian, honcho, or inherit');
    }
    db.prepare(`
      INSERT INTO conversation_memory_backends(bot_id,generation,backend,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(bot_id,generation) DO UPDATE SET backend=excluded.backend, updated_at=excluded.updated_at
    `).run(botId, gen, raw, now());
  }
  db.prepare('UPDATE bots SET updated_at=? WHERE id=?').run(now(), botId);
  return getBotMemoryBackends(botId, gen);
}
