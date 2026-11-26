/** Local BM25 over short Markdown/text documents. No embeddings, no network. */

export interface Bm25Doc {
  id: string;
  text: string;
}

const STOP = new Set('a an the and or but of to in on at for with from by is are was were be been it its this that these those i me my you your user users they them their we our he she his her as about into than then so if not no do does did have has had will would can could should just also very really more most some any all prefers likes wants'.split(' '));

export function tokenize(s: string): string[] {
  return s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w));
}

/**
 * Score documents against a query using BM25 (k1=1.5, b=0.75).
 * Returns hits with score > 0, highest first. An empty query yields an empty list.
 */
export function bm25Search(query: string, docs: Bm25Doc[], k1 = 1.5, b = 0.75): { id: string; score: number }[] {
  const qTerms = tokenize(query);
  if (!qTerms.length || !docs.length) return [];
  const tokenized = docs.map((d) => ({ id: d.id, terms: tokenize(d.text) }));
  const avgdl = tokenized.reduce((s, d) => s + d.terms.length, 0) / tokenized.length || 1;
  const df = new Map<string, number>();
  for (const d of tokenized) {
    for (const t of new Set(d.terms)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const N = tokenized.length;
  const qtf = new Map<string, number>();
  for (const t of qTerms) qtf.set(t, (qtf.get(t) ?? 0) + 1);
  const hits: { id: string; score: number }[] = [];
  for (const d of tokenized) {
    const tf = new Map<string, number>();
    for (const t of d.terms) tf.set(t, (tf.get(t) ?? 0) + 1);
    const dl = d.terms.length || 1;
    let score = 0;
    for (const [term, qCount] of qtf) {
      const f = tf.get(term) ?? 0;
      if (!f) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log((N - n + 0.5) / (n + 0.5) + 1);
      const denom = f + k1 * (1 - b + b * (dl / avgdl));
      score += idf * ((f * (k1 + 1)) / denom) * qCount;
    }
    if (score > 0) hits.push({ id: d.id, score });
  }
  hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return hits;
}
