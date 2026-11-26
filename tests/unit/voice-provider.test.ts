import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---- Browser stand-ins so speech.ts can run: records which server route and voice each reply used. ----
const allCalls: { url: string; body: any }[] = [];
/** Speech requests sent, without the client-error reports. */
const heard = () => allCalls.filter((c) => !c.url.includes('client-error'));
let failXai = false;
class FakeAudio { src = ''; muted = false; playbackRate = 1; onended: null | (() => void) = null; onerror: null | (() => void) = null;
  play() { const end = this.src.startsWith('blob:') ? () => this.onended?.() : () => {}; setTimeout(end, 1); return Promise.resolve(); }
  pause() {} load() {} removeAttribute() { this.src = ''; } }
const store: Record<string, string> = {};
Object.assign(globalThis, {
  window: globalThis, Audio: FakeAudio,
  localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } },
  fetch: async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    allCalls.push({ url, body });
    if (url === '/api/voice/preview' && failXai) return new Response(JSON.stringify({ error: 'off' }), { status: 503 });
    return new Response(new Uint8Array(64), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
  },
});
URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {};
let deviceSpoken = 0;
Object.assign(globalThis, { speechSynthesis: { speak: (u: any) => { deviceSpoken++; setTimeout(() => u.onend?.(), 1); }, cancel() {}, getVoices: () => [] },
  SpeechSynthesisUtterance: class { onend: any; onerror: any; text: string; constructor(text: string) { this.text = text; } } });

const { speakText } = await import('../../web/src/lib/speech.ts');
const { spokenVoiceFor, ttsRequestFor, voicePatch, voiceChoicesFor, VOICE_PROVIDER_OPTIONS } = await import('../../web/src/lib/ttsText.ts');
const { START_LEAD_IN_S, RATE } = await import('../../web/src/voice/audio.ts');
const speak = (text: string, voice: any) => new Promise<void>((resolve) => { speakText(text, 'en-US', { onend: () => resolve(), onerror: () => resolve() }, voice); });

test('provider switch: labels, per-provider voice lists and where each pick is saved', () => {
  assert.deepEqual(VOICE_PROVIDER_OPTIONS.map((o) => o.label), ['Kokoro (free)', 'xAI (paid)']);
  assert.ok(voiceChoicesFor('kokoro').some((v) => v.id === 'af_heart'));
  assert.ok(voiceChoicesFor('xai').some((v) => v.id === 'eve'));
  assert.equal(voiceChoicesFor('xai').some((v) => v.id === 'af_heart'), false, 'each provider shows only its own voices');
  assert.deepEqual(voicePatch('xai', 'eve'), { voiceProvider: 'xai', voice: 'eve' });
  assert.deepEqual(voicePatch('kokoro', 'bf_emma'), { voiceProvider: 'kokoro', ttsVoice: 'bf_emma' });
  assert.equal(spokenVoiceFor({ voiceProvider: 'kokoro', ttsVoice: 'am_michael', voice: 'eve' }).voice, 'am_michael');
  assert.equal(spokenVoiceFor({ voiceProvider: 'xai', ttsVoice: 'am_michael', voice: 'eve' }).voice, 'eve');
  assert.equal(spokenVoiceFor({}).provider, 'kokoro', 'bots without a provider stay on Kokoro');
  assert.deepEqual(ttsRequestFor(spokenVoiceFor({ id: 'b1', voiceProvider: 'xai', voice: 'rex' }), 'hi', 'en-US'), { url: '/api/voice/preview', body: { botId: 'b1', voice: 'rex', text: 'hi', codec: 'mp3' } });
});

test('read-aloud goes through the server with the selected voice, for both providers, and a change is heard on the next reply', async () => {
  allCalls.length = 0; deviceSpoken = 0;
  const bot: any = { id: 'b1', voiceProvider: 'kokoro', ttsVoice: 'af_heart', voice: 'luna' };
  await speak('Hello there.', spokenVoiceFor(bot));
  bot.ttsVoice = 'am_michael';
  await speak('Hello again.', spokenVoiceFor(bot));
  bot.voiceProvider = 'xai'; bot.voice = 'eve';
  await speak('And now xAI.', spokenVoiceFor(bot));
  bot.voice = 'rex';
  await speak('Different xAI voice.', spokenVoiceFor(bot));
  assert.deepEqual(heard().map((c) => [c.url, c.body.voice]), [['/api/tts', 'af_heart'], ['/api/tts', 'am_michael'], ['/api/voice/preview', 'eve'], ['/api/voice/preview', 'rex']]);
  assert.equal(heard()[2].body.botId, 'b1');
  assert.equal(deviceSpoken, 0, 'speechSynthesis is not used while the server route works');
});

test('if xAI TTS fails it falls back to the bot’s Kokoro voice; the device voice is only the last resort', async () => {
  allCalls.length = 0; deviceSpoken = 0; failXai = true;
  await speak('Fallback please.', spokenVoiceFor({ id: 'b1', voiceProvider: 'xai', voice: 'eve', ttsVoice: 'bf_emma' }));
  failXai = false;
  assert.deepEqual(heard().map((c) => [c.url, c.body.voice]), [['/api/voice/preview', 'eve'], ['/api/tts', 'bf_emma']]);
  assert.equal(deviceSpoken, 0);
});

test('xAI realtime playback: 24 kHz context with a ~200 ms start lead-in', () => {
  assert.equal(RATE, 24000);
  assert.ok(START_LEAD_IN_S >= 0.18 && START_LEAD_IN_S <= 0.25);
  const src = fs.readFileSync(new URL('../../web/src/voice/audio.ts', import.meta.url), 'utf8');
  assert.match(src, /sampleRate: RATE/);
  assert.match(src, /catch \{ ctx = new Ctx\(\{ latencyHint: 'interactive' \}\); \}/, 'falls back when the browser refuses 24 kHz');
});

// ---- Server: the provider is stored per bot, defaults to Kokoro, and the xAI voice pick is saved. ----
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-voiceprov-'));
Object.assign(process.env, { SESSION_SECRET: 'test-session-secret', DB_PATH: path.join(temp, 'test.db'), FILES_PATH: path.join(temp, 'files'), ASSISTANT_CODEX_HOME: path.join(temp, 'codex'), DEV_LOGIN: '1', HOST: '127.0.0.1', COMPUTER_PROVIDER: 'disabled', MODEL_PROVIDER: 'codex', NODE_ENV: 'test' });
const { db } = await import('../../server/src/db.js');
const { api } = await import('../../server/src/routes.js');
const { ttsApi } = await import('../../server/src/tts.js');
const { Hono } = await import('hono');
const app = new Hono().route('/api', api).route('/api', ttsApi);
after(() => { db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('bot voice settings: provider + xAI voice persist, junk is rejected, new bots use Kokoro', async () => {
  const login = await app.request('/api/auth/dev', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@assistant.local', name: 'Tester' }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const req = (url: string, method = 'GET', body?: unknown) => app.request('/api' + url, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const bot = ((await (await req('/bots', 'POST', { name: 'Speaker' })).json()) as any).bot;
  assert.equal(bot.voiceProvider, 'kokoro');
  let r = (await (await req(`/bots/${bot.id}`, 'PATCH', { voiceProvider: 'xai', voice: 'Eve' })).json()) as any;
  assert.equal(r.bot.voiceProvider, 'xai'); assert.equal(r.bot.voice, 'eve');
  r = (await (await req(`/bots/${bot.id}`, 'PATCH', { voiceProvider: 'nonsense', ttsVoice: 'bf_emma' })).json()) as any;
  assert.equal(r.bot.voiceProvider, 'kokoro'); assert.equal(r.bot.ttsVoice, 'bf_emma'); assert.equal(r.bot.voice, 'eve', 'the xAI pick is kept for later');
  const st = (await (await req('/tts/status')).json()) as any;
  assert.equal(st.xai, false, 'xAI is reported off when the paid voice is not enabled');
});
