import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { env } from './env.js';

const dataRoot = path.dirname(env.dbPath);
export const backupRoot = path.join(dataRoot, 'backups');

function archiveName() { return `assistant-${new Date().toISOString().replace(/[:.]/g, '-')}.tar.gz`; }

export async function createBackup(destination = path.join(backupRoot, archiveName())): Promise<string> {
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-backup-')); process.umask(0o077);
  try {
    const staged = path.join(temp, 'data');
    fs.cpSync(dataRoot, staged, { recursive: true, filter: (source) => {
      const rel = path.relative(dataRoot, source); if (!rel) return true;
      const first = rel.split(path.sep)[0]; const base = path.basename(source);
      return first !== 'backups' && source !== env.dbPath && base !== `${path.basename(env.dbPath)}-wal` && base !== `${path.basename(env.dbPath)}-shm`;
    } });
    fs.mkdirSync(staged, { recursive: true, mode: 0o700 });
    const source = new Database(env.dbPath, { readonly: true }); await source.backup(path.join(staged, path.basename(env.dbPath))); source.close();
    fs.writeFileSync(path.join(temp, 'BACKUP-INFO.json'), JSON.stringify({ version: 2, createdAt: new Date().toISOString(), database: path.basename(env.dbPath), containsCredentials: true }));
    const result = spawnSync('tar', ['-czf', destination, '-C', temp, '.'], { stdio: 'ignore' });
    if (result.status !== 0) throw new Error('Backup archive failed');
    fs.chmodSync(destination, 0o600); return destination;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

export function pruneBackups(keep = 7) {
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const archives = fs.readdirSync(backupRoot).filter((name) => /^assistant-.*\.tar\.gz$/.test(name)).map((name) => ({ name, mtime: fs.statSync(path.join(backupRoot, name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  for (const archive of archives.slice(keep)) fs.unlinkSync(path.join(backupRoot, archive.name));
  return archives.slice(0, keep).map((archive) => archive.name);
}

const localDateHour = () => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
};

export function startNightlyBackups() {
  let running = false; const marker = path.join(backupRoot, '.last-nightly');
  const tick = async () => {
    if (running) return; const { date, hour } = localDateHour(); if (hour < 2) return;
    fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === date) return;
    running = true;
    try { const archive = await createBackup(); pruneBackups(7); fs.writeFileSync(marker, date, { mode: 0o600 }); console.log(`[backup] nightly backup created: ${path.basename(archive)}`); }
    catch (error) { console.warn('[backup] nightly backup failed:', (error as Error).message); }
    finally { running = false; }
  };
  void tick(); const timer = setInterval(() => void tick(), 15 * 60_000); timer.unref(); return () => clearInterval(timer);
}
