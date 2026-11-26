import { db, now } from '../db.js';
import { env } from '../env.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { getPrivacySettings, isIncognito, isMemoryEnabled } from '../privacy-settings.js';
import { redactText } from '../redact.js';
import { getBotRow } from '../store.js';

export interface HonchoConfig {
  url: string;
  token: string;
  enabled: boolean;
}

export function honchoConfig(): HonchoConfig {
  const url = String(process.env.HONCHO_URL ?? env.honchoUrl ?? 'http://127.0.0.1:8000').trim().replace(/\/+$/, '');
  const token = String(process.env.HONCHO_TOKEN ?? env.honchoToken ?? '').trim();
  return { url, token, enabled: Boolean(url && token) };
}

export function honchoSafeId(raw: string): string {
  return String(raw ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || 'default';
}

export function workspaceIdForUser(userId: string): string {
  return `ws_${honchoSafeId(userId)}`;
}

export function userPeerId(userId: string): string {
  return `user_${honchoSafeId(userId)}`;
}

export function botPeerId(botId: string): string {
  return `bot_${honchoSafeId(botId)}`;
}

export function sessionIdForConvo(botId: string, generation: number): string {
  return `convo_${honchoSafeId(botId)}_g${Math.max(1, Math.floor(generation || 1))}`;
}

const ensuredWorkspaces = new Set<string>();
const ensuredPeers = new Set<string>();
const ensuredSessions = new Set<string>();

export function resetHonchoCache(): void {
  ensuredWorkspaces.clear();
  ensuredPeers.clear();
  ensuredSessions.clear();
}

async function honchoRequest<T = any>(method: string, path: string, body?: unknown, timeoutMs = 8000): Promise<T> {
  const cfg = honchoConfig();
  if (!cfg.url) throw new Error('Honcho URL is not configured.');
  const headers: Record<string, string> = {};
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${cfg.url}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 204) return null as T;
  const text = await res.text();
  let parsed: any = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  if (!res.ok) {
    const detail = parsed?.detail ? (typeof parsed.detail === 'string' ? parsed.detail : JSON.stringify(parsed.detail)) : (parsed?.error ?? text ?? res.statusText);
    throw new Error(`Honcho ${method} ${path} failed (${res.status}): ${String(detail).slice(0, 240)}`);
  }
  return parsed as T;
}

export interface HonchoStatus {
  configured: boolean;
  reachable: boolean;
  url: string;
  workspaceId: string | null;
  error?: string;
}

export async function honchoStatus(userId?: string): Promise<HonchoStatus> {
  const cfg = honchoConfig();
  const workspaceId = userId ? workspaceIdForUser(userId) : null;
  if (!cfg.enabled) {
    return { configured: false, reachable: false, url: cfg.url, workspaceId };
  }
  try {
    const health = await honchoRequest<{ status?: string }>('GET', '/health', undefined, 3500);
    return {
      configured: true,
      reachable: health?.status === 'ok' || Boolean(health),
      url: cfg.url,
      workspaceId,
    };
  } catch (e: any) {
    return {
      configured: true,
      reachable: false,
      url: cfg.url,
      workspaceId,
      error: e?.message ?? 'Unreachable',
    };
  }
}

export async function ensureHonchoWorkspaceAndPeers(userId: string, botId: string): Promise<{ workspaceId: string; uPeer: string; bPeer: string }> {
  const workspaceId = workspaceIdForUser(userId);
  const uPeer = userPeerId(userId);
  const bPeer = botPeerId(botId);
  const bot = getBotRow(botId);

  if (!ensuredWorkspaces.has(workspaceId)) {
    await honchoRequest('POST', '/v3/workspaces', { id: workspaceId, metadata: { userId } });
    ensuredWorkspaces.add(workspaceId);
  }
  const uKey = `${workspaceId}:${uPeer}`;
  if (!ensuredPeers.has(uKey)) {
    await honchoRequest('POST', `/v3/workspaces/${encodeURIComponent(workspaceId)}/peers`, {
      id: uPeer,
      metadata: { role: 'user', userId },
    });
    ensuredPeers.add(uKey);
  }
  const bKey = `${workspaceId}:${bPeer}`;
  if (!ensuredPeers.has(bKey)) {
    await honchoRequest('POST', `/v3/workspaces/${encodeURIComponent(workspaceId)}/peers`, {
      id: bPeer,
      metadata: { role: 'assistant', botId, name: bot?.name ?? botId },
    });
    ensuredPeers.add(bKey);
  }
  return { workspaceId, uPeer, bPeer };
}

export async function ensureHonchoSession(userId: string, botId: string, generation: number): Promise<{ workspaceId: string; sessionId: string; uPeer: string; bPeer: string }> {
  const { workspaceId, uPeer, bPeer } = await ensureHonchoWorkspaceAndPeers(userId, botId);
  const sessionId = sessionIdForConvo(botId, generation);
  const sKey = `${workspaceId}:${sessionId}`;
  if (!ensuredSessions.has(sKey)) {
    const bot = getBotRow(botId);
    await honchoRequest('POST', `/v3/workspaces/${encodeURIComponent(workspaceId)}/sessions`, {
      id: sessionId,
      metadata: { botId, botName: bot?.name ?? botId, generation },
      peers: {
        [uPeer]: { observe_me: true, observe_others: false },
        [bPeer]: { observe_me: false, observe_others: true },
      },
    });
    ensuredSessions.add(sKey);
  }
  return { workspaceId, sessionId, uPeer, bPeer };
}

function sanitizeForHoncho(userId: string, text: string): string {
  const privacy = getPrivacySettings(userId);
  return redactText(String(text ?? ''), { secrets: privacy.redactSecrets, pii: privacy.redactPii }).trim();
}

export async function syncConversationMessagesToHoncho(botId: string, generation?: number): Promise<{ synced: number; sessionId: string | null }> {
  if (!honchoConfig().enabled) return { synced: 0, sessionId: null };
  const bot = getBotRow(botId);
  if (!bot) return { synced: 0, sessionId: null };
  if (!isMemoryEnabled(botId) || isIncognito(bot.user_id)) return { synced: 0, sessionId: null };
  const gen = generation ?? bot.generation;
  if (db.prepare('SELECT 1 FROM incognito_generations WHERE bot_id=? AND generation=?').get(botId, gen)) {
    return { synced: 0, sessionId: null };
  }

  const syncState = db.prepare('SELECT last_seq FROM honcho_synced_rows WHERE bot_id=? AND generation=?').get(botId, gen) as { last_seq?: number } | undefined;
  const lastSeq = syncState?.last_seq ?? 0;

  const rows = db
    .prepare("SELECT seq, body, created_at FROM rows WHERE bot_id=? AND generation=? AND seq>? AND kind='message' ORDER BY seq ASC")
    .all(botId, gen, lastSeq) as { seq: number; body: string; created_at: number }[];
  if (!rows.length) return { synced: 0, sessionId: sessionIdForConvo(botId, gen) };

  const messages: { seq: number; content: string; role: 'user' | 'assistant'; createdAt: number }[] = [];
  for (const r of rows) {
    try {
      const b = JSON.parse(r.body);
      if (b?.type !== 'message' || b.streaming || !b.text) continue;
      const clean = sanitizeForHoncho(bot.user_id, b.text).slice(0, 24_000);
      if (!clean) continue;
      messages.push({
        seq: r.seq,
        content: clean,
        role: b.role === 'user' ? 'user' : 'assistant',
        createdAt: r.created_at,
      });
    } catch {
      /* ignore malformed row */
    }
  }
  if (!messages.length) return { synced: 0, sessionId: sessionIdForConvo(botId, gen) };

  const { workspaceId, sessionId, uPeer, bPeer } = await ensureHonchoSession(bot.user_id, botId, gen);
  let synced = 0;
  let maxSeq = lastSeq;
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    await honchoRequest('POST', `/v3/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/messages`, {
      messages: chunk.map((m) => ({
        content: m.content,
        peer_id: m.role === 'user' ? uPeer : bPeer,
        created_at: new Date(m.createdAt).toISOString(),
        metadata: { seq: m.seq, role: m.role, botId, generation: gen },
      })),
    });
    synced += chunk.length;
    maxSeq = chunk[chunk.length - 1].seq;
  }

  db.prepare(`
    INSERT INTO honcho_synced_rows(bot_id,generation,last_seq,session_id,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(bot_id,generation) DO UPDATE SET last_seq=MAX(honcho_synced_rows.last_seq, excluded.last_seq), session_id=excluded.session_id, updated_at=excluded.updated_at
  `).run(botId, gen, maxSeq, sessionId, now());

  return { synced, sessionId };
}

export async function pushMemoryToHoncho(
  userId: string,
  botId: string,
  memoryId: string,
  text: string,
  generation?: number,
): Promise<string | null> {
  if (!honchoConfig().enabled) return null;
  const clean = sanitizeForHoncho(userId, text).slice(0, 3000);
  if (!clean) return null;

  let workspaceId: string;
  let uPeer: string;
  let bPeer: string;
  let sessionId: string | null = null;
  if (typeof generation === 'number' && generation > 0) {
    const ensured = await ensureHonchoSession(userId, botId, generation);
    workspaceId = ensured.workspaceId;
    uPeer = ensured.uPeer;
    bPeer = ensured.bPeer;
    sessionId = ensured.sessionId;
  } else {
    const ensured = await ensureHonchoWorkspaceAndPeers(userId, botId);
    workspaceId = ensured.workspaceId;
    uPeer = ensured.uPeer;
    bPeer = ensured.bPeer;
  }

  const created = await honchoRequest<{ id: string; content: string }[]>(
    'POST',
    `/v3/workspaces/${encodeURIComponent(workspaceId)}/conclusions`,
    {
      conclusions: [
        {
          content: clean,
          observer_id: bPeer,
          observed_id: uPeer,
          ...(sessionId ? { session_id: sessionId } : {}),
        },
      ],
    },
  );
  const honchoId = Array.isArray(created) && created[0]?.id ? String(created[0].id) : null;
  if (honchoId) {
    db.prepare("UPDATE memories SET honcho_id=?, backend='honcho' WHERE id=?").run(honchoId, memoryId);
  }
  return honchoId;
}

export async function deleteMemoryFromHoncho(userId: string, honchoId: string | null | undefined): Promise<boolean> {
  if (!honchoConfig().enabled || !honchoId) return false;
  const workspaceId = workspaceIdForUser(userId);
  try {
    await honchoRequest('DELETE', `/v3/workspaces/${encodeURIComponent(workspaceId)}/conclusions/${encodeURIComponent(honchoId)}`);
    return true;
  } catch {
    return false;
  }
}

export async function syncBotMemoriesToHoncho(botId: string): Promise<number> {
  if (!honchoConfig().enabled) return 0;
  const bot = getBotRow(botId);
  if (!bot) return 0;
  const rows = db.prepare('SELECT id, text, generation FROM memories WHERE bot_id=? AND honcho_id IS NULL ORDER BY created_at ASC').all(botId) as { id: string; text: string; generation?: number | null }[];
  let count = 0;
  for (const r of rows) {
    try {
      const hId = await pushMemoryToHoncho(bot.user_id, botId, r.id, r.text, r.generation ?? bot.generation);
      if (hId) count++;
    } catch {
      /* best effort */
    }
  }
  return count;
}

export async function pullHonchoConclusions(userId: string, botId: string): Promise<number> {
  if (!honchoConfig().enabled || !isMemoryEnabled(botId)) return 0;
  const { workspaceId, uPeer, bPeer } = await ensureHonchoWorkspaceAndPeers(userId, botId);
  const page = await honchoRequest<{ items?: { id: string; content: string; level?: string; created_at?: string }[] }>(
    'POST',
    `/v3/workspaces/${encodeURIComponent(workspaceId)}/conclusions/list?page=1&size=100&reverse=true`,
    { filters: { observer_id: bPeer, observed_id: uPeer } },
    5000,
  );
  const items = Array.isArray(page?.items) ? page.items : [];
  if (!items.length) return 0;

  const existing = db.prepare('SELECT id, text, honcho_id FROM memories WHERE bot_id=?').all(botId) as { id: string; text: string; honcho_id?: string | null }[];
  const byHonchoId = new Set(existing.map((e) => e.honcho_id).filter(Boolean) as string[]);
  const byText = new Map(existing.map((e) => [e.text.trim().toLowerCase(), e]));

  let added = 0;
  for (const item of [...items].reverse()) {
    const content = String(item?.content ?? '').trim().slice(0, 3000);
    if (!content || !item?.id) continue;
    if (byHonchoId.has(item.id)) continue;
    const match = byText.get(content.toLowerCase());
    if (match) {
      if (!match.honcho_id) {
        db.prepare("UPDATE memories SET honcho_id=?, backend='honcho' WHERE id=?").run(item.id, match.id);
        match.honcho_id = item.id;
      }
      byHonchoId.add(item.id);
      continue;
    }
    const id = newId('mem');
    const createdAt = item.created_at ? (Date.parse(item.created_at) || now()) : now();
    const source = item.level === 'explicit' ? 'saved' : 'learned';
    db.prepare('INSERT INTO memories(id,bot_id,text,created_at,source,backend,honcho_id) VALUES (?,?,?,?,?,?,?)')
      .run(id, botId, content, createdAt, source, 'honcho', item.id);
    byHonchoId.add(item.id);
    byText.set(content.toLowerCase(), { id, text: content, honcho_id: item.id });
    added++;
  }
  if (added > 0) {
    hub.emit(userId, { type: 'memories', botId });
  }
  return added;
}

export async function queryHonchoContextLines(
  userId: string,
  botId: string,
  generation: number,
  recentQuery: string,
): Promise<string[]> {
  if (!honchoConfig().enabled) return [];
  const { workspaceId, uPeer, bPeer } = await ensureHonchoWorkspaceAndPeers(userId, botId);
  const lines: string[] = [];

  try {
    const qs = new URLSearchParams({ target: uPeer, max_conclusions: '25' });
    if (recentQuery.trim()) {
      qs.set('search_query', recentQuery.trim().slice(0, 400));
      qs.set('search_top_k', '15');
    }
    const ctx = await honchoRequest<{ representation?: string | null; peer_card?: string[] | null }>(
      'GET',
      `/v3/workspaces/${encodeURIComponent(workspaceId)}/peers/${encodeURIComponent(bPeer)}/context?${qs.toString()}`,
      undefined,
      4500,
    );
    if (Array.isArray(ctx?.peer_card)) {
      for (const cardLine of ctx.peer_card) {
        const clean = String(cardLine ?? '').trim();
        if (clean) lines.push(clean);
      }
    }
    if (typeof ctx?.representation === 'string' && ctx.representation.trim()) {
      for (const rawLine of ctx.representation.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        // Strip leading timestamp "[2026-11-16 02:10:41] " or "- " if present.
        const stripped = trimmed.replace(/^[-*]\s+/, '').replace(/^\[\d{4}-\d{2}-\d{2}[^\]]*\]\s*/, '').trim();
        if (stripped) lines.push(stripped);
      }
    }
  } catch {
    /* ignore context fetch error */
  }

  try {
    const sessionId = sessionIdForConvo(botId, generation);
    const sums = await honchoRequest<{ short_summary?: { content?: string } | null; long_summary?: { content?: string } | null }>(
      'GET',
      `/v3/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/summaries`,
      undefined,
      3500,
    );
    const summaryText = sums?.short_summary?.content ?? sums?.long_summary?.content;
    if (summaryText && summaryText.trim()) {
      lines.push(`(Honcho session summary) ${summaryText.trim()}`);
    }
  } catch {
    /* session may not exist yet */
  }

  return lines;
}

export async function deleteHonchoUserData(userId: string): Promise<void> {
  if (!honchoConfig().enabled) return;
  const workspaceId = workspaceIdForUser(userId);
  try {
    await honchoRequest('DELETE', `/v3/workspaces/${encodeURIComponent(workspaceId)}`, undefined, 5000);
    ensuredWorkspaces.delete(workspaceId);
  } catch {
    /* best effort */
  }
}
