import { db, now } from './db.js';
import { encryptConnector } from './connector-crypto.js';
import { newId } from './lib/ids.js';

export type ConnectorKind = 'calendar' | 'email' | 'web_search' | 'github';
export interface ConnectorRow {
  id: string;
  kind: ConnectorKind;
  label: string;
  enabled: number;
  is_primary: number;
  encrypted_config: string;
  allowed_bot_ids: string | null;
}

const schema = `
  CREATE TABLE IF NOT EXISTS private_connectors (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 0,
    is_primary INTEGER NOT NULL DEFAULT 0,
    encrypted_config TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS private_connector_primary
    ON private_connectors(user_id, kind) WHERE is_primary=1;
`;

db.transaction(() => {
  const cols = db.prepare('PRAGMA table_info(private_connectors)').all() as { name: string }[];
  if (cols.length && !cols.some((c) => c.name === 'id')) {
    db.exec('ALTER TABLE private_connectors RENAME TO private_connectors_legacy');
    db.exec(schema);
    db.exec(`
      INSERT INTO private_connectors(id,user_id,kind,enabled,is_primary,encrypted_config,created_at,updated_at)
      SELECT 'conn_' || lower(hex(randomblob(12))),user_id,kind,enabled,1,encrypted_config,updated_at,updated_at
        FROM private_connectors_legacy;
      DROP TABLE private_connectors_legacy;
    `);
  } else {
    db.exec(schema);
  }
  const currentCols = db.prepare('PRAGMA table_info(private_connectors)').all() as { name: string }[];
  if (!currentCols.some((c) => c.name === 'allowed_bot_ids')) {
    db.exec('ALTER TABLE private_connectors ADD COLUMN allowed_bot_ids TEXT');
  }
}).immediate();

export function parseAllowedBotIds(raw: string | null | undefined): string[] | null {
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
  } catch { /* fallback to restricted empty set on corrupt JSON */ }
  return [];
}

export function isConnectorAllowedForBot(row: Pick<ConnectorRow, 'allowed_bot_ids'>, botId?: string): boolean {
  if (botId === undefined) return true;
  const allowed = parseAllowedBotIds(row.allowed_bot_ids);
  return allowed === null || allowed.includes(botId);
}

const ordering = 'ORDER BY enabled DESC, is_primary DESC, created_at ASC, rowid ASC';
export function connectorRows(userId: string, kind: ConnectorKind): ConnectorRow[] {
  return db.prepare(`SELECT * FROM private_connectors WHERE user_id=? AND kind=? ${ordering}`).all(userId, kind) as ConnectorRow[];
}

export function connectorRow(userId: string, kind: ConnectorKind, accountId?: string): ConnectorRow | undefined {
  if (accountId === undefined) {
    return db.prepare(`SELECT * FROM private_connectors WHERE user_id=? AND kind=? ${ordering} LIMIT 1`).get(userId, kind) as ConnectorRow | undefined;
  }
  return db.prepare('SELECT * FROM private_connectors WHERE user_id=? AND kind=? AND id=?').get(userId, kind, accountId) as ConnectorRow | undefined;
}

export class ConnectorNotFound extends Error {
  constructor() { super('Connection not found.'); }
}

function assignPrimary(userId: string, kind: ConnectorKind, id: string) {
  db.prepare('UPDATE private_connectors SET is_primary=0 WHERE user_id=? AND kind=? AND is_primary=1').run(userId, kind);
  db.prepare('UPDATE private_connectors SET is_primary=1 WHERE user_id=? AND kind=? AND id=?').run(userId, kind, id);
}

function ensurePrimary(userId: string, kind: ConnectorKind) {
  const selected = connectorRow(userId, kind);
  if (selected && !selected.is_primary) assignPrimary(userId, kind, selected.id);
}

export interface SaveConnectorOptions { create?: boolean; id?: string; label?: string }

export function storeConnector(userId: string, kind: ConnectorKind, config: unknown, enabled: boolean, options: SaveConnectorOptions) {
  const encrypted = encryptConnector(config);
  db.transaction(() => {
    const target = options.create ? undefined : connectorRow(userId, kind, options.id);
    const timestamp = now();
    if (target) {
      db.prepare('UPDATE private_connectors SET encrypted_config=?,enabled=?,label=?,updated_at=? WHERE id=? AND user_id=? AND kind=?')
        .run(encrypted, Number(enabled), options.label?.trim() ?? target.label, timestamp, target.id, userId, kind);
    } else {
      if (options.id !== undefined) throw new ConnectorNotFound();
      db.prepare('INSERT INTO private_connectors(id,user_id,kind,label,enabled,encrypted_config,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(newId('conn'), userId, kind, options.label?.trim() ?? '', Number(enabled), encrypted, timestamp, timestamp);
    }
    ensurePrimary(userId, kind);
  }).immediate();
}

export function toggleStoredConnector(userId: string, kind: ConnectorKind, enabled: boolean, id?: string) {
  db.transaction(() => {
    const target = connectorRow(userId, kind, id);
    if (!target) throw new ConnectorNotFound();
    db.prepare('UPDATE private_connectors SET enabled=?,updated_at=? WHERE id=? AND user_id=? AND kind=?')
      .run(Number(enabled), now(), target.id, userId, kind);
    ensurePrimary(userId, kind);
  }).immediate();
}

export function selectStoredConnector(userId: string, kind: ConnectorKind, id: string) {
  db.transaction(() => {
    const target = connectorRow(userId, kind, id);
    if (!target) throw new ConnectorNotFound();
    if (!target.enabled) throw new Error('Enable this connection before making it primary.');
    assignPrimary(userId, kind, id);
  }).immediate();
}

export function setStoredConnectorBots(userId: string, kind: ConnectorKind, id: string, allowedBotIds: string[] | null) {
  db.transaction(() => {
    const target = connectorRow(userId, kind, id);
    if (!target) throw new ConnectorNotFound();
    const encoded = allowedBotIds === null ? null : JSON.stringify([...new Set(allowedBotIds)]);
    db.prepare('UPDATE private_connectors SET allowed_bot_ids=?,updated_at=? WHERE id=? AND user_id=? AND kind=?')
      .run(encoded, now(), target.id, userId, kind);
  }).immediate();
}

export function deleteStoredConnector(userId: string, kind: ConnectorKind, id?: string) {
  db.transaction(() => {
    const target = connectorRow(userId, kind, id);
    if (!target) {
      if (id !== undefined) throw new ConnectorNotFound();
      return;
    }
    db.prepare('DELETE FROM private_connectors WHERE user_id=? AND kind=? AND id=?').run(userId, kind, target.id);
    ensurePrimary(userId, kind);
  }).immediate();
}
