import { db, now } from './db.js';
import { listArtifacts, readArtifact } from './artifacts.js';

export type SharedResourceType = 'memory' | 'file' | 'task';

db.exec(`CREATE TABLE IF NOT EXISTS bot_resource_shares (
  resource_type TEXT NOT NULL CHECK(resource_type IN ('memory','file','task')),
  resource_id TEXT NOT NULL,
  owner_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  target_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(resource_type,resource_id,owner_bot_id,target_bot_id),
  CHECK(owner_bot_id<>target_bot_id)
)`);

function botForUser(userId: string, botId: string) { return db.prepare('SELECT id,name FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any; }
function owned(type: SharedResourceType, ownerBotId: string, resourceId: string) {
  if (type === 'memory') return !!db.prepare('SELECT 1 FROM memories WHERE id=? AND bot_id=?').get(resourceId, ownerBotId);
  if (type === 'task') return !!db.prepare('SELECT 1 FROM tasks WHERE id=? AND bot_id=?').get(resourceId, ownerBotId);
  return listArtifacts(ownerBotId).some((file) => file.name === resourceId);
}

export function shareResource(userId: string, ownerBotId: string, type: SharedResourceType, resourceId: string, targetName: string) {
  if (!botForUser(userId, ownerBotId)) throw new Error('Invalid owner bot.');
  const target = db.prepare('SELECT id,name FROM bots WHERE user_id=? AND lower(name)=lower(?) AND COALESCE(hidden,0)=0').get(userId, targetName.trim()) as any;
  if (!target || target.id === ownerBotId) throw new Error('Bot destinataire invalide.');
  if (!owned(type, ownerBotId, resourceId)) throw new Error('This resource doesn’t belong to this bot.');
  db.prepare('INSERT OR IGNORE INTO bot_resource_shares(resource_type,resource_id,owner_bot_id,target_bot_id,created_at) VALUES (?,?,?,?,?)').run(type, resourceId, ownerBotId, target.id, now());
  return { shared: true, type, resourceId, targetBot: target.name, readOnly: true };
}

export function memoriesVisibleTo(botId: string) {
  return db.prepare(`SELECT m.id,m.text,m.created_at createdAt,m.bot_id ownerBotId,b.name ownerBotName,CASE WHEN m.bot_id=? THEN 0 ELSE 1 END shared
    FROM memories m JOIN bots b ON b.id=m.bot_id
    WHERE m.bot_id=? OR EXISTS(SELECT 1 FROM bot_resource_shares s WHERE s.resource_type='memory' AND s.resource_id=m.id AND s.owner_bot_id=m.bot_id AND s.target_bot_id=?)
    ORDER BY m.created_at DESC`).all(botId, botId, botId) as any[];
}

export function tasksVisibleTo(botId: string) {
  return db.prepare(`SELECT t.*,b.name owner_bot_name,CASE WHEN t.bot_id=? THEN 0 ELSE 1 END shared
    FROM tasks t JOIN bots b ON b.id=t.bot_id
    WHERE t.bot_id=? OR EXISTS(SELECT 1 FROM bot_resource_shares s WHERE s.resource_type='task' AND s.resource_id=t.id AND s.owner_bot_id=t.bot_id AND s.target_bot_id=?)
    ORDER BY t.updated_at DESC`).all(botId, botId, botId) as any[];
}

export function filesVisibleTo(botId: string) {
  const own = listArtifacts(botId).map((file) => ({ ...file, ownerBotId: botId, ownerBotName: null, shared: false }));
  const shared = db.prepare(`SELECT s.resource_id name,s.owner_bot_id ownerBotId,b.name ownerBotName FROM bot_resource_shares s JOIN bots b ON b.id=s.owner_bot_id WHERE s.resource_type='file' AND s.target_bot_id=?`).all(botId) as any[];
  return [...own, ...shared.flatMap((item) => listArtifacts(item.ownerBotId).filter((file) => file.name === item.name).map((file) => ({ ...file, ...item, shared: true })))];
}

export function readVisibleFile(botId: string, name: string, ownerBotName?: string) {
  if ((!ownerBotName || !ownerBotName.trim()) && listArtifacts(botId).some((file) => file.name === name)) return { content: readArtifact(botId, name), ownerBotId: botId, shared: false };
  const share = db.prepare(`SELECT s.owner_bot_id ownerBotId FROM bot_resource_shares s JOIN bots b ON b.id=s.owner_bot_id WHERE s.resource_type='file' AND s.resource_id=? AND s.target_bot_id=? AND (?='' OR lower(b.name)=lower(?))`).get(name, botId, ownerBotName?.trim() ?? '', ownerBotName?.trim() ?? '') as any;
  if (!share) throw new Error('File not found or not shared with this bot.');
  return { content: readArtifact(share.ownerBotId, name), ownerBotId: share.ownerBotId, shared: true };
}

export function sharedResourceContext(botId: string) {
  const memories = memoriesVisibleTo(botId).filter((item) => item.shared).map((item) => `- Memory from ${item.ownerBotName}: ${item.text}`);
  const tasks = tasksVisibleTo(botId).filter((item) => item.shared).map((item) => `- Task from ${item.owner_bot_name}: ${item.title} [${item.state}]`);
  const files = filesVisibleTo(botId).filter((item) => item.shared).map((item) => `- File from ${item.ownerBotName}: ${item.name}`);
  return [...memories, ...tasks, ...files].join('\n');
}
