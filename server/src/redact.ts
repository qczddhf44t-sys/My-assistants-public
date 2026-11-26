/**
 * Redaction applied to everything sent to an AI provider (chat turns, tool results, memory, summaries).
 * Secrets are on by default; personal contact details (emails, phone numbers) are opt-in because
 * mail tasks need addresses.
 */

export interface RedactOptions { secrets: boolean; pii: boolean }

const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}/g, '[REDACTED API KEY]'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED API KEY]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED API KEY]'],
  [/\bgsk_[A-Za-z0-9]{16,}/g, '[REDACTED API KEY]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g, '[REDACTED TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/g, '[REDACTED TOKEN]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[REDACTED TOKEN]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED KEY ID]'],
  [/\bya29\.[A-Za-z0-9_-]{20,}/g, '[REDACTED TOKEN]'],
  [/\b1\/\/[A-Za-z0-9_-]{20,}/g, '[REDACTED TOKEN]'],
  [/\bGOCSPX-[A-Za-z0-9_-]{10,}/g, '[REDACTED SECRET]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED JWT]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, '$1 [REDACTED]'],
  // "password: hunter2", "mot de passe = …", "api_key=…", "token: …"
  [/\b(password|passwd|passcode|mot de passe|mdp|api[_ -]?key|secret|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret)(\s*(?:is|est|:|=)\s*)(["']?)[^\s"',;]{4,}\3/gi, '$1$2[REDACTED]'],
  // IBAN (e.g. FR76 3000 6000 0112 3456 7890 189)
  [/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,3})?\b/g, '[REDACTED IBAN]'],
];

function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

// Card numbers start with 2–6 (Visa, Mastercard, Amex, Discover…); epoch-ms timestamps start with 1, so they are left alone.
const CARD = /\b[2-6](?:[ -]?\d){11,17}\d\b/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE = /(?<![\w+])(?:\+\d{1,3}[ .-]?)?(?:\(?\d{1,4}\)?[ .-]?){2,5}\d{2,4}(?![\w])/g;

export function redactText(text: string, opts: RedactOptions): string {
  if (!text || (!opts.secrets && !opts.pii)) return text;
  let out = text;
  if (opts.secrets) {
    for (const [re, repl] of SECRET_PATTERNS) out = out.replace(re, repl);
    out = out.replace(CARD, (m) => {
      const digits = m.replace(/\D/g, '');
      return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? '[REDACTED CARD]' : m;
    });
  }
  if (opts.pii) {
    out = out.replace(EMAIL, '[REDACTED EMAIL]');
    out = out.replace(PHONE, (m) => (m.replace(/\D/g, '').length >= 9 ? '[REDACTED PHONE]' : m));
  }
  return out;
}

function redactContent(content: any, opts: RedactOptions): any {
  if (typeof content === 'string') return redactText(content, opts);
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return redactText(part, opts);
      if (part && typeof part === 'object' && typeof part.text === 'string') return { ...part, text: redactText(part.text, opts) };
      return part;
    });
  }
  return content;
}

export interface ModelInputPolicy extends RedactOptions {
  /** When false, tool results are replaced with a placeholder for this provider. */
  shareToolResults: boolean;
  providerLabel: string;
  /** Tool names whose results are always withheld (e.g. memory search when memory sharing is off). */
  withholdTools?: string[];
}

/** Return a filtered copy of Responses-style model input. The stored history is never modified. */
export function filterModelInput(items: any[], policy: ModelInputPolicy): any[] {
  const names = new Map<string, string>();
  for (const item of items) if (item?.type === 'function_call') names.set(String(item.call_id ?? ''), String(item.name ?? ''));
  const withheld = new Set(policy.withholdTools ?? []);
  return items.map((item) => {
    if (!item || typeof item !== 'object') return item;
    if (item.type === 'function_call_output') {
      if (withheld.has(names.get(String(item.call_id ?? '')) ?? '')) {
        return { ...item, output: `[Result withheld: privacy settings don’t share saved memories with ${policy.providerLabel}.]` };
      }
      if (!policy.shareToolResults) {
        return { ...item, output: `[Tool result withheld: privacy settings don’t share tool results with ${policy.providerLabel}. Tell the user the action ran, and that they can see the result in the app.]` };
      }
      return { ...item, output: redactContent(item.output, policy) };
    }
    if (item.role === 'user' || item.role === 'system' || item.role === 'developer') return { ...item, content: redactContent(item.content, policy) };
    if (item.type === 'message' && item.role === 'assistant') return { ...item, content: redactContent(item.content, policy) };
    return item;
  });
}
