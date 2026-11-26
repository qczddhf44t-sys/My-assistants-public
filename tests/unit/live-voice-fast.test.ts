import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---- Browser stand-ins so speech.ts can run. ----
const played: string[] = [];
class FakeAudio { src = ''; muted = false; playbackRate = 1; onended: null | (() => void) = null; onerror: null | (() => void) = null;
  play() { if (this.src.startsWith('blob:')) { played.push(this.src.slice(5)); setTimeout(() => this.onended?.(), 1); } return Promise.resolve(); }
  pause() {} load() {} removeAttribute() { this.src = ''; } }
const ls: Record<string, string> = {};
Object.assign(globalThis, {
  window: globalThis, Audio: FakeAudio,
  localStorage: { getItem: (k: string) => ls[k] ?? null, setItem: (k: string, v: string) => { ls[k] = v; }, removeItem: (k: string) => { delete ls[k]; } },
  speechSynthesis: { speak: (u: any) => setTimeout(() => u.onend?.(), 1), cancel() {}, getVoices: () => [] },
  SpeechSynthesisUtterance: class { onend: any; onerror: any; text: string; constructor(text: string) { this.text = text; } },
});
const blobText = new Map<Blob, string>();
URL.createObjectURL = (b: Blob) => 'blob:' + (blobText.get(b) ?? '?'); URL.revokeObjectURL = () => {};

const { splitCompleted, SentenceStream, ReplyFeeder } = await import('../../web/src/lib/sentenceStream.ts');
const { EnergyVad } = await import('../../web/src/lib/vad.ts');
const { createSpeechQueue, setBrowserSynth } = await import('../../web/src/lib/speech.ts');
const { spokenVoiceFor } = await import('../../web/src/lib/ttsText.ts');
const { browserKokoroDevice } = await import('../../web/src/voice/browserKokoro.ts');

test('sentences are cut as soon as they are complete, abbreviations and decimals are not cut', () => {
  assert.deepEqual(splitCompleted('Hello there. How are'), { sentences: ['Hello there.'], rest: 'How are' });
  const r = splitCompleted('Meet Mr. Smith at 3.5 p.m. today. Then');
  assert.equal(r.sentences.length, 1);
  assert.match(r.sentences[0], /^Meet Mr\. Smith at 3\.5/);
  assert.equal(r.rest, 'Then');
});

test('SentenceStream yields each sentence once while text streams, then the tail on finish', () => {
  const s = new SentenceStream();
  const got: string[] = [];
  for (const partial of ['Sure', 'Sure, I can do that. Your', 'Sure, I can do that. Your meeting is at 3pm! Want', 'Sure, I can do that. Your meeting is at 3pm! Want me to move it']) got.push(...s.feed(partial));
  got.push(...s.finish());
  assert.deepEqual(got, ['Sure, I can do that.', 'Your meeting is at 3pm!', 'Want me to move it']);
});

test('ReplyFeeder follows streaming assistant rows in order and is done only after the job stops', () => {
  const f = new ReplyFeeder(10, true);
  const msg = (seq: number, text: string, streaming = false) => ({ seq, body: { type: 'message', role: 'assistant', text, streaming } });
  const a = 'The first sentence is here.', b = 'And a second one follows.', c = 'Then a later message.';
  let r = f.update([{ seq: 10, body: { type: 'message', role: 'user', text: 'hi' } }, msg(11, `${a} And a sec`, true)], true);
  assert.deepEqual(r, { sentences: [a], done: false });
  r = f.update([msg(11, `${a} ${b}`), msg(12, 'Then a lat', true)], true);
  assert.deepEqual(r.sentences, [b]);
  r = f.update([msg(11, `${a} ${b}`), msg(12, c)], false);
  assert.deepEqual(r, { sentences: [c], done: true });
});

test('EnergyVad: speech start, end after 600 ms of silence, and a higher bar while the bot talks', () => {
  const v = new EnergyVad({ silenceMs: 600 });
  let t = 0; const ev: string[] = [];
  const run = (rms: number, ms: number, bot = false) => { for (let i = 0; i < ms; i += 30) { const e = v.push(rms, (t += 30), bot); if (e) ev.push(`${e}@${t}`); } };
  run(0.002, 600);
  run(0.08, 300);
  assert.equal(ev.length, 1); assert.match(ev[0], /^speech-start/);
  run(0.002, 500);
  assert.equal(ev.length, 1, 'no end before 600 ms of silence');
  run(0.002, 200);
  assert.equal(ev.length, 2); assert.match(ev[1], /^speech-end/);
  // The bot's own voice leaking into the mic at a moderate level is not a barge-in…
  run(0.02, 600, true);
  assert.equal(ev.length, 2);
  // …the user talking over it is.
  run(0.12, 400, true);
  assert.match(ev[2] ?? '', /^speech-start/);
});

test('speech queue plays sentences in order even when a later one is synthesized first', async () => {
  setBrowserSynth(async (text) => {
    await new Promise((r) => setTimeout(r, text.startsWith('First') ? 40 : 1));
    const b = new Blob([text]); blobText.set(b, text); return b;
  });
  played.length = 0;
  const voice = spokenVoiceFor({ voiceProvider: 'kokoro', ttsVoice: 'af_bella' } as any);
  let ended = false; let first = -1;
  const q = createSpeechQueue(voice, () => 'en-US', { onend: () => { ended = true; }, onfirstaudio: (ms) => { first = ms; } });
  q.push('First sentence.'); q.push('Second one.'); q.push('Third.');
  await new Promise((r) => setTimeout(r, 20));
  q.end();
  for (let i = 0; i < 100 && !ended; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(played, ['First sentence.', 'Second one.', 'Third.']);
  assert.ok(ended && first >= 0);
  setBrowserSynth(null);
});

test('barge-in: cancel stops the queue at once and drops what is left', async () => {
  setBrowserSynth(async (text) => { await new Promise((r) => setTimeout(r, 5)); const b = new Blob([text]); blobText.set(b, text); return b; });
  played.length = 0;
  let ended = false;
  const q = createSpeechQueue(spokenVoiceFor({ voiceProvider: 'kokoro', ttsVoice: 'af_bella' } as any), () => 'en-US', { onend: () => { ended = true; } });
  q.push('A.'); q.push('B.'); q.push('C.');
  q.cancel();
  q.push('D.'); q.end();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(played, []);
  assert.equal(ended, false);
  setBrowserSynth(null);
});

test('browser Kokoro only with WebGPU, never on iPhone', () => {
  assert.equal(browserKokoroDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', gpu: {} }), 'webgpu');
  assert.equal(browserKokoroDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }), null);
  assert.equal(browserKokoroDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', gpu: {} }), null);
});

// ---- Server: the fast voice path never bypasses the action gate. ----
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-fast-'));
Object.assign(process.env, { SESSION_SECRET: 'test-session-secret', DB_PATH: path.join(temp, 'test.db'), FILES_PATH: path.join(temp, 'files'), ASSISTANT_CODEX_HOME: path.join(temp, 'codex'), DEV_LOGIN: '1', HOST: '127.0.0.1', COMPUTER_PROVIDER: 'disabled', MODEL_PROVIDER: 'codex', NODE_ENV: 'test' });
const { db } = await import('../../server/src/db.js');
const { api } = await import('../../server/src/routes.js');
const { talkApi, parseFastReply, mustHandOff, fastSystemPrompt, fastModelOptions } = await import('../../server/src/talk-fast.js');
const { Hono } = await import('hono');
const app = new Hono().route('/api', api).route('/api', talkApi);
after(() => { db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('parseFastReply: junk, empty or unclear replies hand off to the main agent', () => {
  assert.deepEqual(parseFastReply('{"say":"Hey! Doing well.","handoff":false}'), { say: 'Hey! Doing well.', handoff: false });
  assert.deepEqual(parseFastReply('{"say":"Sure, one sec."}'), { say: 'Sure, one sec.', handoff: true });
  assert.equal(parseFastReply('not json').handoff, true);
  assert.equal(parseFastReply('{"say":"","handoff":false}').handoff, true);
  assert.match(fastSystemPrompt({ name: 'Quinn' }, 'Alex'), /NO tools/);
  assert.equal(fastModelOptions('openai/gpt-oss-20b').reasoning_effort, 'low');
  assert.equal(fastModelOptions('llama-3.1-8b-instant').reasoning_effort, undefined);
});

test('/api/talk/fast: login required, other bots refused, secrets and missing Groq hand off without a model call', async () => {
  assert.equal((await app.request('/api/talk/fast', { method: 'POST', body: '{}' })).status, 401);
  const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@assistant.local', name: 'Tester' }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const req = (url: string, body: unknown) => app.request('/api' + url, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const bot = ((await (await req('/bots', { name: 'Talker' })).json()) as any).bot;
  assert.equal((await req('/talk/fast', { botId: 'bot_nope', text: 'hi' })).status, 404);
  let calls = 0; const realFetch = globalThis.fetch;
  globalThis.fetch = (async (...a: Parameters<typeof fetch>) => { calls++; return realFetch(...a); }) as typeof fetch;
  try {
    const secret = (await (await req('/talk/fast', { botId: bot.id, text: 'my key is sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD' })).json()) as any;
    assert.equal(secret.handoff, true); assert.equal(secret.reason, 'secret');
    const noKey = (await (await req('/talk/fast', { botId: bot.id, text: 'send the email to Sam' })).json()) as any;
    assert.equal(noKey.handoff, true); assert.equal(noKey.reason, 'no-groq');
    assert.equal(calls, 0, 'no model was called');
  } finally { globalThis.fetch = realFetch; }
  assert.equal(mustHandOff(bot.id, 'hello'), null);
});
