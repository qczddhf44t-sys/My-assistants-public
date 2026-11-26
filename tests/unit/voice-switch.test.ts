import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { botSpokenVoice, kokoroChunkTimeoutMs, speechChunks, FIRST_SPEECH_CHUNK, SPEECH_CHUNK } from '../../web/src/lib/ttsText.ts';
import { useCallPrefs } from '../../web/src/lib/callPrefs.ts';
import { resolveKokoroVoice } from '../../server/src/tts-text.ts';

// Measured on the VM's CPU Kokoro: ~65 ms of synthesis per character, plus ~2 s of overhead per request.
const kokoroSeconds = (chars: number) => 2 + chars * 0.065;
const long = 'Here is a longer reply that the assistant might read aloud during a call. '.repeat(12);

test('the first spoken chunk is short and every chunk finishes before its deadline, so Kokoro is not abandoned for the device voice', () => {
  const chunks = speechChunks(long);
  assert.ok(chunks[0].length <= FIRST_SPEECH_CHUNK);
  for (const c of chunks.slice(1)) assert.ok(c.length <= SPEECH_CHUNK);
  assert.equal(chunks.join(' '), long.replace(/\s+/g, ' ').trim(), 'nothing is dropped or repeated');
  for (const c of chunks) assert.ok(kokoroChunkTimeoutMs(c.length) > kokoroSeconds(c.length) * 1000 * 1.2, `deadline covers ${c.length} chars`);
  // The old setup: one 450-char first chunk against a flat 12 s timeout. That is the bug.
  assert.ok(kokoroSeconds(450) * 1000 > 12_000);
  assert.deepEqual(speechChunks('  Hi there.  '), ['Hi there.']);
  assert.deepEqual(speechChunks('   '), []);
});

test('switching a voice changes what is spoken: the bot setting is the only source and is read at speak time', () => {
  const bot = { ttsVoice: 'af_heart' };
  assert.equal(botSpokenVoice(bot), 'af_heart');
  bot.ttsVoice = 'am_michael'; // changed in Bot settings or the call gear, mid-call
  assert.equal(botSpokenVoice(bot), 'am_michael');
  assert.equal(resolveKokoroVoice('en-US', botSpokenVoice(bot)), 'am_michael', 'the server keeps the pick for English');
  assert.equal(resolveKokoroVoice('en-US', 'bf_emma'), 'bf_emma');
  assert.equal(botSpokenVoice({ ttsVoice: 'luna' }), 'af_heart', 'non-Kokoro ids fall back to the Kokoro default');
  assert.equal(botSpokenVoice(undefined), 'af_heart');
  // No separate call-panel override that could pin an old voice.
  assert.equal('voice' in useCallPrefs.getState(), false);
  const liveTalk = fs.readFileSync(new URL('../../web/src/lib/liveTalk.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(liveTalk, /useCallPrefs\.getState\(\)\.voice/);
});

test('a leftover "device voice" preference no longer pins the device voice', async () => {
  const speech = fs.readFileSync(new URL('../../web/src/lib/speech.ts', import.meta.url), 'utf8');
  assert.match(speech, /TTS_ENGINE_KEY = 'assistant\.spokenEngine\.v2'/);
  assert.doesNotMatch(speech, /KOKORO_TIMEOUT_MS = 12_000/);
});
