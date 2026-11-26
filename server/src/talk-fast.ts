import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { appendRow, getBotRow, getLive, listRows } from './store.js';
import { groqKeyFor } from './stt-groq.js';
import { detectPastedSecret } from './secrets.js';
import { isConfirmation, isRefusal } from './action-gate.js';
import { pendingGateApproval } from './agent/loop.js';
import type { MessageBody } from './types.js';

/**
 * Fast spoken replies for Talk / the call panel, on the user's own free Groq account (free tier, no billing).
 * The fast model gets NO tools: it can only talk. Anything that needs an action, a lookup, memory or fresh
 * information is handed back to the client, which sends the user's own words to the bot's main agent as a
 * normal message, so the action gate (server/src/action-gate.ts) applies exactly as for typed messages.
 */
export const talkApi = new Hono<AuthVars>();
talkApi.use('/talk/*', requireUser);

const GROQ = 'https://api.groq.com/openai/v1';
/** Fastest free-tier chat models first; the first one the account can use wins. */
export const FAST_MODELS = ['openai/gpt-oss-20b', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile'];
const modelCache = new Map<string, { at: number; model: string | null }>();

async function fastModelFor(key: string): Promise<string | null> {
  if (process.env.GROQ_TALK_MODEL) return process.env.GROQ_TALK_MODEL;
  const hit = modelCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.model;
  let model: string | null = FAST_MODELS[0];
  try {
    const r = await fetch(`${GROQ}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(4000) });
    if (r.ok) {
      const j = (await r.json()) as { data?: { id: string; active?: boolean }[] };
      const ids = new Set((j.data ?? []).filter((m) => m.active !== false).map((m) => m.id));
      model = FAST_MODELS.find((m) => ids.has(m)) ?? null;
    }
  } catch { /* keep the default */ }
  modelCache.set(key, { at: Date.now(), model });
  return model;
}

export function fastSystemPrompt(bot: { name: string; instructions?: string | null }, firstName: string): string {
  const persona = String(bot.instructions ?? '').trim().slice(0, 1200);
  return [
    `You are ${bot.name}, talking with ${firstName} on a live voice call. ${persona ? `Your persona:\n${persona}\n` : ''}`,
    'Rules:',
    '- Reply like a person on the phone: 1 or 2 short sentences, plain words, no lists, no markdown, no emojis.',
    '- You have NO tools. You cannot send, write, open, book, schedule, remember, search, browse, or check mail, calendar, files, tasks or the web, and you do not know recent events or anything about the user beyond this chat.',
    '- If the user wants any of that, or asks something you can only answer with a lookup or memory, set "handoff": true and "say" exactly "Sure, give me a second." Never claim you did, checked or found anything.',
    '- Otherwise (small talk, opinions, general knowledge, clarifying questions) answer directly with "handoff": false.',
    'Answer ONLY with JSON: {"say": "...", "handoff": true|false}',
  ].join('\n');
}

/** gpt-oss models think first: keep that short so the spoken reply comes back in well under a second. */
export function fastModelOptions(model: string): Record<string, unknown> {
  return model.startsWith('openai/gpt-oss') ? { max_tokens: 300, reasoning_effort: 'low', include_reasoning: false } : { max_tokens: 160 };
}

/** Parse the model's JSON. Anything unusable is a handoff, so the main agent answers instead. */
export function parseFastReply(raw: string): { say: string; handoff: boolean } {
  try {
    const j = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as { say?: unknown; handoff?: unknown };
    const say = String(j.say ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
    if (!say) return { say: '', handoff: true };
    return { say, handoff: j.handoff !== false };
  } catch {
    return { say: '', handoff: true };
  }
}

/** Cases that must go to the main agent no matter what the fast model would say. */
export function mustHandOff(botId: string, text: string): string | null {
  if (detectPastedSecret(text)) return 'secret';
  if (getLive(botId).isRunning) return 'busy';
  if (pendingGateApproval(botId) && (isConfirmation(text) || isRefusal(text))) return 'confirm';
  if (pendingGateApproval(botId)) return 'pending-approval';
  return null;
}

talkApi.post('/talk/fast', async (c) => {
  const user = c.get('user');
  const p = await c.req.json<{ botId?: string; text?: string }>().catch(() => ({} as { botId?: string; text?: string }));
  const bot = p.botId ? getBotRow(p.botId) : null;
  if (!bot || bot.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  const text = String(p.text ?? '').trim().slice(0, 2000);
  if (!text) return c.json({ error: 'empty' }, 400);
  const forced = mustHandOff(bot.id, text);
  if (forced) return c.json({ handoff: true, say: '', reason: forced });
  const key = groqKeyFor(user.id);
  if (!key) return c.json({ handoff: true, say: '', reason: 'no-groq' });
  const model = await fastModelFor(key);
  if (!model) return c.json({ handoff: true, say: '', reason: 'no-model' });
  const history = listRows(bot.id, { limit: 40 })
    .filter((r) => r.body.type === 'message' && (r.body.role === 'user' || r.body.role === 'assistant') && !(r.body as MessageBody).streaming)
    .slice(-10)
    .map((r) => ({ role: (r.body as MessageBody).role as 'user' | 'assistant', content: String((r.body as MessageBody).text ?? '').slice(0, 600) }));
  const firstName = String(user.name ?? '').split(/\s+/)[0] || 'the user';
  const started = Date.now();
  const r = await fetch(`${GROQ}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, temperature: 0.6, ...fastModelOptions(model), response_format: { type: 'json_object' }, messages: [{ role: 'system', content: fastSystemPrompt(bot, firstName) }, ...history, { role: 'user', content: text }] }),
    signal: AbortSignal.timeout(6000),
  }).catch(() => null);
  const j = (await r?.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; error?: { failed_generation?: string } } | undefined;
  // JSON mode can reject a reply that is almost right; Groq returns it as failed_generation.
  const raw = r?.ok ? j?.choices?.[0]?.message?.content ?? '' : r?.status === 400 ? j?.error?.failed_generation ?? '' : '';
  if (!raw) {
    console.warn('[talk] fast reply failed', r?.status ?? 'network');
    return c.json({ handoff: true, say: '', reason: r?.status === 429 ? 'rate-limited' : 'error' });
  }
  const reply = parseFastReply(raw);
  console.log('[talk] fast', { bot: bot.id.slice(0, 8), model, ms: Date.now() - started, handoff: reply.handoff });
  if (reply.handoff) return c.json({ handoff: true, say: reply.say, ms: Date.now() - started });
  // A plain conversational turn: keep the chat history complete without starting an agent job.
  const from: MessageBody['from'] = { kind: 'voice', id: 'talk', name: 'Voice' };
  const userRow = appendRow(bot.id, 'message', { type: 'message', role: 'user', text, from });
  const botRow = appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: reply.say });
  return c.json({ handoff: false, say: reply.say, userSeq: userRow.seq, seq: botRow.seq, ms: Date.now() - started });
});
