import fs from 'node:fs';
import path from 'node:path';
import { db, now } from './db.js';
import { env } from './env.js';
import { pruneBackups } from './backups.js';
import { zipStore } from './lib/zip-store.js';
import type { ModelInputPolicy } from './redact.js';

function addUserCol(col: string, ddl: string) {
  const cols = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE users ADD COLUMN ${col} ${ddl}`);
}
function addBotCol(col: string, ddl: string) {
  const cols = db.prepare('PRAGMA table_info(bots)').all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE bots ADD COLUMN ${col} ${ddl}`);
}

addUserCol('incognito', 'INTEGER NOT NULL DEFAULT 0');
addUserCol('show_paid_providers', 'INTEGER NOT NULL DEFAULT 0');
addUserCol('chat_retention_days', 'INTEGER');
addUserCol('vault_git', 'INTEGER NOT NULL DEFAULT 0');
addBotCol('memory_enabled', 'INTEGER NOT NULL DEFAULT 1');
addUserCol('redact_secrets', 'INTEGER NOT NULL DEFAULT 1');
addUserCol('redact_pii', 'INTEGER NOT NULL DEFAULT 0');
addUserCol('provider_sharing', "TEXT NOT NULL DEFAULT '{}'");

db.exec(`
CREATE TABLE IF NOT EXISTS chat_summaries (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (bot_id, day)
);
CREATE TABLE IF NOT EXISTS local_calendar_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT,
  title TEXT NOT NULL,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  ics_uid TEXT NOT NULL,
  artifact_name TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tool_audit (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT,
  tool TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tool_audit_user_created ON tool_audit(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS incognito_generations (
  bot_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, generation)
);
`);

export const SHARING_PROVIDERS = ['chatgpt', 'gemini', 'claude', 'custom'] as const;
export type SharingProvider = (typeof SHARING_PROVIDERS)[number];
export interface ProviderSharing { memory: boolean; toolResults: boolean }

export interface PrivacySettings {
  incognito: boolean;
  showPaidProviders: boolean;
  chatRetentionDays: number | null;
  vaultGit: boolean;
  /** Mask API keys, tokens, passwords, card numbers and IBANs before anything is sent to an AI provider. */
  redactSecrets: boolean;
  /** Also mask email addresses and phone numbers (off by default: mail tasks need addresses). */
  redactPii: boolean;
  /** Which providers may receive saved memories and tool results. */
  providerSharing: Record<SharingProvider, ProviderSharing>;
}

function parseSharing(raw: unknown): Record<SharingProvider, ProviderSharing> {
  let obj: any = {};
  try { obj = JSON.parse(String(raw ?? '{}')) ?? {}; } catch { obj = {}; }
  const out = {} as Record<SharingProvider, ProviderSharing>;
  for (const p of SHARING_PROVIDERS) out[p] = { memory: obj?.[p]?.memory !== false, toolResults: obj?.[p]?.toolResults !== false };
  return out;
}

const PROVIDER_LABELS: Record<string, string> = { chatgpt: 'ChatGPT', gemini: 'Gemini', claude: 'Claude', custom: 'your custom model' };

/** What may be sent to a given AI provider for this user: memory, tool results, and redaction rules. */
export function modelPrivacy(userId: string, provider: string): ModelInputPolicy & { includeMemory: boolean } {
  const s = getPrivacySettings(userId);
  const share = sharingFor(userId, provider);
  return {
    secrets: s.redactSecrets,
    pii: s.redactPii,
    shareToolResults: share.toolResults,
    includeMemory: share.memory,
    providerLabel: PROVIDER_LABELS[provider] ?? 'this AI provider',
    withholdTools: share.memory ? [] : ['recall'],
  };
}

export function sharingFor(userId: string, provider: string): ProviderSharing {
  const s = getPrivacySettings(userId).providerSharing;
  return (SHARING_PROVIDERS as readonly string[]).includes(provider) ? s[provider as SharingProvider] : s.chatgpt;
}

export function getPrivacySettings(userId: string): PrivacySettings {
  const u = db.prepare('SELECT incognito, show_paid_providers, chat_retention_days, vault_git, redact_secrets, redact_pii, provider_sharing FROM users WHERE id=?').get(userId) as any;
  const days = u?.chat_retention_days;
  return {
    incognito: !!u?.incognito,
    showPaidProviders: !!u?.show_paid_providers,
    chatRetentionDays: typeof days === 'number' && days > 0 ? days : null,
    vaultGit: !!u?.vault_git,
    redactSecrets: u ? u.redact_secrets !== 0 : true,
    redactPii: !!u?.redact_pii,
    providerSharing: parseSharing(u?.provider_sharing),
  };
}

export function setPrivacySettings(userId: string, patch: Partial<Omit<PrivacySettings, 'providerSharing'>> & { providerSharing?: Partial<Record<SharingProvider, Partial<ProviderSharing>>> }): PrivacySettings {
  const cur = getPrivacySettings(userId);
  const next: PrivacySettings = {
    incognito: patch.incognito ?? cur.incognito,
    showPaidProviders: patch.showPaidProviders ?? cur.showPaidProviders,
    chatRetentionDays: patch.chatRetentionDays === undefined ? cur.chatRetentionDays : (patch.chatRetentionDays && patch.chatRetentionDays > 0 ? Math.min(3650, Math.floor(patch.chatRetentionDays)) : null),
    vaultGit: patch.vaultGit ?? cur.vaultGit,
    redactSecrets: patch.redactSecrets ?? cur.redactSecrets,
    redactPii: patch.redactPii ?? cur.redactPii,
    providerSharing: { ...cur.providerSharing },
  };
  for (const p of SHARING_PROVIDERS) {
    const change = patch.providerSharing?.[p];
    if (change) next.providerSharing[p] = { memory: change.memory ?? cur.providerSharing[p].memory, toolResults: change.toolResults ?? cur.providerSharing[p].toolResults };
  }
  db.prepare('UPDATE users SET incognito=?, show_paid_providers=?, chat_retention_days=?, vault_git=?, redact_secrets=?, redact_pii=?, provider_sharing=? WHERE id=?')
    .run(next.incognito ? 1 : 0, next.showPaidProviders ? 1 : 0, next.chatRetentionDays, next.vaultGit ? 1 : 0, next.redactSecrets ? 1 : 0, next.redactPii ? 1 : 0, JSON.stringify(next.providerSharing), userId);
  return getPrivacySettings(userId);
}

export function isIncognito(userId: string): boolean {
  return getPrivacySettings(userId).incognito;
}

export function isMemoryEnabled(botId: string): boolean {
  const row = db.prepare('SELECT memory_enabled, user_id FROM bots WHERE id=?').get(botId) as any;
  if (!row) return false;
  if (!row.memory_enabled) return false;
  return !isIncognito(row.user_id);
}

/**
 * Move the bot's consolidation watermark to now so idle consolidation never mines older messages.
 * Used when memory is switched back on (messages sent while it was off must not be learned later)
 * and when the user deletes memories (so they are not re-learned from the same chat).
 */
export function skipPendingMemory(botId: string, upTo?: number) {
  const latest = (db.prepare('SELECT MAX(created_at) m FROM rows WHERE bot_id=?').get(botId) as any)?.m ?? 0;
  const at = upTo ?? latest;
  db.prepare(`INSERT INTO memory_jobs(bot_id,last_consolidated_at,last_result) VALUES (?,?,?)
    ON CONFLICT(bot_id) DO UPDATE SET last_consolidated_at=MAX(memory_jobs.last_consolidated_at, excluded.last_consolidated_at), last_result=excluded.last_result`)
    .run(botId, at, JSON.stringify({ added: 0, at, note: 'skipped by privacy action' }));
}

export function setBotMemoryEnabled(userId: string, botId: string, enabled: boolean): boolean {
  const before = db.prepare('SELECT memory_enabled FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any;
  if (!before) return false;
  db.prepare('UPDATE bots SET memory_enabled=?, updated_at=? WHERE id=? AND user_id=?').run(enabled ? 1 : 0, now(), botId, userId);
  if (enabled && !before.memory_enabled) skipPendingMemory(botId);
  return true;
}

export function markGenerationIncognito(botId: string, generation: number) {
  db.prepare('INSERT OR IGNORE INTO incognito_generations(bot_id,generation,created_at) VALUES (?,?,?)').run(botId, generation, now());
}

export function wipeIncognitoGeneration(botId: string, generation: number) {
  const marked = db.prepare('SELECT 1 FROM incognito_generations WHERE bot_id=? AND generation=?').get(botId, generation);
  if (!marked) return;
  db.prepare('DELETE FROM rows WHERE bot_id=? AND generation=?').run(botId, generation);
  db.prepare('DELETE FROM llm_items WHERE bot_id=? AND generation=?').run(botId, generation);
  db.prepare('DELETE FROM incognito_generations WHERE bot_id=? AND generation=?').run(botId, generation);
}

export function logToolAction(userId: string, botId: string, tool: string, summary: string) {
  const id = `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  db.prepare('INSERT INTO tool_audit(id,user_id,bot_id,tool,summary,created_at) VALUES (?,?,?,?,?,?)')
    .run(id, userId, botId, String(tool).slice(0, 80), String(summary ?? '').slice(0, 240), now());
  // Keep the last 500 entries per user.
  db.prepare(`DELETE FROM tool_audit WHERE user_id=? AND id NOT IN (SELECT id FROM tool_audit WHERE user_id=? ORDER BY created_at DESC LIMIT 500)`).run(userId, userId);
}

export function listToolAudit(userId: string, limit = 100) {
  return (db.prepare('SELECT id, bot_id, tool, summary, created_at FROM tool_audit WHERE user_id=? ORDER BY created_at DESC LIMIT ?').all(userId, Math.min(200, Math.max(1, limit))) as any[])
    .map((r) => ({ id: r.id, botId: r.bot_id, tool: r.tool, summary: r.summary, createdAt: r.created_at }));
}

import { getBotMemoryBackends } from './memory-backend.js';
import type { MemoryBackend } from './types.js';

export function listBotMemoryFlags(userId: string): {
  id: string;
  name: string;
  memoryEnabled: boolean;
  memoryBackend: MemoryBackend;
  conversationMemoryBackend: MemoryBackend;
  conversationMemoryInherited: boolean;
  generation: number;
}[] {
  return (db.prepare('SELECT id, name, memory_enabled, generation FROM bots WHERE user_id=? ORDER BY is_primary DESC, name ASC').all(userId) as any[])
    .map((r) => {
      const mb = getBotMemoryBackends(r.id, r.generation);
      return {
        id: r.id,
        name: r.name,
        memoryEnabled: r.memory_enabled !== 0,
        memoryBackend: mb.memoryBackend,
        conversationMemoryBackend: mb.conversationMemoryBackend,
        conversationMemoryInherited: mb.conversationMemoryInherited,
        generation: mb.generation,
      };
    });
}

/** Delete every memory and daily summary for this user, and drop the Markdown vault. */
export function deleteAllMemories(userId: string): { memories: number; summaries: number } {
  const mem = db.prepare('DELETE FROM memories WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
  db.prepare('DELETE FROM honcho_synced_rows WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
  for(const table of ['shared_memory_notes','shared_memories']) { if(db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table)) db.prepare(`DELETE FROM ${table} WHERE user_id=?`).run(userId); }
  const sums = db.prepare('DELETE FROM chat_summaries WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
  const vaultRoot = path.join(path.dirname(env.dbPath), 'vault', userId);
  fs.rmSync(vaultRoot, { recursive: true, force: true });
  for (const b of db.prepare('SELECT id FROM bots WHERE user_id=?').all(userId) as any[]) skipPendingMemory(b.id);
  import('./agent/honcho.js').then(({ deleteHonchoUserData }) => deleteHonchoUserData(userId)).catch(() => {});
  pruneBackups(0);
  return { memories: mem.changes, summaries: sums.changes };
}

/**
 * Wipe personal data but keep the login and bot names so the account still works.
 * Also deletes existing nightly backups so deleted content is not sitting in the last 7 archives.
 */
export function deleteAccountData(userId: string): void {
  const bots = (db.prepare('SELECT id FROM bots WHERE user_id=?').all(userId) as any[]).map((r) => r.id as string);
  db.transaction(() => {
    db.prepare('DELETE FROM memories WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
    db.prepare('DELETE FROM chat_summaries WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
    db.prepare('DELETE FROM conversation_memory_backends WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
    db.prepare('DELETE FROM honcho_synced_rows WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
    db.prepare('DELETE FROM rows WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
    db.prepare('DELETE FROM llm_items WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
    db.prepare('DELETE FROM incognito_generations WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
    db.prepare('DELETE FROM email_drafts WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM local_calendar_events WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM tool_audit WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM private_connectors WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM web_search_budgets WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM llm_connectors WHERE user_id=?').run(userId);
    for (const table of ['google_oauth', 'google_oauth_states','shared_memory_notes','memory_projects','shared_memories','ai_account_defaults','ai_accounts']) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) db.prepare(`DELETE FROM ${table} WHERE user_id=?`).run(userId);
    }
    db.prepare('DELETE FROM pending_turns WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
    db.prepare('DELETE FROM approvals WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(userId);
    db.prepare("UPDATE users SET incognito=0, show_paid_providers=0, chat_retention_days=NULL, vault_git=0, redact_secrets=1, redact_pii=0, provider_sharing='{}', default_llm_provider='chatgpt', default_llm_model='' WHERE id=?").run(userId);
    db.prepare("UPDATE bots SET generation = generation + 1, next_seq = 1, llm_provider='', llm_model='', permission_mode='ask_risky', memory_backend='obsidian', unread=0, updated_at=? WHERE user_id=?").run(now(), userId);
  })();
  if ((db.prepare('PRAGMA table_info(bots)').all() as any[]).some(c=>c.name==='llm_account_id')) db.prepare("UPDATE bots SET llm_account_id='' WHERE user_id=?").run(userId);
  fs.rmSync(path.join(path.dirname(env.dbPath), 'vault', userId), { recursive: true, force: true });
  for (const botId of bots) {
    const dir = path.join(env.filesPath, botId);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  import('./agent/honcho.js').then(({ deleteHonchoUserData }) => deleteHonchoUserData(userId)).catch(() => {});
  clearVoiceCache();
  pruneBackups(0);
}

/** Delete cached spoken audio (Kokoro TTS) on the server. Returns the number of files removed. */
export function clearVoiceCache(): number {
  const dir = path.join(env.filesPath, 'tts-cache');
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    try { fs.rmSync(path.join(dir, name), { force: true }); removed++; } catch { /* keep going */ }
  }
  return removed;
}

export function pruneOldChats(userId?: string): number {
  const users = userId
    ? [getPrivacySettings(userId)].map((s) => ({ id: userId, days: s.chatRetentionDays }))
    : (db.prepare('SELECT id, chat_retention_days FROM users').all() as any[]).map((u) => ({ id: u.id as string, days: typeof u.chat_retention_days === 'number' && u.chat_retention_days > 0 ? u.chat_retention_days : null }));
  let removed = 0;
  for (const u of users) {
    if (!u.days) continue;
    const cutoff = now() - u.days * 86_400_000;
    db.prepare('DELETE FROM tool_audit WHERE user_id=? AND created_at<?').run(u.id, cutoff);
    const bots = (db.prepare('SELECT id FROM bots WHERE user_id=?').all(u.id) as any[]).map((r) => r.id as string);
    for (const botId of bots) {
      const stale = db.prepare('DELETE FROM rows WHERE bot_id=? AND created_at<?').run(botId, cutoff);
      removed += stale.changes;
      // Drop LLM history for generations that no longer have any rows, or whose newest row is older than the cutoff.
      const gens = (db.prepare('SELECT DISTINCT generation FROM llm_items WHERE bot_id=?').all(botId) as any[]).map((r) => r.generation as number);
      for (const generation of gens) {
        const last = db.prepare('SELECT MAX(created_at) AS last FROM rows WHERE bot_id=? AND generation=?').get(botId, generation) as any;
        if (!last?.last || last.last < cutoff) {
          db.prepare('DELETE FROM llm_items WHERE bot_id=? AND generation=?').run(botId, generation);
        }
      }
    }
  }
  return removed;
}

export function startRetentionSweep() {
  const tick = () => {
    try { pruneOldChats(); } catch (e: any) { console.warn(`[privacy] retention sweep failed: ${e?.message ?? e}`); }
  };
  const timer = setInterval(tick, 60 * 60 * 1000);
  timer.unref?.();
  setTimeout(tick, 15_000).unref?.();
  return () => clearInterval(timer);
}

/** Privacy-friendly export: transcripts, memories, vault, local events. No API keys or passwords. */
export function exportUserDataZip(userId: string): Buffer {
  const entries: { name: string; data: Buffer }[] = [];
  const bots = db.prepare('SELECT * FROM bots WHERE user_id=?').all(userId) as any[];
  const manifest = {
    exportedAt: new Date().toISOString(),
    note: 'This archive does not include API keys, mail passwords, or session tokens. Keys stay encrypted on the server until you disconnect them or delete account data.',
    bots: bots.map((b) => ({ id: b.id, name: b.name, memoryEnabled: b.memory_enabled !== 0, llmProvider: b.llm_provider, llmModel: b.llm_model })),
    privacy: getPrivacySettings(userId),
  };
  for(const table of ['shared_memory_notes','memory_projects','shared_memories']) {
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table)) entries.push({name:`${table}.json`,data:Buffer.from(JSON.stringify(db.prepare(`SELECT * FROM ${table} WHERE user_id=?`).all(userId),null,2))});
  }
  entries.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') });

  for (const b of bots) {
    const safe = String(b.name || b.id).replace(/[^\w.-]+/g, '_').slice(0, 40) || b.id;
    const prefix = `bots/${safe}-${b.id.slice(0, 8)}`;
    const memories = db.prepare('SELECT id, text, source, created_at FROM memories WHERE bot_id=? ORDER BY created_at').all(b.id) as any[];
    entries.push({ name: `${prefix}/memories.json`, data: Buffer.from(JSON.stringify(memories, null, 2), 'utf8') });
    const summaries = db.prepare('SELECT day, text, updated_at FROM chat_summaries WHERE bot_id=? ORDER BY day').all(b.id) as any[];
    if (summaries.length) entries.push({ name: `${prefix}/daily-summaries.json`, data: Buffer.from(JSON.stringify(summaries, null, 2), 'utf8') });
    const rows = db.prepare('SELECT generation, seq, kind, body, created_at FROM rows WHERE bot_id=? ORDER BY generation, seq').all(b.id) as any[];
    const md: string[] = [`# ${b.name}`, ''];
    let gen = -1;
    for (const r of rows) {
      if (r.generation !== gen) { gen = r.generation; md.push(`\n## Conversation ${gen}\n`); }
      let body: any = {};
      try { body = JSON.parse(r.body); } catch { body = { text: r.body }; }
      const when = new Date(r.created_at).toISOString();
      if (body.type === 'message' || r.kind === 'message') md.push(`- (${when}) **${body.role ?? r.kind}**: ${String(body.text ?? '').trim()}`);
      else if (body.type === 'notice') md.push(`- (${when}) _notice_: ${body.text ?? ''}`);
    }
    entries.push({ name: `${prefix}/transcript.md`, data: Buffer.from(md.join('\n'), 'utf8') });
  }

  const events = db.prepare('SELECT id, title, start_at, end_at, location, notes, created_at FROM local_calendar_events WHERE user_id=? ORDER BY start_at').all(userId) as any[];
  if (events.length) entries.push({ name: 'calendar-events.json', data: Buffer.from(JSON.stringify(events, null, 2), 'utf8') });

  const vaultRoot = path.join(path.dirname(env.dbPath), 'vault', userId);
  if (fs.existsSync(vaultRoot)) addFolderToZip(entries, vaultRoot, 'vault');

  return zipStore(entries);
}

function addFolderToZip(entries: { name: string; data: Buffer }[], root: string, zipPrefix: string) {
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      const rel = path.join(zipPrefix, path.relative(root, full)).replace(/\\/g, '/');
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) entries.push({ name: rel, data: fs.readFileSync(full) });
    }
  };
  walk(root);
}
