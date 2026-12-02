import fs from 'node:fs';
import path from 'node:path';
import { env } from './env.js';
export function artifactDir(botId: string) {
  if (!/^(bot|sub)_[a-zA-Z0-9_-]+$/.test(botId)) throw new Error('Invalid bot');
  const dir = path.join(env.filesPath, botId); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir;
}
export function saveArtifact(botId: string, filename: string, content: string | Buffer, maxBytes = 5_000_000) {
  const name = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  if (!name || name.startsWith('.') || Buffer.byteLength(content) > maxBytes) throw new Error(`Use a visible filename and at most ${maxBytes / 1_000_000} MB`);
  const dest = path.join(artifactDir(botId), name);
  // Deliverables never silently replace an earlier result.
  const unique = fs.existsSync(dest) ? `${Date.now()}-${name}` : name;
  fs.writeFileSync(path.join(artifactDir(botId), unique), content, { flag: 'wx', mode: 0o600 });
  return { ok: true, name: unique, url: `/api/bots/${encodeURIComponent(botId)}/artifacts/${encodeURIComponent(unique)}` };
}
export function listArtifacts(botId: string) {
  return fs.readdirSync(artifactDir(botId)).filter(name => !name.startsWith('.')).map(name => {
    const s = fs.lstatSync(path.join(artifactDir(botId), name));
    return { name, size: s.size, modifiedAt: s.mtimeMs, isDir: s.isDirectory() };
  }).filter(f => !f.isDir);
}
export function readArtifact(botId: string, name: string) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(name)) throw new Error('Invalid filename');
  const file = path.join(artifactDir(botId), name);
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Symlink not allowed');
  return fs.readFileSync(file);
}
