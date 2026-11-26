import test from 'node:test';
import assert from 'node:assert/strict';
import { micErrorMessage, normalizeMicError, pickBestSpeechVoice, scoreSpeechVoice, type SpeechVoiceLike } from '../../web/src/lib/speech.js';

const voice = (name: string, lang: string, extra: Partial<SpeechVoiceLike> = {}): SpeechVoiceLike => ({ name, lang, ...extra });

test('pickBestSpeechVoice prefers premium/enhanced/natural voices in the requested language', () => {
  const voices = [
    voice('Compact Samantha', 'en-US'),
    voice('Samantha', 'en-US'),
    voice('Samantha (Enhanced)', 'en-US'),
    voice('Google US English', 'en-US'),
    voice('Thomas (Premium)', 'fr-FR'),
  ];
  assert.equal(pickBestSpeechVoice('en-US', voices)?.name, 'Samantha (Enhanced)');
  assert.equal(pickBestSpeechVoice('fr-FR', voices)?.name, 'Thomas (Premium)');
  const chrome = [
    voice('Microsoft David', 'en-US'),
    voice('Google UK English Female', 'en-GB'),
    voice('Google US English', 'en-US'),
    voice('eSpeak', 'en-US'),
  ];
  assert.equal(pickBestSpeechVoice('en-US', chrome)?.name, 'Google US English');
  const premium = [
    voice('Samantha (Enhanced)', 'en-US'),
    voice('Siri Female (Premium)', 'en-US'),
    voice('Google US English', 'en-US'),
  ];
  assert.equal(pickBestSpeechVoice('en-US', premium)?.name, 'Siri Female (Premium)');
});

test('scoreSpeechVoice rejects a mismatched language and prefers exact locale matches', () => {
  assert.ok(scoreSpeechVoice(voice('Samantha (Enhanced)', 'en-US'), 'en-US') > scoreSpeechVoice(voice('Samantha (Enhanced)', 'en-GB'), 'en-US'));
  assert.equal(scoreSpeechVoice(voice('Thomas', 'fr-FR'), 'en-US'), -1);
  assert.ok(scoreSpeechVoice(voice('Samantha (Enhanced)', 'en-US'), 'en') > 0);
});

test('micErrorMessage explains permission, silence, and capture failures', () => {
  assert.match(micErrorMessage('not-allowed'), /Allow the microphone/);
  assert.match(micErrorMessage({ error: 'service-not-allowed' }), /Allow the microphone/);
  assert.match(micErrorMessage('no-speech'), /didn't hear anything/);
  assert.match(micErrorMessage('audio-capture'), /couldn't be started/);
  assert.match(micErrorMessage('network'), /network connection/);
  assert.equal(micErrorMessage('aborted'), '');
  assert.match(micErrorMessage('something-else'), /Microphone error: something-else/);
  assert.equal(normalizeMicError({ error: 'not-allowed' }), 'not-allowed');
  assert.equal(normalizeMicError('no-speech'), 'no-speech');
});
