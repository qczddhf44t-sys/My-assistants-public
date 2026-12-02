import { createHash } from 'node:crypto';
import { Composio } from '@composio/core';
import { OpenAIResponsesProvider } from '@composio/openai';
import { decryptConnector, encryptConnector } from './connector-crypto.js';
import { db, now } from './db.js';
import { env } from './env.js';
import type { Toolkit } from './types.js';

db.exec(`CREATE TABLE IF NOT EXISTS composio_keys (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  encrypted_key TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`);

const clientCache = new Map<string, Composio<OpenAIResponsesProvider>>();
function clientForKey(apiKey: string): Composio<OpenAIResponsesProvider> {
  const hash = createHash('sha256').update(apiKey).digest('hex');
  const cached = clientCache.get(hash);
  if (cached) return cached;
  const client = new Composio({ apiKey, provider: new OpenAIResponsesProvider() });
  clientCache.set(hash, client);
  return client;
}

export function composioKeyFor(userId?: string): { key: string; source: 'ui' | 'env' | null } {
  if (userId) {
    const row = db.prepare('SELECT encrypted_key FROM composio_keys WHERE user_id=?').get(userId) as { encrypted_key: string } | undefined;
    if (row) {
      try {
        const saved = decryptConnector<{ apiKey?: string }>(row.encrypted_key);
        if (saved?.apiKey?.trim()) return { key: saved.apiKey.trim(), source: 'ui' };
      } catch { /* ignore corrupted key */ }
    }
  }
  if (env.composioKey) return { key: env.composioKey, source: 'env' };
  return { key: '', source: null };
}

export async function saveComposioKey(userId: string, apiKey: string): Promise<void> {
  const trimmed = apiKey.trim();
  if (trimmed.length < 10) throw new Error('Enter a valid Composio API key.');
  const res = await fetch(`${REST}/toolkits?limit=1`, { headers: { 'x-api-key': trimmed } });
  if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? 'That Composio API key was rejected. Check the key and try again.' : `Composio check failed (${res.status}).`);
  db.prepare('INSERT INTO composio_keys(user_id, encrypted_key, updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET encrypted_key=excluded.encrypted_key, updated_at=excluded.updated_at')
    .run(userId, encryptConnector({ apiKey: trimmed }), now());
  sessionCache.delete(userId);
  catalogCache = null;
}

export function deleteComposioKey(userId: string): void {
  db.prepare('DELETE FROM composio_keys WHERE user_id=?').run(userId);
  sessionCache.delete(userId);
  catalogCache = null;
}

export const composio = env.composioKey ? clientForKey(env.composioKey) : new Proxy({} as Composio, {get:()=>{throw new Error('Connected apps are not configured');}});

const REST = 'https://backend.composio.dev/api/v3.1';
async function rest<T = any>(path: string, apiKey: string): Promise<T> {
  const res = await fetch(`${REST}${path}`, { headers: { 'x-api-key': apiKey } });
  if (!res.ok) throw new Error(`Composio ${path}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

// ---------- catalog (cached) ----------

type CatalogItem = Omit<Toolkit, 'connected'>;
let catalogCache: { keyHash: string; at: number; items: CatalogItem[] } | null = null;

export async function catalog(userId?: string): Promise<CatalogItem[]> {
  const { key } = composioKeyFor(userId);
  if (!key) return [];
  const keyHash = createHash('sha256').update(key).digest('hex');
  if (catalogCache?.keyHash === keyHash && Date.now() - catalogCache.at < 3600_000) return catalogCache.items;
  const items: CatalogItem[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const r = await rest<any>(`/toolkits?sort_by=usage&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, key);
    for (const t of r.items ?? []) {
      items.push({
        slug: t.slug,
        name: t.name,
        logo: t.meta?.logo,
        description: t.meta?.description,
        categories: (t.meta?.categories ?? []).map((c: any) => c.name ?? c.id),
        managedAuth: (t.composio_managed_auth_schemes ?? []).length > 0,
        noAuth: !!t.no_auth,
      });
    }
    cursor = r.next_cursor;
    if (!cursor) break;
  }
  catalogCache = { keyHash, at: Date.now(), items };
  return items;
}

export async function toolkitInfo(slug: string, userId?: string): Promise<CatalogItem | undefined> {
  return (await catalog(userId)).find((t) => t.slug === slug);
}

// ---------- per-user connections ----------

export async function connectedToolkits(userId: string): Promise<Set<string>> {
  const { key } = composioKeyFor(userId);
  if (!key) return new Set();
  const r = await clientForKey(key).connectedAccounts.list({ userIds: [userId], statuses: ['ACTIVE'] } as any);
  const items: any[] = (r as any).items ?? [];
  return new Set(items.map((i) => i.toolkit?.slug ?? i.toolkitSlug).filter(Boolean));
}

export async function connectionsDetail(userId: string) {
  const { key } = composioKeyFor(userId);
  if (!key) return [];
  const r = await clientForKey(key).connectedAccounts.list({ userIds: [userId] } as any);
  return ((r as any).items ?? []).map((i: any) => ({ id: i.id, toolkit: i.toolkit?.slug ?? i.toolkitSlug, status: i.status }));
}

export async function disconnect(userId: string, toolkit: string) {
  const { key } = composioKeyFor(userId);
  if (!key) return;
  const client = clientForKey(key);
  for (const c of await connectionsDetail(userId)) {
    if (c.toolkit === toolkit) await client.connectedAccounts.delete(c.id);
  }
  sessionCache.delete(userId);
}

// ---------- sessions (tool router) ----------

const sessionCache = new Map<string, any>();

export async function sessionFor(userId: string): Promise<any> {
  const { key } = composioKeyFor(userId);
  if (!key) throw new Error("Connected apps are not configured. Add a Composio API key in Connected apps.");
  const cached = sessionCache.get(userId);
  if (cached) return cached;
  const client = clientForKey(key);
  const row = db.prepare('SELECT session_id FROM composio_sessions WHERE user_id=?').get(userId) as any;
  let session: any;
  if (row) {
    try { session = await client.use(row.session_id); } catch { session = null; }
  }
  if (!session) {
    session = await client.create(userId, { manageConnections: false } as any);
    db.prepare('INSERT OR REPLACE INTO composio_sessions(user_id, session_id) VALUES (?,?)').run(userId, session.sessionId);
  }
  sessionCache.set(userId, session);
  return session;
}

/** Start a connect flow; returns the hosted Connect Link URL. */
export class AppConnectionSetupError extends Error {}

export async function startConnect(userId: string, toolkit: string, callbackUrl: string, shopifyAuthConfigId?: string): Promise<{ redirectUrl: string; connectedAccountId?: string }> {
  const session = await sessionFor(userId);
  if (toolkit === 'shopify') {
    const client = clientForKey(composioKeyFor(userId).key);
    const configs = session.config.auth_configs ?? {};
    let id = shopifyAuthConfigId || configs.shopify;
    if (!id) {
      const { items, nextCursor } = await client.authConfigs.list({ toolkit: 'shopify', isComposioManaged: false });
      if (items.length !== 1 || nextCursor) {
        throw new AppConnectionSetupError(items.length
          ? 'Enter the Shopify auth config ID for the store you want to connect.'
          : 'Create a Shopify OAuth config in this Composio project, then retry.');
      }
      id = items[0].id;
    }

    const config = await client.authConfigs.get(id).catch(() => null);
    if (config?.toolkit.slug.toLowerCase() !== 'shopify' || config.status !== 'ENABLED' || config.authScheme !== 'OAUTH2' || config.isComposioManaged || config.isEnabledForToolRouter === false) {
      throw new AppConnectionSetupError('Use an enabled Shopify OAuth config from this Composio project with session access.');
    }
    if (configs.shopify !== id) await session.update({ authConfigs: { ...configs, shopify: id } });
  }
  const req = await session.authorize(toolkit, { callbackUrl });
  return { redirectUrl: req.redirectUrl, connectedAccountId: req.id };
}

/** OpenAI-Responses-format function tools for this user's Composio session (meta tools). */
export async function composioTools(userId: string): Promise<any[]> {
  if (!composioKeyFor(userId).key) return [];
  try {
    const session = await sessionFor(userId);
    const tools = await session.tools();
    return Array.isArray(tools) ? tools : [];
  } catch (e) {
    console.warn('[composio] tools unavailable', (e as Error).message);
    return [];
  }
}

export async function executeComposio(userId: string, name: string, args: Record<string, unknown>) {
  const session = await sessionFor(userId);
  const r = await session.execute(name, args);
  return r as { data?: unknown; error?: unknown; resultType?: string; logId?: string };
}

/** Which inner tool slugs a Composio meta-tool call would run (for approval checks). */
export function innerToolSlugs(name: string, args: any): string[] {
  if (name === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
    const list = args?.tools ?? args?.tool_calls ?? args?.actions ?? [];
    return (Array.isArray(list) ? list : []).map((t: any) => String(t.tool_slug ?? t.slug ?? t.name ?? t.tool ?? '')).filter(Boolean);
  }
  if (name.startsWith('COMPOSIO_')) return [];
  return [name];
}

const READ_RE = /_(GET|LIST|SEARCH|FETCH|FIND|READ|RETRIEVE|QUERY|LOOKUP|CHECK|DESCRIBE|VIEW|COUNT)(_|$)/;
export const isReadOnlySlug = (slug: string) => READ_RE.test(slug.toUpperCase());

// ---------- sign-in via Composio-managed Google (Gmail) connection ----------

export async function startGoogleLogin(provisionalUserId: string, callbackUrl: string) {
  const session = await composio.create(provisionalUserId, { manageConnections: false } as any);
  const req = await (session as any).authorize('gmail', { callbackUrl });
  return { redirectUrl: req.redirectUrl as string, connectedAccountId: req.id as string | undefined };
}

export async function googleProfile(connectedAccountId: string): Promise<{ email: string; name?: string }> {
  const r: any = await composio.tools.proxyExecute({
    endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
    method: 'GET',
    connectedAccountId,
  } as any);
  const data = r?.data ?? r;
  const email = data?.emailAddress ?? data?.email;
  if (!email) throw new Error(`Could not read Google profile: ${JSON.stringify(r).slice(0, 300)}`);
  return { email, name: undefined };
}

export async function deleteConnection(id: string) {
  try { await composio.connectedAccounts.delete(id); } catch { /* ignore */ }
}
