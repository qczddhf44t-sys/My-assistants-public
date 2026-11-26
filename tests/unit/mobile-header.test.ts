import test from 'node:test';
import assert from 'node:assert/strict';

const { dedupeAccountLabel, chatModelLine, compactModelLabel } = await import('../../web/src/lib/chatModels.js');

test('model line does not repeat the provider in the account name', () => {
  assert.equal(dedupeAccountLabel('ChatGPT · ChatGPT Khalgmail'), 'ChatGPT · Khalgmail');
  assert.equal(dedupeAccountLabel('Gemini (free tier) · Gemini khaki'), 'Gemini (free tier) · khaki');
  assert.equal(dedupeAccountLabel('ChatGPT · Work'), 'ChatGPT · Work');
  assert.equal(dedupeAccountLabel('ChatGPT'), 'ChatGPT');
  assert.equal(dedupeAccountLabel('ChatGPT · ChatGPT'), 'ChatGPT');
  assert.equal(chatModelLine({ provider: 'chatgpt', model: 'gpt-6.1-sol', label: 'ChatGPT · ChatGPT Khalgmail', didFallback: false }), 'ChatGPT · Khalgmail · gpt-6.1-sol');
  assert.equal(chatModelLine(null), 'Model');
});

test('compact phone chip shows a short model or account name', () => {
  assert.equal(compactModelLabel({ provider: 'chatgpt', model: 'gpt-6.1-sol', label: 'ChatGPT · Khalgmail' }), 'GPT-6.1 Sol');
  assert.equal(compactModelLabel({ provider: 'gemini', model: 'gemini-3.5-flash-lite', label: 'Gemini (free tier)' }), 'Gemini 3.5 Flash Lite');
  assert.equal(compactModelLabel({ provider: 'custom', model: 'accounts/org/models/llama-3.3-70b', label: 'Custom model (your key)' }), 'Llama 3.3 70b');
  assert.equal(compactModelLabel({ provider: 'chatgpt', model: null, label: 'ChatGPT · ChatGPT Khalgmail', accountLabel: 'ChatGPT Khalgmail' }), 'Khalgmail');
  assert.equal(compactModelLabel({ provider: 'gemini', model: null, label: 'Gemini (free tier)' }), 'Gemini');
});
