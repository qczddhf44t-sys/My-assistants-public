/** Turn a value into a safe string for JSX. New error payloads may be objects, not strings. */
export function safeText(value: unknown, fallback = ''): string {
  if (value == null) return fallback;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>;
    for (const key of ['message', 'text', 'error', 'reason', 'title']) {
      const inner = o[key];
      if (typeof inner === 'string' && inner.trim()) return inner;
      if (inner && typeof inner === 'object' && inner !== value) {
        const nested = safeText(inner, '');
        if (nested) return nested;
      }
    }
  }
  return fallback;
}
