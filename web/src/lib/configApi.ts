import type { Bot, ComputerState, LibraryFile, Memory, MemoryBackend, Routine, Skill, Task, Toolkit } from '@shared/types';
import { ApiError } from './api';
import type { ModelTaskId, RankEntry, RankingsPayload } from './modelRankings';
import type { UsageReportLike } from './chatModels';

export interface AiAccount {
  id: string;
  provider: string;
  kind: string;
  authMode?: 'oauth' | 'api_key' | 'both';
  activeAuth?: 'oauth' | 'api_key' | null;
  hasApiKey?: boolean;
  hasGoogleSignIn?: boolean;
  entitlement?: string | null;
  label: string;
  identity?: string | null;
  model: string;
  models: { id: string; displayName: string; available?: boolean; hint?: string }[];
  state: string;
  connected: boolean;
  lastTestedAt: number | null;
  error: string | null;
  warning?: string;
}

async function req<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    signal,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  return res.json() as Promise<T>;
}

export interface BotSettingsBundle {
  memories: Memory[];
  skills: Skill[];
  routines: Routine[];
  tasks: Task[];
  memory: { lastConsolidatedAt: number | null; historyChars: number; compactAtChars: number; lastCompaction: { method: string; created_at: number } | null };
  memoryBackends: { memoryBackend: MemoryBackend; conversationMemoryBackend: MemoryBackend; conversationMemoryInherited: boolean; generation?: number };
  honcho: { configured: boolean; reachable: boolean; url: string; workspaceId: string | null; error?: string };
}

export interface LibraryListing { status: 'ok' | 'asleep' | 'error'; path: string; files: LibraryFile[]; error?: string }

export interface ComputerDetails {
  computer: ComputerState;
  screens: { botId: string; screenId: string; lastUsedAt: number }[];
  hibernation: { idleMinutes: number; viewers: number; dryRun: boolean };
}
export type ServerMetricsRange = '1d' | '1w' | '1m';
export interface ServerMetricPoint {
  ts: number;
  ramUsedBytes: number;
  ramTotalBytes: number;
  ramFreeBytes: number;
  ramPercent: number;
  ssdUsedBytes: number;
  ssdTotalBytes: number;
  ssdFreeBytes: number;
  ssdPercent: number;
}
export interface ServerMetricsPayload {
  host: {
    hostname: string;
    platform: string;
    arch: string;
    uptimeSeconds: number;
    cpuCount: number;
  };
  live: ServerMetricPoint;
  range: ServerMetricsRange;
  windowMs: number;
  retentionDays: number;
  points: ServerMetricPoint[];
  stats: {
    sampleCount: number;
    oldestSampleTs: number;
    ramPeakPercent: number;
    ramAvgPercent: number;
    ramMinPercent: number;
    ssdPeakPercent: number;
    ssdAvgPercent: number;
    ssdMinPercent: number;
  };
}
export type WebSearchProvider = 'tavily' | 'serper' | 'brave' | 'searxng';
export interface WebSearchBudget {
  provider: 'tavily' | 'serper';
  monthlyLimit: number | null;
  used: number;
  resetsAt: number;
}
export type ConnectorKind = 'calendar' | 'email' | 'web_search' | 'github';
export interface MailServers {
  imapHost: string; imapPort: number; imapSecure: boolean;
  smtpHost: string; smtpPort: number; smtpSecure: boolean;
}
export interface EmailSetup extends MailServers {
  email: string; username: string; password: string; smtpUsername?: string; smtpPassword?: string;
}
export interface ConnectorAccount extends Partial<MailServers> {
  id: string; label: string; enabled: boolean; primary: boolean;
  allowedBotIds?: string[] | null;
  address?: string; authType?: 'password' | 'microsoft'; username?: string; smtpUsername?: string; login?: string | null; provider?: WebSearchProvider;
}
interface ConnectorInputs {
  calendar: { url: string }; email: EmailSetup; web_search: { provider: WebSearchProvider; apiKey?: string; baseUrl?: string }; github: { token: string };
}
export interface ConnectorStatus {
  calendar: { configured: boolean; enabled: boolean; accounts: ConnectorAccount[] };
  email: { configured: boolean; enabled: boolean; address: string | null; accounts: ConnectorAccount[] };
  webSearch: { configured: boolean; enabled: boolean; provider: WebSearchProvider | null; source: 'ui' | 'env' | null; envProvider: WebSearchProvider | null; accounts: ConnectorAccount[] };
  github: { configured: boolean; enabled: boolean; login: string | null; accounts: ConnectorAccount[] };
  google?: { connected: boolean; email: string | null; gmail: boolean; calendar: boolean };
}
export interface GoogleClientSummary { id: string; label: string; clientIdHint: string; source: 'ui' | 'env'; isDefault: boolean }
export interface GoogleAccountSummary { id: string; clientId: string | null; email: string; isPrimary: boolean; connectedAt: number | null; tokenIssuedAt: number | null; expiresAt: number | null; daysRemaining: number | null; needsReconnect: boolean; reconnectReason: 'expired' | 'expiring_soon' | null; gmail: boolean; calendar: boolean }
export interface GoogleStatus { clients: GoogleClientSummary[]; clientConfigured: boolean; clientSource: 'ui' | 'env' | null; clientIdHint: string | null; connected: boolean; email: string | null; connectedAt: number | null; tokenIssuedAt: number | null; expiresAt: number | null; daysRemaining: number | null; needsReconnect: boolean; reconnectReason: 'expired' | 'expiring_soon' | null; gmail: boolean; calendar: boolean; accounts?: GoogleAccountSummary[]; redirectUri: string; testingModeNote: string }
export type LlmProviderId = 'chatgpt' | 'antigravity' | 'claude' | 'gemini' | 'custom';
export type LlmKeyProviderId = 'claude' | 'gemini' | 'custom';
export interface LlmModelOption { id: string; displayName: string }
export interface CustomLlmPreset { id: string; name: string; baseUrl: string; model: string }
export interface LlmProviderStatus { connected: boolean; model: string | null; models: LlmModelOption[]; selectable?: boolean; label?: string; billingNote?: string; baseUrl?: string | null; displayName?: string | null; presets?: CustomLlmPreset[] }
export interface LlmStatus { chatgpt?: LlmProviderStatus; claude: LlmProviderStatus; gemini: LlmProviderStatus; custom?: LlmProviderStatus; defaultProvider: LlmProviderId; defaultModel: string | null; showPaidProviders?: boolean }
export interface CustomLlmFields { baseUrl?: string; displayName?: string }

export type BotPatch = Partial<Pick<Bot, 'name' | 'label' | 'description' | 'instructions' | 'avatarShape' | 'avatarColor' | 'effort' | 'mode' | 'ttsVoice' | 'voiceProvider' | 'voice' | 'llmAccountId' | 'llmProvider' | 'llmModel' | 'llmTask' | 'memoryEnabled' | 'memoryBackend' | 'permissionMode' | 'actionGate' | 'macControl'>> & {
  conversationMemoryBackend?: MemoryBackend | 'inherit';
};

export type SharingProvider = 'chatgpt' | 'gemini' | 'claude' | 'custom';
export interface ProviderSharing { memory: boolean; toolResults: boolean }
export interface PrivacySettings {
  incognito: boolean;
  showPaidProviders: boolean;
  chatRetentionDays: number | null;
  vaultGit: boolean;
  redactSecrets: boolean;
  redactPii: boolean;
  providerSharing: Record<SharingProvider, ProviderSharing>;
}
export type PrivacyPatch = Partial<Omit<PrivacySettings, 'providerSharing'>> & { providerSharing?: Partial<Record<SharingProvider, Partial<ProviderSharing>>> };
export interface PrivacyBotMemoryFlag {
  id: string;
  name: string;
  memoryEnabled: boolean;
  memoryBackend?: MemoryBackend;
  conversationMemoryBackend?: MemoryBackend;
  conversationMemoryInherited?: boolean;
  generation?: number;
}
export interface PrivacyPayload {
  settings: PrivacySettings;
  bots: PrivacyBotMemoryFlag[];
  storage: { where: string; outside: string[]; notUsed: string[]; keys: string; backups: string };
}

export const configApi = {
  refreshAiAccounts: (accountId?: string) =>
    req<{ accounts: AiAccount[]; usage: UsageReportLike; failedAccounts: string[] }>('POST', '/ai-accounts/refresh', { accountId }),
  settings: (botId: string) => req<BotSettingsBundle>('GET', `/bots/${botId}/settings`),
  honchoStatus: () => req<BotSettingsBundle['honcho']>('GET', '/honcho/status'),
  setMemoryBackend: (botId: string, backend: MemoryBackend | 'inherit', scope: 'agent' | 'convo' | 'both' = 'agent', generation?: number) =>
    req<{ bot: Bot; settings: BotSettingsBundle['memoryBackends']; honcho: BotSettingsBundle['honcho'] }>('PUT', `/bots/${botId}/memory-backend`, {
      backend,
      scope,
      ...(generation !== undefined ? { generation } : {}),
    }),
  updateBot: (botId: string, p: BotPatch) => req<{ bot: Bot }>('PATCH', `/bots/${botId}`, p),
  deleteBot: (botId: string) => req<{ ok: true }>('DELETE', `/bots/${botId}`),
  makePrimary: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/primary`),
  fresh: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/fresh`),

  deleteMemory: (id: string) => req<{ ok: true }>('DELETE', `/memories/${id}`),
  addMemory: (botId: string, text: string) => req<{ ok: true }>('POST', `/bots/${botId}/memories`, { text }),
  updateMemory: (id: string, text: string) => req<{ ok: true }>('PATCH', `/memories/${id}`, { text }),

  createSkill: (botId: string, s: Pick<Skill, 'name' | 'description' | 'body'>) => req<{ skill: Skill }>('POST', `/bots/${botId}/skills`, s),
  updateSkill: (id: string, s: Partial<Pick<Skill, 'name' | 'description' | 'body'>>) => req<{ skill: Skill }>('PATCH', `/skills/${id}`, s),
  deleteSkill: (id: string) => req<{ ok: true }>('DELETE', `/skills/${id}`),

  setRoutine: (id: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${id}`, { enabled }),
  runRoutine: (id: string) => req<{ ok: true }>('POST', `/routines/${id}/run`),
  deleteRoutine: (id: string) => req<{ ok: true }>('DELETE', `/routines/${id}`),

  tasks: () => req<{ tasks: Task[] }>('GET', '/tasks'),
  botTasks: (botId: string) => req<{ tasks: Task[] }>('GET', `/bots/${botId}/tasks`),

  files: (botId: string, path = '', wake = false) => req<LibraryListing>('GET', `/bots/${botId}/files?path=${encodeURIComponent(path)}${wake ? '&wake=1' : ''}`),
  downloadFile: (botId: string, path: string) => req<{ url: string }>('POST', `/bots/${botId}/files/download`, { path }),

  computerDetails: () => req<ComputerDetails>('GET', '/computer/details'),
  serverMetrics: (range: ServerMetricsRange = '1d', signal?: AbortSignal) =>
    req<ServerMetricsPayload>('GET', `/server-metrics?range=${encodeURIComponent(range)}`, undefined, signal),
  wake: () => req<{ computer: ComputerState }>('POST', '/computer/ensure'),
  sleep: () => req<{ computer: ComputerState }>('POST', '/computer/suspend'),
  resetScreen: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/screen/reset`),
  handback: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/handback`),

  actionGate: () => req<{ enabled: boolean }>('GET', '/settings/action-gate'),
  setActionGate: (enabled: boolean) => req<{ enabled: boolean }>('PUT', '/settings/action-gate', { enabled }),
  policies: () => req<{ policies: { tool: string; mode: string }[] }>('GET', '/policies'),
  deletePolicy: (tool: string) => req<{ ok: true }>('DELETE', `/policies/${encodeURIComponent(tool)}`),

  connectedApps: () => req<{ configured?: boolean; source?: 'ui' | 'env' | null; connectedApps?: Toolkit[]; connected: string[] }>('GET', '/apps?limit=1'),
  connectors: () => req<ConnectorStatus>('GET', '/connectors'),
  webSearchBudgets: (signal?: AbortSignal) => req<WebSearchBudget[]>('GET', '/connectors/web_search/budgets', undefined, signal),
  setWebSearchBudget: (provider: WebSearchBudget['provider'], monthlyLimit: number | null) =>
    req<WebSearchBudget[]>('PUT', `/connectors/web_search/budgets/${provider}`, { monthlyLimit }),
  tavilyPlanUsage: (accountId: string | undefined, signal?: AbortSignal) =>
    req<{ used: number; limit: number }>('GET', `/connectors/web_search/tavily-usage${accountId === undefined ? '' : '?accountId=' + encodeURIComponent(accountId)}`, undefined, signal),
  saveConnectorAccount: <K extends ConnectorKind>(kind: K, payload: ConnectorInputs[K] & { label?: string; enabled?: boolean }, id?: string) =>
    req<ConnectorStatus>(id ? 'PUT' : 'POST', `/connectors/${kind}${id ? '/' + encodeURIComponent(id) : ''}`, { ...payload, verify: true }),
  emailServerSettings: (id: string) => req<MailServers & { email: string; username: string; smtpUsername?: string }>('GET', `/connectors/email/${encodeURIComponent(id)}/settings`),
  microsoftMailStatus: () => req<{ clientConfigured: boolean }>('GET', '/connectors/email/microsoft'),
  microsoftMailStart: (p: { email: string; clientId?: string; accountId?: string }) => req<{ id: string; code: string; url: string; interval: number; expiresIn: number }>('POST', '/connectors/email/microsoft/start', p),
  microsoftMailPoll: (id: string) => req<{ pending: true; interval: number } | { pending: false; address: string }>('POST', '/connectors/email/microsoft/poll', { id }),
  toggleConnector: (kind: ConnectorKind, id: string, enabled: boolean) => req<ConnectorStatus>('PATCH', `/connectors/${kind}/${encodeURIComponent(id)}`, { enabled }),
  primaryConnector: (kind: ConnectorKind, id: string) => req<ConnectorStatus>('PUT', `/connectors/${kind}/${encodeURIComponent(id)}/primary`),
  setConnectorBots: (kind: ConnectorKind, id: string, allowedBotIds: string[] | null) => req<ConnectorStatus>('PUT', `/connectors/${kind}/${encodeURIComponent(id)}/bots`, { allowedBotIds }),
  deleteConnector: (kind: ConnectorKind, id: string) => req<ConnectorStatus>('DELETE', `/connectors/${kind}/${encodeURIComponent(id)}`),
  googleStatus: () => req<GoogleStatus>('GET', '/google/status'),
  googleSaveClient: (clientId: string, clientSecret: string, label?: string) => req<GoogleStatus>('PUT', '/google/client', { clientId, clientSecret, label }),
  googleSaveClientJson: (clientJson: string, label?: string) => req<GoogleStatus>('PUT', '/google/client', { clientJson, label }),
  googleRemoveClient: (id: string) => req<GoogleStatus>('DELETE', `/google/clients/${encodeURIComponent(id)}`),
  googleDefaultClient: (id: string) => req<GoogleStatus>('PUT', `/google/clients/${encodeURIComponent(id)}/default`),
  googleStart: (params: { loginHint?: string; clientId?: string; accountId?: string }) => req<{ url: string }>('POST', '/google/oauth/start', params),
  googleTest: (accountId?: string) => req<{ ok: true; email: string | null; gmail?: number; calendar?: number }>('POST', '/google/test', accountId ? { accountId } : {}),
  googleSetPrimary: (accountId: string) => req<GoogleStatus>('PUT', `/google/accounts/${encodeURIComponent(accountId)}/primary`),
  googleDisconnectAccount: (accountId: string) => req<GoogleStatus>('DELETE', `/google/accounts/${encodeURIComponent(accountId)}`),
  googleDisconnect: () => req<GoogleStatus>('DELETE', '/google'),
  llmStatus: () => req<LlmStatus>('GET', '/llm/status'),
  setChatgptModel: (model: string) => req<{ ok: true }>('PUT', '/codex/model', { model }),
  llmConnect: (provider: LlmKeyProviderId, apiKey: string, model?: string, custom?: CustomLlmFields) => req<LlmProviderStatus>('POST', `/llm/${provider}/connect`, { apiKey, model, ...(custom ?? {}) }),
  llmTest: (provider: LlmKeyProviderId, apiKey?: string, custom?: CustomLlmFields & { model?: string }) => req<{ ok: true; models: LlmModelOption[]; model: string }>('POST', `/llm/${provider}/test`, { ...(apiKey ? { apiKey } : {}), ...(custom ?? {}) }),
  llmSetModel: (provider: LlmKeyProviderId, model: string) => req<LlmProviderStatus>('PUT', `/llm/${provider}/model`, { model }),
  llmDisconnect: (provider: LlmKeyProviderId) => req<{ ok: true } & LlmStatus>('DELETE', `/llm/${provider}`),
  llmSetDefault: (provider: LlmProviderId, model?: string) => req<LlmStatus>('PUT', '/llm/default', { provider, model }),
  modelRankings: () => req<RankingsPayload>('GET', '/model-rankings'),
  setModelRanking: (task: ModelTaskId, ranks: RankEntry[]) => req<RankingsPayload>('PUT', `/model-rankings/${task}`, { ranks }),
  resetModelRankings: (task?: ModelTaskId) => req<RankingsPayload>('POST', '/model-rankings/reset', task ? { task } : {}),

  testCalendar: (url?: string, accountId?: string) => req<{ ok: true; events: number; sample: { title: string; start: number }[] }>('POST', '/connectors/calendar/test', { url, accountId }),
  testEmail: (accountId: string) => req<{ ok: true; address: string; inbox: number }>('POST', '/connectors/email/test', { accountId }),
  testWebSearch: (p?: { accountId?: string; provider?: WebSearchProvider; apiKey?: string; baseUrl?: string }) =>
    req<{ ok: true; provider: string; results: number; sample: { title: string; url: string }[] }>('POST', '/connectors/web_search/test', p ?? {}),
  testGitHub: (token?: string, accountId?: string) =>
    req<{ ok: true; login: string; name: string | null; publicRepos: number; privateRepos: number }>('POST', '/connectors/github/test', { token, accountId }),

  privacy: () => req<PrivacyPayload>('GET', '/privacy'),
  clearVoiceCache: () => req<{ ok: true; removed: number }>('POST', '/privacy/clear-voice-cache'),
  patchPrivacy: (p: PrivacyPatch) => req<{ settings: PrivacySettings; bots: PrivacyBotMemoryFlag[] }>('PATCH', '/privacy', p),
  setBotMemory: (botId: string, enabled?: boolean, opts?: { memoryBackend?: MemoryBackend; conversationMemoryBackend?: MemoryBackend | 'inherit' }) =>
    req<{ ok: true; enabled?: boolean; bots: PrivacyBotMemoryFlag[] }>('PATCH', `/privacy/bots/${botId}/memory`, {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(opts ?? {}),
    }),
  privacyAudit: () => req<{ entries: { id: string; botId: string; tool: string; summary: string; createdAt: number }[] }>('GET', '/privacy/audit'),
  deleteAllMemories: () => req<{ ok: true; memories: number; summaries: number }>('POST', '/privacy/delete-memories'),
  deleteAccountData: () => req<{ ok: true }>('POST', '/privacy/delete-account-data'),
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),
};
