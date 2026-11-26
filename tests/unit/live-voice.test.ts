import test from 'node:test';
import assert from 'node:assert/strict';
import { completedAssistantAfter, liveVoiceStatusLabel, nextLiveVoicePhase, spokenTranscript, stripForSpeech, type LiveVoiceEvent, type LiveVoicePhase } from '../../web/src/lib/liveVoice.js';

test('live voice state machine walks the listen-think-speak loop and can be interrupted or ended', () => {
  const walk = (phase: LiveVoicePhase, events: LiveVoiceEvent[]) => events.reduce((current, event) => nextLiveVoicePhase(current, event), phase);
  assert.equal(walk('idle', ['start', 'heard', 'reply-ready', 'spoken']), 'listening');
  assert.equal(walk('idle', ['start', 'heard', 'reply-empty']), 'listening');
  assert.equal(nextLiveVoicePhase('speaking', 'interrupt'), 'listening');
  assert.equal(nextLiveVoicePhase('thinking', 'end'), 'idle');
  assert.equal(nextLiveVoicePhase('listening', 'fatal'), 'idle');
  assert.equal(nextLiveVoicePhase('idle', 'heard'), 'idle');
  assert.equal(nextLiveVoicePhase('thinking', 'start'), 'thinking');
});

test('live voice status labels cover phases, a resume nudge, and errors', () => {
  assert.equal(liveVoiceStatusLabel('listening'), 'Listening');
  assert.equal(liveVoiceStatusLabel('thinking'), 'Thinking');
  assert.equal(liveVoiceStatusLabel('speaking'), 'Speaking');
  assert.equal(liveVoiceStatusLabel('idle'), 'Talk');
  assert.equal(liveVoiceStatusLabel('listening', { needsGesture: true }), 'Tap to keep talking');
  assert.equal(liveVoiceStatusLabel('speaking', { error: 'Allow the microphone in your browser settings.' }), 'Allow the microphone in your browser settings.');
});

test('stripForSpeech removes markdown so replies are readable aloud', () => {
  assert.equal(stripForSpeech('**Hello** _world_'), 'Hello world');
  assert.equal(stripForSpeech('See [the docs](https://example.com) now.'), 'See the docs now.');
  assert.equal(stripForSpeech('```js\nconst x = 1;\n```\nDone.'), 'Done.');
  assert.equal(stripForSpeech('# Title\n\n- one\n- two'), 'Title\none\ntwo');
  assert.equal(stripForSpeech('Use `npm test` please.'), 'Use npm test please.');
});

test('completedAssistantAfter returns the latest finished reply after the user turn', () => {
  const rows = [
    { seq: 1, body: { type: 'message', role: 'user', text: 'Hi' } },
    { seq: 2, body: { type: 'message', role: 'assistant', text: 'Older reply' } },
    { seq: 3, body: { type: 'message', role: 'user', text: 'Next' } },
    { seq: 4, body: { type: 'message', role: 'assistant', text: 'Streaming…', streaming: true } },
    { seq: 5, body: { type: 'event', text: 'ignored' } },
    { seq: 6, body: { type: 'message', role: 'assistant', text: '  Final answer.  ' } },
  ];
  assert.equal(completedAssistantAfter(rows, 3), 'Final answer.');
  assert.equal(completedAssistantAfter(rows, 6), null);
  assert.equal(completedAssistantAfter(rows.filter((row) => row.seq <= 4), 3), null);
});

test('spokenTranscript joins recognition results and can ignore interim fragments', () => {
  const results = [
    { isFinal: true, 0: { transcript: 'Plan my ' } },
    { isFinal: false, 0: { transcript: 'week' } },
  ];
  assert.equal(spokenTranscript(results, 'all'), 'Plan my week');
  assert.equal(spokenTranscript(results, 'final'), 'Plan my');
  assert.equal(spokenTranscript([], 'all'), '');
});
