import OpenAI from 'openai';
import { db, now } from '../db.js';
import '../db-config.js';
import { env } from '../env.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { getBotRow, getLive } from '../store.js';
import { bm25Search } from './bm25.js';
import { syncMemoryAndPreferences, writeDailyNote } from './vault.js';
import { isMemoryEnabled, modelPrivacy, skipPendingMemory } from '../privacy-settings.js';
import { filterModelInput } from '../redact.js';
import { effectiveMemoryBackend } from '../memory-backend.js';
import {
  deleteMemoryFromHoncho,
  honchoConfig,
  pullHonchoConclusions,
  pushMemoryToHoncho,
  queryHonchoContextLines,
  syncConversationMessagesToHoncho,
} from './honcho.js';
import type { MemoryBackend } from '../types.js';

/**
 * Memory over time:
 *  (a) compaction of a bot's stored Responses API history (llm_items) when it gets large,
 *  (b) consolidation of durable facts into `memories` after a conversation goes idle,
 *  (c) a bounded, relevance-ranked memory section for the system prompt.
 */

const xai = new OpenAI({ apiKey: env.xaiKey || 'disabled', baseURL: 'https://api.x.ai/v1', timeout: 300_000 });

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

export const memoryConfig = {
  /** Compact when the history estimate passes this many characters (~4 chars/token). GROKBOT_COMPACT_TOKENS overrides. */
  compactChars: process.env.GROKBOT_COMPACT_TOKENS ? num(process.env.GROKBOT_COMPACT_TOKENS, 75_000) * 4 : num(process.env.GROKBOT_COMPACT_CHARS, 300_000),
  /** User turns kept verbatim after a compaction. */
  keepTurns: num(process.env.GROKBOT_COMPACT_KEEP_TURNS, 4),
  /** Minutes without a message before consolidation runs. */
  consolidateIdleMin: num(process.env.GROKBOT_CONSOLIDATE_IDLE_MIN, 10),
  consolidateSweepSec: num(process.env.GROKBOT_CONSOLIDATE_SWEEP_SEC, 60),
  /** 'auto' tries xAI /responses/compact then falls back to a summary; 'summary' skips xAI compaction. */
  compactMethod: process.env.GROKBOT_COMPACT_METHOD === 'summary' ? 'summary' : 'auto',
  /** Character budget for the memory section of the system prompt. */
  promptMemoryChars: num(process.env.GROKBOT_PROMPT_MEMORY_CHARS, 4000),
};

function parisDay(ms = now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function parseJsonLoose(text: string): any {
  const trimmed = text.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fence ? fence[1] : trimmed;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(raw.slice(start, end + 1));
  throw new Error('The model did not return JSON.');
}

/** One-shot text completion on the bot's resolved provider (ChatGPT / Gemini / Claude). */
async function completeText(userId: string, botId: string, system: string, user: string): Promise<string> {
  const { resolveModelProvider } = await import('../providers/model.js');
  const resolved = resolveModelProvider(userId, getBotRow(botId) ?? {});
  let text = '';
  const policy = modelPrivacy(userId, resolved.source);
  const stream = resolved.provider.stream({
    input: filterModelInput([{ role: 'system', content: system }, { role: 'user', content: user }], policy),
    tools: [],
    effort: 'low',
    signal: AbortSignal.timeout(90_000),
  } as any);
  for await (const ev of stream as any) {
    if (ev.type === 'response.output_text.delta') text += ev.delta ?? '';
    else if (ev.type === 'planner.text') text = ev.text ?? text;
    else if (ev.type === 'response.completed' || ev.type === 'response.incomplete') {
      const reply = (ev.response?.output ?? []).filter((i: any) => i.type === 'message').flatMap((i: any) => i.content ?? []).map((c: any) => c.text ?? '').join('');
      if (reply && !text) text = reply;
    } else if (ev.type === 'response.failed' || ev.type === 'error') {
      throw new Error(ev.response?.error?.message ?? ev.message ?? 'model error');
    }
  }
  return text.trim();
}

export function addUserMemory(
  botId: string,
  text: string,
  source: 'chat' | 'learned' | 'saved' = 'chat',
  opts: { backend?: MemoryBackend; generation?: number } = {},
): { id: string; text: string; backend: MemoryBackend } {
  if (!isMemoryEnabled(botId)) throw new Error('Memory is turned off for this Bot, or incognito chat is on, so nothing was saved.');
  const bot = getBotRow(botId);
  if (!bot) throw new Error('Bot not found.');
  const clean = String(text ?? '').trim().slice(0, 3000);
  if (!clean) throw new Error('Write a fact to remember.');
  const id = newId('mem');
  const created = now();
  const gen = opts.generation ?? bot.generation;
  const backend = opts.backend ?? effectiveMemoryBackend(botId, gen);
  db.prepare('INSERT INTO memories(id,bot_id,text,created_at,source,backend,generation) VALUES (?,?,?,?,?,?,?)')
    .run(id, botId, clean, created, source, backend, gen);
  if (backend === 'honcho') {
    void pushMemoryToHoncho(bot.user_id, botId, id, clean, gen).catch((e) => {
      console.warn(`[honcho] push memory failed for ${botId}: ${e?.message ?? e}`);
    });
  } else {
    syncMemoryAndPreferences(bot.user_id, botId, { id, text: clean, source, created_at: created });
  }
  hub.emit(bot.user_id, { type: 'memories', botId });
  return { id, text: clean, backend };
}

export function updateUserMemory(userId: string, memoryId: string, text: string): boolean {
  const row = db.prepare('SELECT m.* FROM memories m JOIN bots b ON b.id=m.bot_id WHERE m.id=? AND b.user_id=?').get(memoryId, userId) as any;
  if (!row) return false;
  const clean = String(text ?? '').trim().slice(0, 3000);
  if (!clean) throw new Error('Write a fact to remember.');
  db.prepare('UPDATE memories SET text=? WHERE id=?').run(clean, memoryId);
  const backend = row.backend === 'honcho' ? 'honcho' : effectiveMemoryBackend(row.bot_id, row.generation);
  if (backend === 'honcho') {
    if (row.honcho_id) void deleteMemoryFromHoncho(userId, row.honcho_id);
    void pushMemoryToHoncho(userId, row.bot_id, memoryId, clean, row.generation).catch(() => {});
  } else {
    syncMemoryAndPreferences(userId, row.bot_id, { id: memoryId, text: clean, source: row.source, created_at: row.created_at });
  }
  hub.emit(userId, { type: 'memories', botId: row.bot_id });
  return true;
}

export function deleteUserMemory(userId: string, memoryId: string): boolean {
  const row = db.prepare('SELECT m.* FROM memories m JOIN bots b ON b.id=m.bot_id WHERE m.id=? AND b.user_id=?').get(memoryId, userId) as any;
  if (!row) return false;
  db.prepare('DELETE FROM memories WHERE id=?').run(memoryId);
  // Do not re-learn the deleted fact from the conversation it came from.
  skipPendingMemory(row.bot_id);
  if (row.honcho_id) void deleteMemoryFromHoncho(userId, row.honcho_id);
  if (row.backend !== 'honcho') {
    syncMemoryAndPreferences(userId, row.bot_id, null, memoryId);
  }
  hub.emit(userId, { type: 'memories', botId: row.bot_id });
  return true;
}


// ---------------------------------------------------------------------------
// (a) compaction
// ---------------------------------------------------------------------------

/** Screenshots count as a fixed cost (~1.5k tokens), not their base64 length. Only the last 3 are sent inline. */
const IMAGE_CHARS = 6000;
const KEEP_IMAGES = 3;

function imageCount(it: any): number {
  const content = it?.type === 'function_call_output' ? it.output : it?.role === 'user' ? it.content : null;
  return Array.isArray(content) ? content.filter((c: any) => c?.type === 'input_image').length : 0;
}

/**
 * xAI compaction items hold a large encrypted blob that is much cheaper than its length.
 * Measured on a real bot: a 1.61M-char blob cost ~18k input tokens (~72k chars), so ~22:1.
 */
const COMPACTION_BLOB_RATIO = 22;

/** Character estimate of what the model would actually be sent for these items (~4 chars per token). */
export function estimateChars(items: any[]): number {
  let images = 0;
  let total = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it?.type === 'compaction') { total += Math.ceil(String(it.encrypted_content ?? '').length / COMPACTION_BLOB_RATIO); continue; }
    const n = imageCount(it);
    total += JSON.stringify(it, (k, v) => (k === 'image_url' && typeof v === 'string' ? '' : v)).length;
    for (let j = 0; j < n; j++) total += images++ < KEEP_IMAGES ? IMAGE_CHARS : 30;
  }
  return total;
}

/** Real input size from the last model call: `items` history items cost `inputTokens` (system prompt included). */
const usage = new Map<string, { generation: number; items: number; inputTokens: number }>();
/** History length right after the last compaction, to require real growth before compacting again. */
const lastCompaction = new Map<string, { generation: number; items: number }>();

export function noteUsage(botId: string, inputTokens: number, items: number) {
  const bot = getBotRow(botId);
  if (bot) usage.set(botId, { generation: bot.generation, items, inputTokens });
}

/** Best estimate (in chars) of the history's size: last measured usage plus an estimate for items added since. */
export function historySize(botId: string, items: any[]): number {
  const bot = getBotRow(botId);
  const u = usage.get(botId);
  if (u && bot && u.generation === bot.generation && u.items <= items.length) return u.inputTokens * 4 + estimateChars(items.slice(u.items));
  return estimateChars(items);
}

const isUserMsg = (it: any) => it?.role === 'user' && it?.type !== 'function_call_output';

/**
 * Indices where history can be cut without separating a function_call from its output.
 * `turns` are the starts of user turns; `any` also includes the start of each model response mid-turn.
 */
function boundaries(items: any[]): { turns: number[]; any: number[] } {
  const open = new Set<string>();
  const turns: number[] = [];
  const any: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (i > 0 && open.size === 0) {
      if (isUserMsg(it)) turns.push(i);
      if (it?.type !== 'function_call_output' && items[i - 1]?.type !== 'reasoning' && items[i - 1]?.type !== 'compaction') any.push(i);
    }
    if (it?.type === 'function_call') open.add(it.call_id);
    if (it?.type === 'function_call_output') open.delete(it.call_id);
  }
  return { turns, any };
}

/** Pick where to cut: keep the last `keepTurns` user turns, fewer if they alone are too big. */
export function pickSplit(items: any[], limit: number, keepTurns: number): number {
  const keepBudget = Math.floor(limit * 0.35);
  const tail = (i: number) => estimateChars(items.slice(i));
  const { turns, any } = boundaries(items);
  let split = turns.length ? turns[Math.max(0, turns.length - keepTurns)] : -1;
  if (split > 0) {
    let k = turns.indexOf(split);
    while (k < turns.length - 1 && tail(split) > keepBudget) split = turns[++k];
  }
  // One giant turn (e.g. a long computer-use run): cut mid-turn at a response boundary.
  if (split <= 0 || tail(split) > keepBudget) {
    const fit = any.find((i) => i > Math.max(split, 0) && tail(i) <= keepBudget);
    if (fit) split = fit;
  }
  return split;
}

const SUMMARY_PROMPT = `You compress a long-running AI assistant conversation so it can continue with less context.
Write a dense summary for the assistant itself (not for the user). Keep:
- who the user is, their goals, preferences and standing instructions
- decisions made, facts learned, names, numbers, URLs, file paths, IDs and account details (never passwords or secrets)
- what was done with which tools and the outcomes, including failures and what not to retry
- open tasks, promises made, and anything the assistant is waiting on
Drop pleasantries and step-by-step narration. Use short bullet points grouped under a few headings. Stay under 1,500 words.`;

function textOf(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c: any) => (c?.type === 'input_image' ? '[screenshot]' : c?.text ?? c?.refusal ?? '')).filter(Boolean).join(' ');
  return '';
}

/** Plain-text rendering of history for the fallback summarizer. */
export function renderTranscript(items: any[], maxChars = 200_000): string {
  const lines: string[] = [];
  for (const it of items) {
    if (it?.type === 'reasoning' || it?.type === 'compaction') continue;
    if (it?.type === 'function_call') lines.push(`[tool call] ${it.name}(${String(it.arguments ?? '').slice(0, 400)})`);
    else if (it?.type === 'function_call_output') lines.push(`[tool result] ${textOf(it.output).slice(0, 600)}`);
    else if (it?.type === 'message' || it?.role === 'assistant') lines.push(`Assistant: ${textOf(it.content)}`);
    else if (it?.role === 'user') lines.push(`User: ${textOf(it.content)}`);
    else if (it?.type === 'web_search_call' || it?.type === 'x_search_call') lines.push(`[${it.type}]`);
  }
  let out = lines.join('\n');
  if (out.length > maxChars) out = `[…earliest part cut…]\n${out.slice(-maxChars)}`;
  return out;
}

async function compactWithXai(old: any[]): Promise<any[]> {
  const res: any = await xai.post('/responses/compact', { body: { model: env.xaiModel, input: old } });
  const out = (res?.output ?? []) as any[];
  if (!out.length || !out.some((o) => o?.type === 'compaction' || o?.encrypted_content || o?.role)) throw new Error('compact returned no items');
  return out;
}

async function compactWithSummary(old: any[], botId: string): Promise<any[]> {
  const transcript = renderTranscript(old);
  const bot = getBotRow(botId);
  if (!bot) throw new Error('Bot not found.');
  const out = await completeText(bot.user_id, botId, SUMMARY_PROMPT, transcript);
  if (!out) throw new Error('summary was empty');
  const carried = old.filter((it) => it?.type === 'compaction');
  return [...carried, { role: 'user', content: '[Automatic summary of the earlier conversation, made to save space. Treat it as your own notes.]\n' + out }];
}

const compactCooldown = new Map<string, number>();

/**
 * Compact a bot's history if it is over budget. Must run inside the bot's serial queue
 * (it is called from the agent loop before each model call), so it never races a turn.
 * Returns the history to send.
 */
export async function maybeCompact(botId: string, items: any[], opts: { force?: boolean } = {}): Promise<any[]> {
  const useGrokCompact = env.paidEnabled && env.modelProvider === 'grok';
  const limit = memoryConfig.compactChars;
  const before = historySize(botId, items);
  if (!opts.force && before <= limit) return items;
  if (!opts.force && (compactCooldown.get(botId) ?? 0) > now()) return items;
  if (db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)) return items; // unpaired calls; wait
  // Don't compact again until a meaningful amount was added since the last compaction (prevents loops
  // if the compacted form itself stays over budget).
  const prev = lastCompaction.get(botId);
  const gen = getBotRow(botId)?.generation;
  if (!opts.force && prev && prev.generation === gen && prev.items <= items.length && estimateChars(items.slice(prev.items)) < limit * 0.25) return items;

  const split = pickSplit(items, limit, memoryConfig.keepTurns);
  if (split <= 0) return items;
  const old = items.slice(0, split);
  const keep = items.slice(split);
  if (!opts.force && estimateChars(old) < limit * 0.15) return items; // not worth it

  const bot = getBotRow(botId);
  const t0 = Date.now();
  let method = useGrokCompact && memoryConfig.compactMethod !== 'summary' ? 'xai-compact' : 'summary';
  let replaced: any[];
  try {
    if (!useGrokCompact || memoryConfig.compactMethod === 'summary') {
      replaced = await compactWithSummary(old, botId);
    } else {
      try {
        replaced = await compactWithXai(old);
      } catch (e: any) {
        console.warn(`[memory] compact via /responses/compact failed for ${botId}: ${e?.message ?? e}; falling back to a summary`);
        method = 'summary';
        replaced = await compactWithSummary(old, botId);
      }
    }
  } catch (e2: any) {
    console.error(`[memory] summary compaction failed for ${botId}: ${e2?.message ?? e2}`);
    compactCooldown.set(botId, now() + 10 * 60_000);
    return items;
  }

  const next = [...replaced, ...keep];
  const ok = db.transaction(() => {
    // Guard: history must be exactly what we compacted (nothing appended meanwhile).
    const cur = db.prepare('SELECT COUNT(*) n FROM llm_items WHERE bot_id=? AND generation=?').get(botId, bot.generation) as any;
    if (cur.n !== items.length) return false;
    db.prepare('DELETE FROM llm_items WHERE bot_id=? AND generation=?').run(botId, bot.generation);
    const ins = db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES (?,?,?,?)');
    next.forEach((it, i) => ins.run(botId, bot.generation, i, JSON.stringify(it)));
    db.prepare('INSERT INTO compactions(bot_id,generation,method,items_before,items_after,chars_before,chars_after,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(botId, bot.generation, method, items.length, next.length, before, estimateChars(next), now());
    return true;
  })();
  if (!ok) return items;
  usage.delete(botId); // indices changed; the next model call measures the compacted history
  lastCompaction.set(botId, { generation: bot.generation, items: next.length });
  console.log(`[memory] compacted ${bot.name} (${botId}) via ${method}: ${items.length} items/${before} chars -> ${next.length} items/${estimateChars(next)} chars, kept ${keep.length} recent, ${Date.now() - t0}ms`);
  return next;
}

// ---------------------------------------------------------------------------
// (b) consolidation
// ---------------------------------------------------------------------------

const STOP = new Set('a an the and or but of to in on at for with from by is are was were be been it its this that these those i me my you your user users they them their we our he she his her as about into than then so if not no do does did have has had will would can could should just also very really more most some any all prefers likes wants'.split(' '));

export function words(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)));
}

export function similar(a: string, b: string): boolean {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter) >= 0.7 || (inter / Math.min(A.size, B.size) >= 0.9 && Math.min(A.size, B.size) >= 3);
}

const CONSOLIDATE_PROMPT = `You maintain the long-term memory of an AI assistant ("Bot") that works for one user.
Read the recent conversation and extract only durable facts worth remembering for weeks:
- facts about the user (role, company, team, location, time zone, important people, accounts and tools they use)
- preferences and standing instructions (tone, formats, schedules, what to always or never do)
- lasting facts about ongoing projects
Skip: one-off requests, small talk, temporary states, anything the Bot said about itself, passwords or secrets, and anything already covered by EXISTING MEMORIES (even if worded differently).
Write each memory as one short standalone sentence in the third person (e.g. "Prefers bullet-point summaries."), under 200 characters. Return at most 8. Return an empty list when nothing qualifies.`;

const _SCHEMA = {
  type: 'object',
  properties: { memories: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } } },
  required: ['memories'],
  additionalProperties: false,
};

export interface ConsolidateResult { added: string[]; skipped: number; considered: number }

/** Extract durable facts from messages newer than the bot's last consolidation. */
export async function consolidateBot(botId: string, opts: { upTo?: number } = {}): Promise<ConsolidateResult> {
  const bot = getBotRow(botId);
  if (!bot) return { added: [], skipped: 0, considered: 0 };
  if (!isMemoryEnabled(botId)) {
    // Messages sent while memory is off are never learned, even after it is switched back on.
    skipPendingMemory(botId, opts.upTo ?? now());
    return { added: [], skipped: 0, considered: 0 };
  }
  const job = db.prepare('SELECT last_consolidated_at FROM memory_jobs WHERE bot_id=?').get(botId) as any;
  const since = job?.last_consolidated_at ?? 0;
  const upTo = opts.upTo ?? now();
  const rows = (db.prepare(`
    SELECT body, created_at, generation FROM rows
    WHERE bot_id=? AND kind='message' AND created_at>? AND created_at<=?
      AND generation NOT IN (SELECT generation FROM incognito_generations WHERE bot_id=rows.bot_id)
    ORDER BY created_at DESC LIMIT 60
  `).all(botId, since, upTo) as any[]).reverse();
  const mark = (result: unknown, at: number) =>
    db.prepare('INSERT INTO memory_jobs(bot_id,last_consolidated_at,last_result) VALUES (?,?,?) ON CONFLICT(bot_id) DO UPDATE SET last_consolidated_at=excluded.last_consolidated_at, last_result=excluded.last_result')
      .run(botId, at, JSON.stringify(result));
  const lastAt = rows.length ? rows[rows.length - 1].created_at : upTo;

  const msgs = rows.map((r) => ({ ...JSON.parse(r.body), created_at: r.created_at, generation: r.generation })).filter((b) => b?.type === 'message' && b.text && !b.streaming);
  if (!msgs.some((m) => m.role === 'user' && !m.from)) {
    mark({ added: 0, at: now(), note: 'no user messages' }, lastAt);
    return { added: [], skipped: 0, considered: msgs.length };
  }

  const honchoGens = [...new Set(msgs.map((m) => m.generation as number).filter((g) => effectiveMemoryBackend(botId, g) === 'honcho'))];
  for (const gen of honchoGens) {
    try { await syncConversationMessagesToHoncho(botId, gen); } catch (e: any) { console.warn(`[honcho] consolidate sync failed for ${botId} g${gen}: ${e?.message ?? e}`); }
  }
  if (honchoGens.length) {
    try { await pullHonchoConclusions(bot.user_id, botId); } catch { /* ignore */ }
  }

  // If Honcho is active & configured and every message in this window belongs to a Honcho-backed conversation,
  // Honcho's deriver & summarizer handle extraction and session summaries rather than writing to the local Obsidian vault.
  const obsidianMsgs = honchoConfig().enabled ? msgs.filter((m) => effectiveMemoryBackend(botId, m.generation) !== 'honcho') : msgs;
  if (!obsidianMsgs.some((m) => m.role === 'user' && !m.from)) {
    mark({ added: 0, at: now(), note: 'synced to honcho' }, lastAt);
    return { added: [], skipped: 0, considered: msgs.length };
  }

  let transcript = obsidianMsgs
    .map((m) => (m.role === 'user' ? (m.from ? `${m.from.kind === 'bot' ? `Bot ${m.from.name}` : `Routine ${m.from.name}`}: ` : 'User: ') : `${bot.name} (Bot): `) + String(m.text).slice(0, 2000))
    .join('\n');
  if (transcript.length > 24_000) transcript = transcript.slice(-24_000);

  const existing = (db.prepare('SELECT text FROM memories WHERE bot_id=? ORDER BY created_at DESC LIMIT 200').all(botId) as any[]).map((m) => m.text as string);
  // Existing memories are only shown to the extractor if this provider may receive memory; duplicates are still filtered locally.
  const { resolveModelProvider } = await import('../providers/model.js');
  const shareMemory = modelPrivacy(bot.user_id, resolveModelProvider(bot.user_id, bot).source).includeMemory;
  let proposed: string[] = [];
  try {
    const raw = await completeText(
      bot.user_id,
      botId,
      CONSOLIDATE_PROMPT + '\nReturn a JSON object of the form {"memories":[{"text":"..."}]} and nothing else.',
      `EXISTING MEMORIES:\n${!shareMemory ? '(withheld by privacy settings)' : existing.length ? existing.map((t) => `- ${t}`).join('\n') : '(none)'}\n\nRECENT CONVERSATION:\n${transcript}`,
    );
    proposed = (parseJsonLoose(raw).memories ?? []).map((m: any) => String(m.text ?? '').trim()).filter(Boolean);
  } catch (e: any) {
    console.warn(`[memory] fact extraction failed for ${botId}: ${e?.message ?? e}`);
  }

  const lastObsidianGen = obsidianMsgs[obsidianMsgs.length - 1]?.generation ?? bot.generation;
  const targetBackend = effectiveMemoryBackend(botId, lastObsidianGen);
  const added: string[] = [];
  let skipped = 0;
  for (const text of proposed.slice(0, 8)) {
    const t = text.slice(0, 300);
    if ([...existing, ...added].some((e) => similar(e, t))) { skipped++; continue; }
    try { addUserMemory(botId, t, 'learned', { backend: targetBackend, generation: lastObsidianGen }); added.push(t); }
    catch { skipped++; }
  }

  // Daily conversation summary (Markdown note in the vault when using Obsidian & Local).
  if (targetBackend === 'obsidian') {
    try {
      const day = parisDay(lastAt);
      const dayMsgs = obsidianMsgs.filter((m) => parisDay(m.created_at) === day);
      if (dayMsgs.length) {
        const dayTranscript = dayMsgs
          .map((m) => (m.role === 'user' ? 'User: ' : `${bot.name}: `) + String(m.text).slice(0, 1500))
          .join('\n')
          .slice(-12_000);
        const summary = await completeText(
          bot.user_id,
          botId,
          'Summarize this conversation day in short Markdown: one heading with the date topic, then 3–8 bullets of lasting facts, decisions, and open threads. No passwords or secrets. No preamble.',
          `Date: ${day}\n\n${dayTranscript}`,
        );
        if (summary) {
          const t = now();
          db.prepare(`
            INSERT INTO chat_summaries(id,bot_id,day,text,created_at,updated_at) VALUES (?,?,?,?,?,?)
            ON CONFLICT(bot_id, day) DO UPDATE SET text=excluded.text, updated_at=excluded.updated_at
          `).run(newId('sum'), botId, day, summary.slice(0, 8000), t, t);
          writeDailyNote(bot.user_id, botId, day, summary.slice(0, 8000));
        }
      }
    } catch (e: any) {
      console.warn(`[memory] daily summary failed for ${botId}: ${e?.message ?? e}`);
    }
  }

  mark({ added: added.length, skipped, at: now() }, lastAt);
  if (added.length) {
    console.log(`[memory] consolidated ${bot.name} (${botId}): +${added.length} (skipped ${skipped} duplicates)`);
    hub.emit(bot.user_id, { type: 'memories', botId });
  }
  return { added, skipped, considered: msgs.length };
}

const consolidating = new Set<string>();

/** Bots whose newest message is older than the idle window and newer than their last consolidation. */
export function botsDueForConsolidation(idleMs: number, at = now()): { botId: string; lastAt: number }[] {
  const rows = db.prepare(`
    SELECT r.bot_id, MAX(r.created_at) AS last_at, COALESCE(j.last_consolidated_at, 0) AS done_at
    FROM rows r LEFT JOIN memory_jobs j ON j.bot_id = r.bot_id
    WHERE r.kind = 'message'
    GROUP BY r.bot_id
  `).all() as any[];
  return rows.filter((r) => r.last_at > r.done_at && at - r.last_at >= idleMs && isMemoryEnabled(r.bot_id)).map((r) => ({ botId: r.bot_id, lastAt: r.last_at }));
}

export function startMemoryConsolidation() {
  const idleMs = memoryConfig.consolidateIdleMin * 60_000;
  const sweep = async () => {
    for (const { botId, lastAt } of botsDueForConsolidation(idleMs)) {
      if (consolidating.has(botId) || getLive(botId).isRunning) continue;
      if (db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)) continue;
      consolidating.add(botId);
      try { await consolidateBot(botId, { upTo: lastAt }); }
      catch (e: any) { console.warn(`[memory] consolidation failed for ${botId}: ${e?.message ?? e}`); }
      finally { consolidating.delete(botId); }
    }
  };
  const timer = setInterval(() => { sweep().catch(() => {}); }, memoryConfig.consolidateSweepSec * 1000);
  timer.unref?.();
  console.log(`[memory] consolidation after ${memoryConfig.consolidateIdleMin} min idle (local/free model); compaction over ${memoryConfig.compactChars} chars`);
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------------------
// (c) bounded memory section for the system prompt (BM25 + recency; or Honcho when selected)
// ---------------------------------------------------------------------------

/** Most relevant (BM25 against recent user messages) and most recent memories, plus daily notes, within a character budget. */
export function memoriesForPrompt(botId: string, budget = memoryConfig.promptMemoryChars): { lines: string[]; omitted: number } {
  if (!isMemoryEnabled(botId)) return { lines: [], omitted: 0 };
  const bot = getBotRow(botId);
  if (!bot) return { lines: [], omitted: 0 };
  const activeBackend = effectiveMemoryBackend(botId, bot.generation);
  const all = db.prepare('SELECT id, text, created_at, backend FROM memories WHERE bot_id=? ORDER BY created_at DESC LIMIT 500').all(botId) as any[];
  const summaries = activeBackend === 'obsidian'
    ? (db.prepare('SELECT id, day, text, updated_at FROM chat_summaries WHERE bot_id=? ORDER BY day DESC LIMIT 30').all(botId) as any[])
    : [];
  if (!all.length && !summaries.length) return { lines: [], omitted: 0 };
  const recent = (db.prepare("SELECT body FROM rows WHERE bot_id=? AND generation=? AND kind='message' ORDER BY seq DESC LIMIT 12").all(botId, bot.generation) as any[])
    .map((r) => JSON.parse(r.body))
    .filter((b) => b.role === 'user')
    .slice(0, 3)
    .map((b) => String(b.text ?? ''))
    .join(' ');

  // Prefer memories from the currently active backend first, followed by any other saved memories for this Bot.
  const orderedMemories = [
    ...all.filter((m) => (m.backend ?? 'obsidian') === activeBackend),
    ...all.filter((m) => (m.backend ?? 'obsidian') !== activeBackend),
  ];

  const docs = [
    ...orderedMemories.map((m) => ({ id: `m:${m.id}`, text: m.text, created_at: m.created_at, kind: 'memory' as const, raw: m.text })),
    ...summaries.map((s) => ({ id: `s:${s.id}`, text: `${s.day} ${s.text}`, created_at: s.updated_at, kind: 'summary' as const, raw: `(${s.day}) ${s.text}` })),
  ];
  const hits = bm25Search(recent, docs);
  const byId = new Map(docs.map((d) => [d.id, d]));
  const ranked: typeof docs = [];
  const seen = new Set<string>();
  for (const h of hits) {
    const d = byId.get(h.id);
    if (d && !seen.has(d.id)) { ranked.push(d); seen.add(d.id); }
  }
  // Recency fill so a brand-new fact still appears when the query is thin.
  for (const d of docs) if (!seen.has(d.id)) { ranked.push(d); seen.add(d.id); }

  const picked: string[] = [];
  let used = 0;
  for (const d of ranked) {
    const line = d.kind === 'summary' ? `- Past conversation ${d.raw}` : `- ${d.raw}`;
    if (used + line.length > budget) continue;
    picked.push(line);
    used += line.length;
  }
  return { lines: picked, omitted: docs.length - picked.length };
}

/** Async prompt memory resolver that queries Honcho v3 when the active conversation or agent uses Honcho. */
export async function memoriesForPromptAsync(botId: string, budget = memoryConfig.promptMemoryChars): Promise<{ lines: string[]; omitted: number }> {
  if (!isMemoryEnabled(botId)) return { lines: [], omitted: 0 };
  const bot = getBotRow(botId);
  if (!bot) return { lines: [], omitted: 0 };
  const activeBackend = effectiveMemoryBackend(botId, bot.generation);
  if (activeBackend !== 'honcho' || !honchoConfig().enabled) {
    return memoriesForPrompt(botId, budget);
  }

  const recent = (db.prepare("SELECT body FROM rows WHERE bot_id=? AND generation=? AND kind='message' ORDER BY seq DESC LIMIT 12").all(botId, bot.generation) as any[])
    .map((r) => JSON.parse(r.body))
    .filter((b) => b.role === 'user')
    .slice(0, 3)
    .map((b) => String(b.text ?? ''))
    .join(' ');

  await pullHonchoConclusions(bot.user_id, botId).catch(() => 0);
  const honchoLines = await queryHonchoContextLines(bot.user_id, botId, bot.generation, recent).catch(() => [] as string[]);
  const base = memoriesForPrompt(botId, budget);

  if (!honchoLines.length) return base;

  const picked: string[] = [];
  const seenNorm = new Set<string>();
  let used = 0;

  for (const raw of [...honchoLines.map((l) => `- ${l}`), ...base.lines]) {
    const norm = raw.replace(/^-\s+/, '').trim().toLowerCase();
    if (!norm || seenNorm.has(norm)) continue;
    if (used + raw.length > budget) continue;
    seenNorm.add(norm);
    picked.push(raw);
    used += raw.length;
  }

  const totalCandidates = new Set([...honchoLines.map((l) => l.trim().toLowerCase()), ...base.lines.map((l) => l.replace(/^-\s+/, '').trim().toLowerCase())]).size;
  return { lines: picked, omitted: Math.max(0, totalCandidates - picked.length) };
}
