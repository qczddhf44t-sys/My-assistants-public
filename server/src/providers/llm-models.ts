/** Choose a current default from a provider's live model list. Preference order only — never a hard-coded sole name. */

export interface LlmModelOption {
  id: string;
  displayName: string;
}

export function normalizeGeminiModelId(id: string): string {
  return id.replace(/^models\//, '');
}

export function pickDefaultClaudeModel(models: LlmModelOption[]): string | null {
  if (!models.length) return null;
  const scored = models.map((model) => {
    const n = model.id.toLowerCase();
    let score = 0;
    if (n.includes('deprecated') || n.includes('instant')) score -= 50;
    if (n.includes('sonnet')) score += 30;
    else if (n.includes('opus')) score += 20;
    else if (n.includes('haiku')) score += 10;
    if (n.includes('claude')) score += 5;
    return { id: model.id, score };
  });
  scored.sort((a, b) => b.score - a.score || b.id.localeCompare(a.id));
  return scored[0]?.id ?? null;
}


/** Google AI Studio free-tier eligible chat models (Flash / Flash-Lite). Pro, Omni, and media models are excluded. */
export function isGeminiFreeTierModel(id: string): boolean {
  const n = normalizeGeminiModelId(id).toLowerCase();
  if (/embedding|tts|image|imagen|aqa|veo|lyria|pro|ultra|computer-use|robotics|gemma|omni|argon|carbon/.test(n)) return false;
  return /flash-lite|flash/.test(n);
}

/** Conservative AI Studio API free-tier request limits. These vary by project and are not guaranteed. */
export function geminiApiFreeLimits(id: string): { rpd: number; rpm: number; included: boolean } {
  const n = normalizeGeminiModelId(id).toLowerCase();
  if (/omni|pro|ultra|argon|carbon|imagen|veo|lyria|tts|embedding|robotics|computer-use/.test(n)) {
    return { rpd: 0, rpm: 0, included: false };
  }
  if (/gemma/.test(n)) return { rpd: 14_400, rpm: 30, included: true };
  if (/flash-lite/.test(n)) {
    if (/2\.5|2-5/.test(n)) return { rpd: 20, rpm: 10, included: true };
    return { rpd: 500, rpm: 15, included: true };
  }
  if (/flash/.test(n)) return { rpd: 20, rpm: 5, included: true };
  return { rpd: 0, rpm: 0, included: false };
}

export function geminiFreeTierModels(models: LlmModelOption[]): LlmModelOption[] {
  const seen = new Set<string>();
  const out: LlmModelOption[] = [];
  for (const model of models) {
    if (!isGeminiFreeTierModel(model.id)) continue;
    const id = normalizeGeminiModelId(model.id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, displayName: model.displayName || id });
  }
  return out;
}

export function pickDefaultGeminiModel(models: LlmModelOption[]): string | null {
  const free = geminiFreeTierModels(models);
  if (!free.length) return null;
  const scored = free.map((model) => {
    const n = model.id.toLowerCase();
    let score = 0;
    if (n.includes('flash-lite')) score += 24;
    else if (n.includes('flash')) score += 30;
    if (n.includes('2.5') || n.includes('2-5')) score += 15;
    else if (n.includes('2.0') || n.includes('2-0')) score += 10;
    if (n.includes('preview') || n.includes('exp')) score -= 4;
    return { id: model.id, score };
  });
  scored.sort((a, b) => b.score - a.score || b.id.localeCompare(a.id));
  return scored[0]?.id ?? null;
}
