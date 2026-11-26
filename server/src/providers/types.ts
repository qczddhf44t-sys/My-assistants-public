export interface ModelRequest { input: any[]; tools: any[]; effort?: string; signal: AbortSignal }
export interface ModelProvider { readonly name: string; stream(request: ModelRequest): AsyncIterable<any> }
export class ProviderError extends Error {
  constructor(public code: 'login_required' | 'usage_limit' | 'model_unavailable' | 'unavailable', message: string, public resetsAt: number | null = null) { super(message); }
}
export function providerError(e: any): ProviderError {
  if (e instanceof ProviderError) return e;
  const text = String(e?.message ?? e);
  if (e?.status === 401 || /auth|not logged|log.?in|sign.?in|token.*(expired|invalid|refresh)|expired.*token|api.?key/i.test(text)) return new ProviderError('login_required', 'This AI connection needs attention in Settings, then resume this job.');
  if (e?.status === 429 || /rate.?limit|usage.?limit|quota|usage_limit_reached/i.test(text)) return new ProviderError('usage_limit', 'AI usage limit reached. Wait for the allowance to reset, then resume. No paid fallback was used.');
  if (/model.*(unavailable|not found|not supported|not exist)|unsupported.*model/i.test(text)) return new ProviderError('model_unavailable', 'This model is unavailable to your account. Choose an available model in Settings, then resume.');
  return new ProviderError('unavailable', 'The AI provider is unavailable. Check its connection in Settings, then resume.');
}
