import type { Bot, ComputerState, LiveState, MemoryBackend, Routine, Row, Toolkit, User } from '@shared/types';

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export interface AppsResponse { configured?: boolean; source?: 'ui' | 'env' | null; apps: Toolkit[]; connected: string[]; connectedApps?: Toolkit[]; featuredApps?: Toolkit[]; categories: string[]; total: number }

export interface RoomMember { id: string; name: string; label: string; avatarShape: string; avatarColor: string }
export interface SavedSecret { name: string; label: string; createdAt: number; updatedAt: number }
export interface ConversationHit { botId: string; botName: string; seq: number; createdAt: number; text: string }

export const api = {
  me: () => req<{ user: User | null; devLogin: boolean }>('GET', '/auth/me'),
  devLogin: (email: string, name?: string) => req<{ ok: true }>('POST', '/auth/dev', { email, name }),
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),

  bots: () => req<{ bots: Bot[]; live: LiveState[] }>('GET', '/bots'),
  createBot: (b: Pick<Bot, 'name' | 'avatarShape' | 'avatarColor' | 'mode'> & { memoryBackend?: MemoryBackend }) => req<{ bot: Bot }>('POST', '/bots', b),
  markRead: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/read`),
  rows: (id: string) => req<{ generation: number; rows: Row[] }>('GET', `/bots/${id}/rows`),
  send: (id: string, text: string, attachments: {name:string}[] = []) => req<{ row: Row }>('POST', `/bots/${id}/messages`, { text, attachments }),
  interrupt: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/interrupt`),
  fresh: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/fresh`),
  /** Per-chat model. provider '' clears it so the chat follows the global default. */
  setChatModel: (id: string, provider: string, model = '', accountId = '', task = '') => req<{ bot: Bot }>('PUT', `/bots/${id}/model`, { provider, model, accountId, task }),
  /** Switch where memory is kept for an Agent ('agent') or Conversation ('convo') or both ('both'). */
  setMemoryBackend: (id: string, backend: MemoryBackend | 'inherit', scope: 'agent' | 'convo' | 'both' = 'agent', generation?: number) =>
    req<{
      bot: Bot;
      settings: { memoryBackend: MemoryBackend; conversationMemoryBackend: MemoryBackend; conversationMemoryInherited: boolean; generation: number };
      honcho: { configured: boolean; reachable: boolean; url: string; workspaceId: string | null; error?: string };
    }>('PUT', `/bots/${id}/memory-backend`, { backend, scope, ...(generation !== undefined ? { generation } : {}) }),
  conversationSearch: (query: string) => req<{ results: ConversationHit[] }>('GET', `/search/conversations?q=${encodeURIComponent(query)}`),
  onboarding: () => req<{ completed: boolean }>('GET', '/onboarding'),
  completeOnboarding: () => req<{ ok: true }>('POST', '/onboarding/complete'),

  approve: (approvalId: string, decision: 'allow' | 'always' | 'deny') => req<{ ok: true }>('POST', `/approvals/${approvalId}`, { decision }),
  answer: (id: string, seq: number, answer: string) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/answer`, { answer }),
  dismiss: (id: string, seq: number) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/dismiss`),
  /** Sends the value straight to the server's encrypted per-Bot store; it never becomes a chat message. */
  submitSecret: (id: string, seq: number, value: string) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/secret`, { value }),
  secrets: (id: string) => req<{ secrets: SavedSecret[] }>('GET', `/bots/${id}/secrets`),
  deleteSecret: (id: string, name: string) => req<{ ok: true; secrets: SavedSecret[] }>('DELETE', `/bots/${id}/secrets/${encodeURIComponent(name)}`),

  routines: (id: string) => req<{ routines: Routine[] }>('GET', `/bots/${id}/routines`),
  setRoutine: (rid: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${rid}`, { enabled }),

  pasteDesktop: (id: string, session: string, text: string, terminal: boolean) =>
    req<{ ok: boolean }>('POST', `/bots/${encodeURIComponent(id)}/desktop/paste`, { session, text, terminal }),
  computer: () => req<{ computer: ComputerState }>('GET', '/computer'),
  ensureComputer: () => req<{ computer: ComputerState }>('POST', '/computer/ensure'),

  apps: (search = '', category = '') => req<AppsResponse>('GET', `/apps?search=${encodeURIComponent(search)}&category=${encodeURIComponent(category)}`),
  saveComposioKey: (apiKey: string) => req<{ ok: true; configured: boolean; source: 'ui' }>('PUT', '/apps/composio', { apiKey }),
  deleteComposioKey: () => req<{ ok: true; configured: boolean; source: 'ui' | 'env' | null }>('DELETE', '/apps/composio'),
  connect: (slug: string, botId?: string, seq?: number, authConfigId?: string) =>
    req<{ redirectUrl: string }>('POST', `/apps/${encodeURIComponent(slug)}/connect`, { botId, seq, authConfigId }),
  disconnect: (slug: string) => req<{ ok: true }>('DELETE', `/apps/${slug}`),

  roomMembers: (id: string) => req<{ members: RoomMember[] }>('GET', `/rooms/${id}/members`),
  setRoomMembers: (id: string, botIds: string[]) => req<{ ok: true; members: string[] }>('PUT', `/rooms/${id}/members`, { botIds }),
  createRoom: (name: string, botIds: string[]) => req<{ id: string }>('POST', '/rooms', { name, botIds }),
};

/** Open a Composio redirect in a centered popup. */
export function openPopup(url: string) {
  const w = 520, h = 680;
  const left = window.screenX + (window.outerWidth - w) / 2;
  const top = window.screenY + (window.outerHeight - h) / 2;
  return window.open(url, 'grokbot-connect', `width=${w},height=${h},left=${left},top=${top}`);
}
