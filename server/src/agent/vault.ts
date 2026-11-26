import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { db } from '../db.js';
import { env } from '../env.js';
import { getPrivacySettings } from '../privacy-settings.js';
import { zipStore } from '../lib/zip-store.js';

export function vaultRoot(userId: string): string {
  return path.join(path.dirname(env.dbPath), 'vault', userId);
}

export function botVaultDir(userId: string, botId: string): string {
  return path.join(vaultRoot(userId), botId);
}

function slug(text: string, id: string): string {
  const base = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 48);
  return `${id}-${base || 'note'}`;
}

function yamlEscape(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function writeFile(file: string, body: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 });
}

const README = `# Memory vault

This is an Obsidian-compatible Markdown vault kept on your own server.

- \`preferences.md\` — standing preferences extracted from memory
- \`memories/\` — one note per saved or learned fact (YAML frontmatter)
- \`daily/\` — conversation summaries by day

The SQLite database is the source of truth for retrieval. These files stay in sync when memories change. Retrieval uses keyword/BM25 on the server; there are no remote embeddings.

You can open this folder in Obsidian after unzipping it.
`;

function preferencesFrom(memories: { text: string }[]): string {
  const lines = memories
    // English and French cues (The user often writes in French: “préfère”, “toujours”, “jamais”…).
    .filter((m) => /prefer|pr[ée]f[èée]r|likes? |\baime\b|always |never |toujours|jamais|please |s'il te pla[iî]t|tone|\bton\b|timezone|time zone|fuseau|language|langue|format|schedule|horaire|don't |do not |ne pas /i.test(m.text))
    .map((m) => `- ${m.text.trim()}`);
  return `# Preferences\n\nStanding preferences and instructions for this Bot.\n\n${lines.length ? lines.join('\n') : '_No standing preferences yet._'}\n`;
}

export function syncMemoryFile(userId: string, botId: string, memory: { id: string; text: string; source?: string; created_at: number }): void {
  const dir = path.join(botVaultDir(userId, botId), 'memories');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Remove previous filename for this id (slug may have changed).
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (name.startsWith(`${memory.id}-`) || name === `${memory.id}.md`) fs.unlinkSync(path.join(dir, name));
  }
  const body = `---\nid: ${memory.id}\ncreated: ${isoDay(memory.created_at)}\nupdated: ${isoDay(Date.now())}\nbot: ${yamlEscape(botId)}\nsource: ${memory.source ?? 'chat'}\n---\n\n${memory.text.trim()}\n`;
  writeFile(path.join(dir, `${slug(memory.text, memory.id)}.md`), body);
}

export function removeMemoryFile(userId: string, botId: string, memoryId: string): void {
  const dir = path.join(botVaultDir(userId, botId), 'memories');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(`${memoryId}-`) || name === `${memoryId}.md`) fs.unlinkSync(path.join(dir, name));
  }
}

export function writeDailyNote(userId: string, botId: string, day: string, text: string): void {
  writeFile(path.join(botVaultDir(userId, botId), 'daily', `${day}.md`), `# ${day}\n\n${text.trim()}\n`);
}

export function rebuildBotVault(userId: string, botId: string): void {
  const bot = db.prepare('SELECT name FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any;
  if (!bot) return;
  const root = botVaultDir(userId, botId);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFile(path.join(root, 'README.md'), README);
  const memories = db.prepare('SELECT id, text, source, created_at FROM memories WHERE bot_id=? ORDER BY created_at').all(botId) as any[];
  const memDir = path.join(root, 'memories');
  fs.rmSync(memDir, { recursive: true, force: true });
  fs.mkdirSync(memDir, { recursive: true, mode: 0o700 });
  for (const m of memories) syncMemoryFile(userId, botId, m);
  writeFile(path.join(root, 'preferences.md'), preferencesFrom(memories));
  const summaries = db.prepare('SELECT day, text FROM chat_summaries WHERE bot_id=?').all(botId) as any[];
  for (const s of summaries) writeDailyNote(userId, botId, s.day, s.text);
  maybeGitCommit(userId, `Update vault for ${bot.name}`);
}

export function syncMemoryAndPreferences(userId: string, botId: string, memory: { id: string; text: string; source?: string; created_at: number } | null, deletedId?: string): void {
  const bot = db.prepare('SELECT id FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any;
  if (!bot) return;
  fs.mkdirSync(botVaultDir(userId, botId), { recursive: true, mode: 0o700 });
  writeFile(path.join(botVaultDir(userId, botId), 'README.md'), README);
  if (deletedId) removeMemoryFile(userId, botId, deletedId);
  if (memory) syncMemoryFile(userId, botId, memory);
  const memories = db.prepare('SELECT text FROM memories WHERE bot_id=? ORDER BY created_at').all(botId) as any[];
  writeFile(path.join(botVaultDir(userId, botId), 'preferences.md'), preferencesFrom(memories));
  maybeGitCommit(userId, memory ? `Memory ${memory.id}` : deletedId ? `Forget ${deletedId}` : 'Vault update');
}

export function removeBotVault(userId: string, botId: string): void {
  fs.rmSync(botVaultDir(userId, botId), { recursive: true, force: true });
  maybeGitCommit(userId, `Remove vault for ${botId}`);
}

function gitAvailable(): boolean {
  const r = spawnSync('git', ['--version'], { stdio: 'ignore' });
  return r.status === 0;
}

export function maybeGitCommit(userId: string, message: string): void {
  const settings = getPrivacySettings(userId);
  if (!settings.vaultGit) return;
  if (!gitAvailable()) return;
  const root = vaultRoot(userId);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const envGit = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const run = (args: string[]) => spawnSync('git', args, { cwd: root, env: envGit, encoding: 'utf8', timeout: 15_000 });
  if (!fs.existsSync(path.join(root, '.git'))) {
    run(['init']);
    run(['config', 'user.name', 'Assistant vault']);
    run(['config', 'user.email', 'vault@assistant.local']);
  }
  run(['add', '-A']);
  const status = run(['status', '--porcelain']);
  if (!(status.stdout || '').trim()) return;
  run(['commit', '-m', message.slice(0, 120)]);
}

function collectDir(entries: { name: string; data: Buffer }[], root: string, prefix: string) {
  if (!fs.existsSync(root)) return;
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (ent.name === '.git') continue;
    const full = path.join(root, ent.name);
    const rel = path.join(prefix, ent.name).replace(/\\/g, '/');
    if (ent.isDirectory()) collectDir(entries, full, rel);
    else if (ent.isFile()) entries.push({ name: rel, data: fs.readFileSync(full) });
  }
}

export function zipUserVault(userId: string): Buffer {
  const bots = db.prepare('SELECT id FROM bots WHERE user_id=?').all(userId) as any[];
  for (const b of bots) rebuildBotVault(userId, b.id);
  const entries: { name: string; data: Buffer }[] = [];
  collectDir(entries, vaultRoot(userId), '');
  if (!entries.length) entries.push({ name: 'README.md', data: Buffer.from(README, 'utf8') });
  return zipStore(entries);
}

export function zipBotVault(userId: string, botId: string): Buffer {
  rebuildBotVault(userId, botId);
  const entries: { name: string; data: Buffer }[] = [];
  collectDir(entries, botVaultDir(userId, botId), '');
  if (!entries.length) entries.push({ name: 'README.md', data: Buffer.from(README, 'utf8') });
  return zipStore(entries);
}

export function listDailyNotes(botId: string): { day: string; text: string; updatedAt: number }[] {
  return (db.prepare('SELECT day, text, updated_at FROM chat_summaries WHERE bot_id=? ORDER BY day DESC LIMIT 60').all(botId) as any[])
    .map((r) => ({ day: r.day, text: r.text, updatedAt: r.updated_at }));
}
