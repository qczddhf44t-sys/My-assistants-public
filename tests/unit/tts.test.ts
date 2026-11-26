import test from 'node:test';
import assert from 'node:assert/strict';
import { chunkTextForTts, parseKokoroVoice, resolveKokoroVoice, stripForSpeech, voiceForLang } from '../../server/src/tts-text.js';
import { parseTtsEngine, spokenEngineAfterAttempt } from '../../web/src/lib/speech.js';

test('stripForSpeech removes markdown before synthesis', () => {
  const spoken = stripForSpeech('# Title\n\nPlease read **this** [link](https://example.com) and `code`.');
  assert.equal(spoken, 'Title\n\nPlease read this link and code.');
  assert.doesNotMatch(spoken, /#|\*\*|https:|`/);
});

test('voiceForLang picks Heart for English and Siwis for French', () => {
  assert.equal(voiceForLang('en-US'), 'af_heart');
  assert.equal(voiceForLang('en'), 'af_heart');
  assert.equal(voiceForLang('en-GB'), 'bf_emma');
  assert.equal(voiceForLang('fr-FR'), 'ff_siwis');
  assert.equal(voiceForLang('fr'), 'ff_siwis');
});

test('chunkTextForTts keeps sentences together and splits long text', () => {
  assert.deepEqual(chunkTextForTts('Hello there. How are you?'), ['Hello there. How are you?']);
  const long = `${'This is a complete sentence. '.repeat(40)}End.`;
  const chunks = chunkTextForTts(long, 80);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(' '), long.replace(/\s+/g, ' ').trim());
  assert.ok(chunks.every((chunk) => chunk.length <= 80 || !chunk.includes(' ')));
});

test('parseTtsEngine defaults to Kokoro and only switches when Device is chosen', () => {
  assert.equal(parseTtsEngine(undefined), 'kokoro');
  assert.equal(parseTtsEngine('kokoro'), 'kokoro');
  assert.equal(parseTtsEngine('device'), 'device');
  assert.equal(parseTtsEngine('something-else'), 'kokoro');
});

test('Talk falls back to the device voice when Kokoro fails or Device is selected', () => {
  assert.equal(spokenEngineAfterAttempt('kokoro', true), 'kokoro');
  assert.equal(spokenEngineAfterAttempt('kokoro', false), 'device');
  assert.equal(spokenEngineAfterAttempt('device', true), 'device');
  assert.equal(spokenEngineAfterAttempt('device', false), 'device');
});

test('parseKokoroVoice accepts the offered voices and resolveKokoroVoice honors a bot pick', () => {
  assert.equal(parseKokoroVoice('af_bella'), 'af_bella');
  assert.equal(parseKokoroVoice('am_michael'), 'am_michael');
  assert.equal(parseKokoroVoice('not-a-voice'), null);
  assert.equal(resolveKokoroVoice('en-US', 'af_bella'), 'af_bella');
  assert.equal(resolveKokoroVoice('en-US', 'nope'), 'af_heart');
  assert.equal(resolveKokoroVoice('fr-FR', 'af_heart'), 'ff_siwis');
  assert.equal(resolveKokoroVoice('fr-FR', 'ff_siwis'), 'ff_siwis');
});
