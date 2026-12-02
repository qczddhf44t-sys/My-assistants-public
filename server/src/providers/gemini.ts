import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ProviderError, type ModelProvider, type ModelRequest } from './types.js';
import { errorFromHttp, httpStatus, LlmHttpError, logProviderError, readJson, readSse, retryAfterMs, sanitizeProviderText } from './llm-http.js';
import { completedResponse, extractSystem, functionTools, toGeminiContentsWithNames } from './llm-history.js';
import { geminiFreeTierModels, normalizeGeminiModelId, pickDefaultGeminiModel, type LlmModelOption } from './llm-models.js';
import { applyModelEntitlements, isZeroQuotaLimitError } from './entitlements.js';
import { formatParisReset, nextPacificMidnight } from './usage.js';
import { isThinkingEffort } from '../thinking-effort.js';

const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta';
const CODE_ASSIST_API = 'https://cloudcode-pa.googleapis.com/v1internal';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';

// Installed-application OAuth client for Google account sign-in. Set GEMINI_OAUTH_CLIENT_ID / GEMINI_OAUTH_CLIENT_SECRET
// in your .env (YOUR_GOOGLE_OAUTH_CLIENT_ID_HERE / YOUR_GOOGLE_OAUTH_CLIENT_SECRET_HERE); none are bundled in this repository.
const GEMINI_OAUTH_CLIENT_ID = process.env.GEMINI_OAUTH_CLIENT_ID || '';
const GEMINI_OAUTH_CLIENT_SECRET = process.env.GEMINI_OAUTH_CLIENT_SECRET || '';
const GEMINI_OAUTH_REDIRECT_URI = 'https://codeassist.google.com/authcode';
const GEMINI_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];

export const GEMINI_OAUTH_MODELS: LlmModelOption[] = [
  { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
  { id: 'gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash-Lite' },
  { id: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash Preview' },
  { id: 'gemini-3-pro-preview', displayName: 'Gemini 3 Pro Preview' },
];

export interface GeminiOAuthCredentials {
  authMode?: 'oauth';
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number;
  projectId?: string;
  userTier?: string;
  apiKey?: string;
  preferredAuth?: 'oauth' | 'api_key';
}

/** Stored Gemini credentials: an AI Studio API key, a Google sign-in, or both. */
export type GeminiStoredCredentials = {
  apiKey?: string;
  authMode?: 'oauth' | 'api_key';
  refreshToken?: string;
  accessToken?: string;
  expiresAt?: number;
  projectId?: string;
  userTier?: string;
  preferredAuth?: 'oauth' | 'api_key';
};

export const hasGeminiApiKey = (c: unknown): boolean =>
  !!c && typeof c === 'object' && typeof (c as GeminiStoredCredentials).apiKey === 'string' && !!(c as GeminiStoredCredentials).apiKey;

export const hasGeminiOAuth = (c: unknown): boolean =>
  !!c && typeof c === 'object' && typeof (c as GeminiStoredCredentials).refreshToken === 'string' && !!(c as GeminiStoredCredentials).refreshToken;

export function mergeGeminiCredentials(existing: unknown, patch: Partial<GeminiStoredCredentials>): GeminiStoredCredentials {
  const prev = existing && typeof existing === 'object' ? existing as GeminiStoredCredentials : {};
  const next: GeminiStoredCredentials = { ...prev, ...patch };
  for (const key of Object.keys(next) as (keyof GeminiStoredCredentials)[]) {
    if (next[key] == null || next[key] === '') delete next[key];
  }
  if (hasGeminiOAuth(next) && hasGeminiApiKey(next)) next.authMode = 'oauth';
  else if (hasGeminiOAuth(next)) next.authMode = 'oauth';
  else next.authMode = 'api_key';
  return next;
}

export function geminiActiveAuth(c: GeminiStoredCredentials | null | undefined): 'oauth' | 'api_key' | null {
  if (!c) return null;
  const oauth = hasGeminiOAuth(c) && !!c.projectId;
  const key = hasGeminiApiKey(c);
  if (c.preferredAuth === 'oauth' && oauth) return 'oauth';
  if (c.preferredAuth === 'api_key' && key) return 'api_key';
  if (oauth && key) return 'api_key'; // default to the API key; OAuth is tried first only when it still has a project
  if (oauth) return 'oauth';
  if (key) return 'api_key';
  return hasGeminiOAuth(c) ? 'oauth' : null;
}

export function geminiEntitlement(c: GeminiStoredCredentials | null | undefined): {
  authMode: 'oauth' | 'api_key' | 'both' | 'none';
  activeAuth: 'oauth' | 'api_key' | null;
  hasApiKey: boolean;
  hasGoogleSignIn: boolean;
  entitlement: string;
} {
  const hasApiKey = hasGeminiApiKey(c);
  const hasGoogleSignIn = hasGeminiOAuth(c);
  const authMode = hasApiKey && hasGoogleSignIn ? 'both' : hasGoogleSignIn ? 'oauth' : hasApiKey ? 'api_key' : 'none';
  const activeAuth = geminiActiveAuth(c);
  const oauthUsable = hasGoogleSignIn && !!c?.projectId;
  let entitlement = 'Not connected';
  if (authMode === 'both') {
    entitlement = activeAuth === 'oauth' && oauthUsable
      ? 'Using Google sign-in · API key saved as backup'
      : 'Using AI Studio API key · Google sign-in saved as backup';
  } else if (activeAuth === 'oauth' && oauthUsable) {
    entitlement = 'Using Google sign-in';
  } else if (hasGoogleSignIn && !oauthUsable && hasApiKey) {
    entitlement = 'Using AI Studio API key (API free tier)';
  } else if (hasGoogleSignIn && !oauthUsable) {
    entitlement = 'Google sign-in saved, but Code Assist is not available';
  } else if (hasApiKey) {
    entitlement = 'AI Studio API key (API free tier)';
  }
  return { authMode, activeAuth, hasApiKey, hasGoogleSignIn, entitlement };
}

const GEMINI_SCHEMA_DROP = new Set([
  'additionalProperties', '$schema', '$id', '$defs', '$ref', 'default', 'examples',
  'exclusiveMinimum', 'exclusiveMaximum', 'const', 'unevaluatedProperties',
  'contentEncoding', 'contentMediaType', 'nullable',
]);

/** Gemini function declarations reject several JSON Schema fields, including additionalProperties. */
export function sanitizeGeminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeGeminiSchema);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (GEMINI_SCHEMA_DROP.has(key)) continue;
    out[key] = sanitizeGeminiSchema(child);
  }
  return out;
}

function geminiDeclarations(tools: ModelRequest['tools']): { name: string; description: string; parameters: unknown }[] {
  return functionTools(tools).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: sanitizeGeminiSchema(tool.parameters ?? { type: 'object', properties: {} }),
  }));
}

function geminiThinkingConfig(model: string, effort: ModelRequest['effort']) {
  if (!isThinkingEffort(effort)) return undefined;
  if (/^gemini-2\.5-(?:pro|flash(?:-lite)?)(?:-preview-\d{2}-\d{2})?$/.test(model)) {
    return { thinkingBudget: { low: 512, medium: 2048, high: 8192, xhigh: 16384 }[effort] };
  }
  if (model === 'gemini-3-pro-preview') return { thinkingLevel: effort === 'low' ? 'LOW' : 'HIGH' };
  if (model === 'gemini-4-neon' || model === 'gemini-4-hydrogen') return { thinkingLevel: effort.toUpperCase() };
  if (/^gemini-(?:3-flash-preview|3\.1-(?:pro-preview|flash-lite)|3\.(?:5-flash-lite|6-flash|8-flash)|4-(?:carbon|argon))$/.test(model)) {
    return { thinkingLevel: effort === 'xhigh' ? 'HIGH' : effort.toUpperCase() };
  }
  return undefined;
}

function headers(apiKey: string): Record<string, string> {
  return { 'x-goog-api-key': apiKey, 'content-type': 'application/json' };
}

function bearerHeaders(accessToken: string): Record<string, string> {
  return { Authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' };
}

export const GEMINI_NO_FREE_TIER = 'Google discontinued Gemini Code Assist for individuals and Google AI Pro sign-in on 18 June 2026, so this Google account cannot be used here that way. A Google AI Pro subscription does not include AI Studio API keys. Use an AI Studio API key (Settings → AI models → Use API key) on the API’s own free tier. This app will not turn on Cloud billing.';
/** Code Assist refusing the free tier: "no valid license" / SUBSCRIPTION_REQUIRED, or the free tier marked UNSUPPORTED_CLIENT. */
export const isNoFreeTierError = (text: string) => /valid license|SUBSCRIPTION_REQUIRED|UNSUPPORTED_CLIENT|no longer supported for Gemini Code Assist|insufficient authentication scopes/i.test(text);

export const MODEL_UNAVAILABLE = 'This model isn’t available for your account — pick another.';
/** Google retiring a model for new users ("no longer available to new users") or an unknown model id. */
export const isModelUnavailableError = (text: string) => /no longer available|not available to new users|model.*(not found|not supported|does not exist)|NOT_FOUND/i.test(text);

function quotaResetAt(error: unknown, text: string): number {
  const retry = retryAfterMs(error);
  if (retry != null) return Date.now() + retry;
  if (/per day|requests per day|\bRPD\b|daily/i.test(text)) return nextPacificMidnight();
  return Date.now() + 60_000;
}

export function explainGeminiError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const status = error instanceof LlmHttpError ? error.status : httpStatus(error);
  const text = String((error as Error)?.message ?? error);
  if (isNoFreeTierError(text)) return new ProviderError('login_required', GEMINI_NO_FREE_TIER);
  if (status === 401 || status === 403 || /api.?key.?not.?valid|invalid.?api.?key|unauthenticated|permission.?denied/i.test(text)) {
    return new ProviderError('login_required', 'Gemini is not connected or the API key was rejected. Check Settings → AI models, then resume.');
  }
  if (isZeroQuotaLimitError(error) || isZeroQuotaLimitError(text)) {
    return new ProviderError('model_unavailable', 'This model isn’t included on this AI Studio API key (its API free-tier quota is 0). Google AI Pro does not include this API. Pick another model.');
  }
  if (status === 429 || /rate.?limit|usage.?limit|quota|resource.?exhausted/i.test(text)) {
    const resetsAt = quotaResetAt(error, text);
    const daily = /per day|requests per day|\bRPD\b|daily/i.test(text);
    const message = daily
      ? `This AI Studio API key reached its daily API limit, which resets at ${formatParisReset(resetsAt)}. Google AI Pro does not add quota to this key.`
      : `This AI Studio API key hit a short-term API limit. Try again at ${formatParisReset(resetsAt)}.`;
    return new ProviderError('usage_limit', message, resetsAt);
  }
  if (status === 404 || isModelUnavailableError(text)) return new ProviderError('model_unavailable', MODEL_UNAVAILABLE);
  const detail = sanitizeProviderText(text, 180).replace(/\s+/g, ' ').trim();
  if (status === 400 || /INVALID_ARGUMENT|Unknown name|additionalProperties/i.test(text)) {
    return new ProviderError('unavailable', detail ? `Gemini rejected this request: ${detail}` : 'Gemini rejected this request. Try another model, or resume after checking Settings → AI models.');
  }
  if (detail && !/temporarily unavailable|Gemini request failed\.?$/i.test(detail)) {
    return new ProviderError('unavailable', `Gemini could not complete this request: ${detail}`);
  }
  return new ProviderError('unavailable', 'Gemini is temporarily unavailable. Check the connection in Settings, then resume.');
}

function wrap(error: unknown): never {
  logProviderError('gemini', error);
  throw explainGeminiError(error);
}

export async function listGeminiModels(apiKey: string, signal?: AbortSignal): Promise<LlmModelOption[]> {
  const rows = [];
  const tokens = new Set<string>();
  const url = new URL(`${GEMINI_API}/models`);
  signal ??= AbortSignal.timeout(10_000);
  while (true) {
    const res = await fetch(url.href, { headers: headers(apiKey), signal });
    const body = await readJson(res);
    if (!res.ok) throw errorFromHttp(res, body, 'Could not list Gemini models.');
    if (Array.isArray(body.models)) rows.push(...body.models);
    const token = body.nextPageToken;
    if (typeof token !== 'string' || !token) break;
    if (tokens.has(token)) throw new Error('Gemini could not finish listing models.');
    tokens.add(token);
    url.searchParams.set('pageToken', token);
  }
  return rows
    .filter((row: any) => Array.isArray(row.supportedGenerationMethods) ? row.supportedGenerationMethods.includes('generateContent') : true)
    .map((row: any) => {
      const id = normalizeGeminiModelId(String(row.name ?? row.id ?? ''));
      return { id, displayName: String(row.displayName ?? id) };
    })
    .filter((row: LlmModelOption) => row.id.startsWith('gemini'));
}

export async function testGeminiKey(apiKey: string, signal?: AbortSignal): Promise<{ models: (LlmModelOption & { available?: boolean; hint?: string })[]; model: string }> {
  const listed = await listGeminiModels(apiKey, signal);
  const models = applyModelEntitlements(
    listed.map((m) => ({ id: normalizeGeminiModelId(m.id), displayName: m.displayName || m.id })),
    { family: 'gemini', hasPaidAccess: false, connected: true, refreshAvailability: true },
  );
  const usable = models.filter((m) => m.available !== false);
  const model = pickDefaultGeminiModel(usable) || pickDefaultGeminiModel(geminiFreeTierModels(usable)) || usable[0]?.id;
  if (!model) throw new Error('This Gemini key did not return any free-tier Flash or Flash-Lite models. Stay on the Google AI Studio free tier, or use ChatGPT instead.');
  return { models, model };
}

export class GeminiProvider implements ModelProvider {
  readonly name = 'gemini';
  constructor(private readonly apiKey: string, private readonly model: string) {}

  async *stream(req: ModelRequest): AsyncIterable<any> {
    const { system, items } = extractSystem(req.input);
    const declarations = geminiDeclarations(req.tools);
    const model = normalizeGeminiModelId(this.model);
    let res: Response;
    try {
      res = await fetch(`${GEMINI_API}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: headers(this.apiKey),
        body: JSON.stringify({
          systemInstruction: system ? { parts: [{ text: system }] } : undefined,
          contents: toGeminiContentsWithNames(items),
          tools: declarations.length ? [{ functionDeclarations: declarations }] : undefined,
          generationConfig: { temperature: 0.7, thinkingConfig: geminiThinkingConfig(model, req.effort) },
        }),
        signal: req.signal,
      });
    } catch (error) {
      if (req.signal.aborted) throw error;
      wrap(error);
    }
    if (!res.ok) wrap(errorFromHttp(res, await readJson(res), 'Gemini request failed.'));

    let text = '';
    const calls: { call_id: string; name: string; arguments: string }[] = [];
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    try {
      for await (const ev of readSse(res)) {
        const usage = ev.usageMetadata;
        if (usage) {
          inputTokens = usage.promptTokenCount ?? inputTokens;
          outputTokens = usage.candidatesTokenCount ?? usage.totalTokenCount ?? outputTokens;
        }
        const parts = ev.candidates?.[0]?.content?.parts ?? [];
        for (const part of parts) {
          if (!part.thought && typeof part.text === 'string' && part.text) {
            text += part.text;
            yield { type: 'response.output_text.delta', delta: part.text };
          }
          if (part.functionCall?.name) {
            const args = part.functionCall.args ?? part.functionCall.arguments ?? {};
            calls.push({
              call_id: randomUUID(),
              name: String(part.functionCall.name),
              arguments: typeof args === 'string' ? args : JSON.stringify(args),
            });
          }
        }
      }
    } catch (error) {
      if (req.signal.aborted) throw error;
      wrap(error);
    }

    yield completedResponse(text, calls, { input_tokens: inputTokens, output_tokens: outputTokens });
  }
}

export function startGeminiOAuthLogin(): { loginId: string; verificationUrl: string; codeVerifier: string; state: string } {
  const loginId = randomUUID();
  const codeVerifier = randomBytes(48).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');
  const params = new URLSearchParams({
    client_id: GEMINI_OAUTH_CLIENT_ID,
    redirect_uri: GEMINI_OAUTH_REDIRECT_URI,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'select_account consent',
    scope: GEMINI_OAUTH_SCOPES.join(' '),
    code_challenge_method: 'S256',
    code_challenge: codeChallenge,
    state,
  });
  return {
    loginId,
    verificationUrl: `${GOOGLE_AUTH_URL}?${params.toString()}`,
    codeVerifier,
    state,
  };
}

export function extractGoogleAuthCode(rawInput: string): string {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) throw new Error('Paste the authorization code from the Google sign-in page.');
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const code = u.searchParams.get('code')?.trim();
      if (code) return code;
    } catch { /* fall through */ }
  }
  return trimmed;
}

async function fetchGoogleUserEmail(accessToken: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const res = await fetch(GOOGLE_USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` }, signal });
    if (!res.ok) return null;
    const data = (await res.json()) as { email?: string };
    return data?.email ? String(data.email).trim() : null;
  } catch {
    return null;
  }
}

async function setupGeminiCodeAssist(accessToken: string, existingProjectId?: string, signal?: AbortSignal): Promise<{ projectId?: string; userTier?: string; freeTierUnavailable?: string }> {
  const metadata = { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' };
  try {
    const loadRes = await fetch(`${CODE_ASSIST_API}:loadCodeAssist`, {
      method: 'POST',
      headers: bearerHeaders(accessToken),
      body: JSON.stringify({
        cloudaicompanionProject: existingProjectId || undefined,
        metadata: { ...metadata, ...(existingProjectId ? { duetProject: existingProjectId } : {}) },
      }),
      signal,
    });
    if (!loadRes.ok) return { projectId: existingProjectId };
    const loadData = (await loadRes.json().catch(() => ({}))) as any;
    const currentTierId = loadData?.paidTier?.id ?? loadData?.currentTier?.id;
    if (loadData?.cloudaicompanionProject) {
      const proj = typeof loadData.cloudaicompanionProject === 'string'
        ? loadData.cloudaicompanionProject
        : loadData.cloudaicompanionProject?.id;
      if (proj) return { projectId: String(proj), userTier: currentTierId ? String(currentTierId) : 'free-tier' };
    }
    const allowed: any[] = Array.isArray(loadData?.allowedTiers) ? loadData.allowedTiers : [];
    // Free tiers only: never onboard onto a paid (e.g. standard-tier) Code Assist tier.
    if (!allowed.some((t) => t?.id === 'free-tier')) {
      const why = (Array.isArray(loadData?.ineligibleTiers) ? loadData.ineligibleTiers : []).find((t: any) => t?.tierId === 'free-tier');
      return { projectId: undefined, userTier: undefined, freeTierUnavailable: String(why?.reasonMessage || 'Google did not offer the free tier to this account.') };
    }
    const tierId = 'free-tier';
    const onboardRes = await fetch(`${CODE_ASSIST_API}:onboardUser`, {
      method: 'POST',
      headers: bearerHeaders(accessToken),
      body: JSON.stringify({
        tierId,
        cloudaicompanionProject: tierId === 'free-tier' ? undefined : existingProjectId,
        metadata,
      }),
      signal,
    });
    if (!onboardRes.ok) return { projectId: existingProjectId, userTier: tierId };
    let lro = (await onboardRes.json().catch(() => ({}))) as any;
    let polls = 0;
    while (!lro?.done && lro?.name && polls < 4) {
      polls++;
      await new Promise((r) => setTimeout(r, 1500));
      const pollRes = await fetch(`${CODE_ASSIST_API}/${String(lro.name).replace(/^\/+/, '')}`, {
        method: 'GET',
        headers: bearerHeaders(accessToken),
        signal,
      });
      if (!pollRes.ok) break;
      lro = await pollRes.json().catch(() => lro);
    }
    const onboardedProj = lro?.response?.cloudaicompanionProject?.id ?? lro?.response?.cloudaicompanionProject;
    return {
      projectId: onboardedProj ? String(onboardedProj) : existingProjectId,
      userTier: tierId,
    };
  } catch {
    return { projectId: existingProjectId };
  }
}

export async function completeGeminiOAuthLogin(rawCode: string, codeVerifier: string, signal?: AbortSignal): Promise<{
  credentials: GeminiOAuthCredentials;
  email: string | null;
  models: LlmModelOption[];
  defaultModel: string;
  warning?: string;
}> {
  const code = extractGoogleAuthCode(rawCode);
  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      client_id: GEMINI_OAUTH_CLIENT_ID,
      client_secret: GEMINI_OAUTH_CLIENT_SECRET,
      redirect_uri: GEMINI_OAUTH_REDIRECT_URI,
    }),
    signal,
  });
  const tokenData = (await tokenRes.json().catch(() => ({}))) as any;
  if (!tokenRes.ok || !tokenData?.access_token) {
    const desc = tokenData?.error_description || tokenData?.error || `HTTP ${tokenRes.status}`;
    throw new Error(`Google sign-in failed (${String(desc).slice(0, 180)}). Start sign-in again to get a fresh code.`);
  }
  const accessToken = String(tokenData.access_token);
  const refreshToken = String(tokenData.refresh_token || '');
  if (!refreshToken) {
    throw new Error('Google did not return a refresh token. Please click Sign in with Google again and approve access.');
  }
  const expiresAt = Date.now() + Number(tokenData.expires_in ?? 3600) * 1000;
  const [email, assist] = await Promise.all([
    fetchGoogleUserEmail(accessToken, signal),
    setupGeminiCodeAssist(accessToken, undefined, signal),
  ]);
  const warning = assist.freeTierUnavailable
    ? `${GEMINI_NO_FREE_TIER} (${assist.freeTierUnavailable.slice(0, 160)})`
    : undefined;
  return {
    credentials: {
      authMode: 'oauth',
      refreshToken,
      accessToken,
      expiresAt,
      projectId: assist.projectId,
      userTier: assist.userTier,
    },
    email,
    models: GEMINI_OAUTH_MODELS,
    defaultModel: 'gemini-2.5-flash',
    warning,
  };
}

export async function refreshGeminiOAuthCredentials(creds: GeminiOAuthCredentials, signal?: AbortSignal): Promise<{
  credentials: GeminiOAuthCredentials;
  email: string | null;
}> {
  if (!creds.refreshToken) {
    throw new ProviderError('login_required', 'Gemini Google sign-in is missing its refresh token. Reconnect your Google account in Settings → AI models.');
  }
  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: creds.refreshToken,
      client_id: GEMINI_OAUTH_CLIENT_ID,
      client_secret: GEMINI_OAUTH_CLIENT_SECRET,
    }),
    signal,
  });
  const tokenData = (await tokenRes.json().catch(() => ({}))) as any;
  if (!tokenRes.ok || !tokenData?.access_token) {
    throw new ProviderError('login_required', 'Your Gemini Google sign-in expired or was revoked. Reconnect your Google account in Settings → AI models.');
  }
  const accessToken = String(tokenData.access_token);
  const refreshToken = String(tokenData.refresh_token || creds.refreshToken);
  const expiresAt = Date.now() + Number(tokenData.expires_in ?? 3600) * 1000;
  const [email, assist] = await Promise.all([
    fetchGoogleUserEmail(accessToken, signal),
    creds.projectId ? Promise.resolve({ projectId: creds.projectId, userTier: creds.userTier }) : setupGeminiCodeAssist(accessToken, creds.projectId, signal),
  ]);
  return {
    credentials: {
      authMode: 'oauth',
      refreshToken,
      accessToken,
      expiresAt,
      projectId: assist.projectId ?? creds.projectId,
      userTier: assist.userTier ?? creds.userTier,
    },
    email,
  };
}

function mapCodeAssistModel(rawModel: string): string {
  const m = normalizeGeminiModelId(rawModel || 'gemini-2.5-flash');
  if (m === 'gemini-3.5-flash') return 'gemini-2.5-flash';
  if (m === 'gemini-3.5-flash-lite') return 'gemini-2.5-flash-lite';
  return m;
}

export class GeminiOAuthProvider implements ModelProvider {
  readonly name = 'gemini';
  private creds: GeminiOAuthCredentials;

  constructor(
    creds: GeminiOAuthCredentials,
    private readonly model: string,
    private readonly onUpdate?: (next: GeminiOAuthCredentials, email: string | null) => void,
  ) {
    this.creds = { ...creds };
  }

  private async ensureValidToken(signal?: AbortSignal): Promise<{ accessToken: string; projectId?: string }> {
    const needsRefresh = !this.creds.accessToken || !this.creds.expiresAt || Date.now() >= this.creds.expiresAt - 60_000;
    if (needsRefresh) {
      const refreshed = await refreshGeminiOAuthCredentials(this.creds, signal);
      this.creds = refreshed.credentials;
      this.onUpdate?.(this.creds, refreshed.email);
    } else if (!this.creds.projectId) {
      const assist = await setupGeminiCodeAssist(this.creds.accessToken!, undefined, signal);
      if (assist.projectId) {
        this.creds = { ...this.creds, projectId: assist.projectId, userTier: assist.userTier ?? this.creds.userTier };
        this.onUpdate?.(this.creds, null);
      }
    }
    return { accessToken: this.creds.accessToken!, projectId: this.creds.projectId };
  }

  /** Free Code Assist quota buckets (same call Gemini CLI uses for /stats). Null when unavailable; throws login_required when the sign-in can't be used. */
  async quota(signal?: AbortSignal): Promise<unknown | null> {
    try {
      const { accessToken, projectId } = await this.ensureValidToken(signal);
      if (!projectId) return null;
      const res = await fetch(`${CODE_ASSIST_API}:retrieveUserQuota`, { method: 'POST', headers: bearerHeaders(accessToken), body: JSON.stringify({ project: projectId }), signal });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as any;
        const text = String(body?.error?.message ?? '') + ' ' + JSON.stringify(body?.error?.details ?? '');
        if (isNoFreeTierError(text)) throw new ProviderError('login_required', GEMINI_NO_FREE_TIER);
        if (res.status === 401) throw new ProviderError('login_required', 'Google sign-in expired or was revoked. Reconnect this account in Settings → AI models.');
        return null;
      }
      return await res.json().catch(() => null);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      // Refresh-token failures (invalid_grant: expired after 7 days in Testing mode, or revoked) need a reconnect.
      if (/invalid_grant|expired|revoked|refresh/i.test(String((error as Error)?.message))) throw new ProviderError('login_required', 'Google sign-in expired or was revoked. Reconnect this account in Settings → AI models.');
      return null;
    }
  }

  get modelId() { return mapCodeAssistModel(this.model); }

  async *stream(req: ModelRequest): AsyncIterable<any> {
    const { system, items } = extractSystem(req.input);
    const declarations = geminiDeclarations(req.tools);
    const model = mapCodeAssistModel(this.model);
    let res: Response;
    try {
      const { accessToken, projectId } = await this.ensureValidToken(req.signal);
      const innerRequest = {
        systemInstruction: system ? { parts: [{ text: system }] } : undefined,
        contents: toGeminiContentsWithNames(items),
        tools: declarations.length ? [{ functionDeclarations: declarations }] : undefined,
        generationConfig: { temperature: 0.7, thinkingConfig: geminiThinkingConfig(model, req.effort) },
      };
      const url = projectId
        ? `${CODE_ASSIST_API}:streamGenerateContent?alt=sse`
        : `${GEMINI_API}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
      const body = projectId
        ? { model, project: projectId, user_prompt_id: randomUUID(), request: innerRequest }
        : innerRequest;
      res = await fetch(url, {
        method: 'POST',
        headers: bearerHeaders(accessToken),
        body: JSON.stringify(body),
        signal: req.signal,
      });
    } catch (error) {
      if (req.signal.aborted) throw error;
      wrap(error);
    }
    if (!res.ok) wrap(errorFromHttp(res, await readJson(res), 'Gemini request failed.'));

    let text = '';
    const calls: { call_id: string; name: string; arguments: string }[] = [];
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    try {
      for await (const ev of readSse(res)) {
        const payload = ev?.response ?? ev;
        const usage = payload?.usageMetadata;
        if (usage) {
          inputTokens = usage.promptTokenCount ?? inputTokens;
          outputTokens = usage.candidatesTokenCount ?? usage.totalTokenCount ?? outputTokens;
        }
        const parts = payload?.candidates?.[0]?.content?.parts ?? [];
        for (const part of parts) {
          if (!part.thought && typeof part.text === 'string' && part.text) {
            text += part.text;
            yield { type: 'response.output_text.delta', delta: part.text };
          }
          if (part.functionCall?.name) {
            const args = part.functionCall.args ?? part.functionCall.arguments ?? {};
            calls.push({
              call_id: randomUUID(),
              name: String(part.functionCall.name),
              arguments: typeof args === 'string' ? args : JSON.stringify(args),
            });
          }
        }
      }
    } catch (error) {
      if (req.signal.aborted) throw error;
      wrap(error);
    }

    yield completedResponse(text, calls, { input_tokens: inputTokens, output_tokens: outputTokens });
  }
}


function isFallbackableGeminiError(error: unknown): boolean {
  if (error instanceof ProviderError) {
    return error.code === 'usage_limit' || error.code === 'model_unavailable' || error.code === 'login_required' || error.code === 'unavailable';
  }
  return true;
}

function oauthReady(creds: GeminiStoredCredentials): boolean {
  return hasGeminiOAuth(creds) && !!creds.projectId;
}

/** Prefer the no-extra-cost path with more remaining room; fall back to the other on quota or sign-in errors. */
export function geminiAuthOrder(creds: GeminiStoredCredentials): Array<'oauth' | 'api_key'> {
  const oauth = oauthReady(creds);
  const key = hasGeminiApiKey(creds);
  if (oauth && key) {
    if (creds.preferredAuth === 'oauth') return ['oauth', 'api_key'];
    return ['api_key', 'oauth'];
  }
  if (oauth) return ['oauth'];
  if (key) return ['api_key'];
  if (hasGeminiOAuth(creds)) return ['oauth'];
  return [];
}

export class GeminiRoutingProvider implements ModelProvider {
  readonly name = 'gemini';
  private creds: GeminiStoredCredentials;

  constructor(
    creds: GeminiStoredCredentials,
    private readonly model: string,
    private readonly onUpdate?: (next: GeminiStoredCredentials, email: string | null) => void,
  ) {
    this.creds = { ...creds };
  }

  private providerFor(mode: 'oauth' | 'api_key'): ModelProvider {
    if (mode === 'oauth') {
      if (!hasGeminiOAuth(this.creds)) throw new ProviderError('login_required', 'Google sign-in is not connected for this Gemini account.');
      return new GeminiOAuthProvider(this.creds as GeminiOAuthCredentials, this.model, (next, email) => {
        this.creds = mergeGeminiCredentials(this.creds, next);
        this.onUpdate?.(this.creds, email);
      });
    }
    if (!this.creds.apiKey) throw new ProviderError('login_required', 'This Gemini account has no AI Studio API key. Add one in Settings → AI models.');
    return new GeminiProvider(this.creds.apiKey, this.model);
  }

  async *stream(req: ModelRequest): AsyncIterable<any> {
    const order = geminiAuthOrder(this.creds);
    if (!order.length) throw new ProviderError('login_required', 'Gemini is not connected. Add an AI Studio API key or sign in with Google in Settings → AI models.');
    let lastError: unknown;
    for (let i = 0; i < order.length; i++) {
      const mode = order[i];
      try {
        const provider = this.providerFor(mode);
        for await (const event of provider.stream(req)) yield event;
        if (this.creds.preferredAuth !== mode) {
          this.creds = mergeGeminiCredentials(this.creds, { preferredAuth: mode });
          this.onUpdate?.(this.creds, null);
        }
        return;
      } catch (error) {
        lastError = error;
        const canFallback = i < order.length - 1 && isFallbackableGeminiError(error);
        if (!canFallback) throw error;
      }
    }
    throw lastError;
  }
}
