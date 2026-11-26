// Turns a reply that is still streaming into speakable sentences, so the first one can be spoken while the
// model is still writing the rest. Pure: no DOM, unit-tested.
import { stripForSpeech } from './liveVoice';

const MIN_FIRST = 12;   // don't speak "Hi." on its own if more is coming quickly
const MAX_PIECE = 220;  // split very long sentences at a comma/space so speech starts sooner

/** Split `text` into completed sentences and the unfinished rest. */
export function splitCompleted(text: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  let start = 0;
  const re = /([.!?…]+["')\]]*)(\s+)|(\n\s*\n|\n(?=\s*[-*•\d]))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + (m[1] ? m[1].length : 0);
    const piece = text.slice(start, end).trim();
    // Abbreviations / decimals like "e.g. " or "3.5 " are not sentence ends.
    if (m[1] === '.' && /\b(?:e\.g|i\.e|a\.m|p\.m|etc|vs|Mr|Mrs|Ms|Dr|St|No)$/i.test(text.slice(start, end - 1))) continue;
    if (piece) sentences.push(piece);
    start = m.index + m[0].length;
  }
  let rest = text.slice(start);
  // A long run without punctuation: speak up to the last comma or space before MAX_PIECE.
  while (rest.length > MAX_PIECE * 1.5) {
    const window = rest.slice(0, MAX_PIECE);
    const cut = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '), window.lastIndexOf(' '));
    if (cut < 40) break;
    sentences.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1);
  }
  return { sentences, rest };
}

/** Feed it the growing reply text; it returns only the sentences that are new since the last call. */
export class SentenceStream {
  private consumed = 0;
  private pending = '';
  private spokeAny = false;

  /** `full` is the whole reply so far (it only ever grows while streaming). */
  feed(full: string): string[] {
    if (full.length < this.consumed) { this.consumed = 0; } // the row was rewritten; start over safely
    const fresh = full.slice(this.consumed);
    const { sentences, rest } = splitCompleted(this.pending + fresh);
    this.consumed = full.length;
    this.pending = rest;
    return this.clean(sentences);
  }

  /** The reply is complete: return whatever is left. */
  finish(): string[] {
    const left = this.pending.trim();
    this.pending = '';
    return left ? this.clean([left], true) : this.clean([], true);
  }

  private held = '';
  private clean(sentences: string[], final = false): string[] {
    const out: string[] = [];
    for (const s of sentences) {
      const spoken = stripForSpeech(s);
      if (!spoken) continue;
      // Merge a tiny first sentence with the next so the first audio isn't a lone "Okay."
      if (!this.spokeAny && !final && (this.held + ' ' + spoken).trim().length < MIN_FIRST) { this.held = `${this.held} ${spoken}`.trim(); continue; }
      out.push(`${this.held} ${spoken}`.trim());
      this.held = '';
      this.spokeAny = true;
    }
    if (final && this.held) { out.push(this.held); this.held = ''; }
    return out;
  }
}

export interface ReplyRowLike { seq: number; body: { type: string; role?: string; text?: string; streaming?: boolean } }

/**
 * Follows the bot's assistant messages after the user's message and yields new sentences as they stream in.
 * `done` once the job has stopped and nothing is still streaming.
 */
export class ReplyFeeder {
  private streams = new Map<number, SentenceStream>();
  private finished = new Set<number>();
  private sawRunning: boolean;
  constructor(readonly afterSeq: number, sawRunning = false) { this.sawRunning = sawRunning; }
  update(rows: ReplyRowLike[], running: boolean): { sentences: string[]; done: boolean } {
    if (running) this.sawRunning = true;
    const out: string[] = [];
    const mine = rows.filter((r) => r.seq > this.afterSeq && r.body.type === 'message' && r.body.role === 'assistant').sort((a, b) => a.seq - b.seq);
    let streaming = false;
    for (const r of mine) {
      if (this.finished.has(r.seq)) continue;
      let s = this.streams.get(r.seq);
      if (!s) { s = new SentenceStream(); this.streams.set(r.seq, s); }
      out.push(...s.feed(r.body.text ?? ''));
      if (r.body.streaming) { streaming = true; break; } // keep order: later messages wait for this one
      out.push(...s.finish());
      this.finished.add(r.seq);
    }
    return { sentences: out, done: this.sawRunning && !running && !streaming };
  }
}
