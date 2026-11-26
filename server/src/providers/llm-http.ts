/** Shared SSE reader and API error mapping for LLM connectors. */

export class LlmHttpError extends Error {
  constructor(public status: number, message: string, public body?: unknown) {
    super(message);
  }
}

export async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 400) }; }
}

export function errorFromHttp(res: Response, body: any, fallback: string): LlmHttpError {
  const message = String(body?.error?.message ?? body?.detail ?? body?.message ?? body?.title ?? body?.error?.status ?? body?.raw ?? fallback);
  return new LlmHttpError(res.status, message, body);
}

/** Status code from an LlmHttpError, fetch-like error, or 0 when unknown. */
export function httpStatus(error: unknown): number | undefined {
  if (error instanceof LlmHttpError) return error.status;
  const status = (error as { status?: number })?.status;
  return typeof status === 'number' ? status : undefined;
}


/** Strip keys, emails and long tokens from a provider error before logging or showing it. */
export function sanitizeProviderText(text: string, max = 800): string {
  return String(text ?? '')
    .replace(/AIza[0-9A-Za-z_-]{8,}/g, '[redacted-key]')
    .replace(/(?:sk|rk|or|nvapi|ya29|1\/\/)[0-9A-Za-z._-]{8,}/g, '[redacted-key]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/[0-9a-f]{32,}/gi, '[redacted-hex]')
    .slice(0, max);
}

/** Log a provider failure without echoing credentials. */
export function logProviderError(provider: string, error: unknown): void {
  const status = httpStatus(error);
  const message = sanitizeProviderText(String((error as Error)?.message ?? error));
  let bodyText = '';
  if (error instanceof LlmHttpError && error.body != null) {
    try { bodyText = sanitizeProviderText(typeof error.body === 'string' ? error.body : JSON.stringify(error.body), 1200); } catch { /* ignore */ }
  }
  console.warn(`[llm:${provider}] status=${status ?? 'n/a'} ${message}${bodyText ? ` body=${bodyText}` : ''}`);
}

/** Retry-After header or error field, in milliseconds from now. */
export function retryAfterMs(error: unknown, headers?: Headers): number | null {
  const raw = headers?.get('retry-after') ?? headers?.get('x-ratelimit-reset-requests')
    ?? (error && typeof error === 'object' && 'retryAfter' in error ? String((error as { retryAfter?: unknown }).retryAfter) : '');
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0 && secs < 7 * 24 * 3600) return Math.round(secs * 1000);
  const at = Date.parse(raw);
  if (Number.isFinite(at) && at > Date.now()) return at - Date.now();
  return null;
}

export async function* readSse(res: Response): AsyncGenerator<any> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    buf = buf.replace(/\r\n/g, '\n');
    const parts = buf.split('\n\n');
    buf = parts.pop() ?? '';
    for (const part of parts) {
      const data = part.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('');
      if (!data || data === '[DONE]') continue;
      try { yield JSON.parse(data); } catch { /* ignore keep-alives */ }
    }
  }
}
