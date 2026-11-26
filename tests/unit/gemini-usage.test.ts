import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlmHttpError } from '../../server/src/providers/llm-http.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-gemini-usage-tests-'));
Object.assign(process.env, {
  SESSION_SECRET: process.env.SESSION_SECRET || 'test-session-secret-gemini-usage',
  HOST: '127.0.0.1',
  DEV_LOGIN: '1',
  NODE_ENV: 'test',
  MODEL_PROVIDER: 'codex',
  DB_PATH: path.join(temp, 'test.db'),
  FILES_PATH: path.join(temp, 'files'),
  ASSISTANT_CODEX_HOME: path.join(temp, 'codex'),
});

const { isGeminiFreeTierModel, geminiApiFreeLimits } = await import('../../server/src/providers/llm-models.js');
const {
  sanitizeGeminiSchema, explainGeminiError, mergeGeminiCredentials, geminiAuthOrder, geminiEntitlement, GEMINI_NO_FREE_TIER,
} = await import('../../server/src/providers/gemini.js');
const { usageTooltip } = await import('../../web/src/lib/chatModels.js');

test('Omni and Pro are not treated as AI Studio free-tier chat models', () => {
  assert.equal(isGeminiFreeTierModel('gemini-omni-1.2-flash'), false);
  assert.equal(isGeminiFreeTierModel('gemini-3.5-flash-lite'), true);
  assert.equal(geminiApiFreeLimits('gemini-omni-1.2-flash').included, false);
  assert.equal(geminiApiFreeLimits('gemini-3.5-flash-lite').rpd, 500);
});

test('Gemini tool schemas drop additionalProperties', () => {
  const cleaned = sanitizeGeminiSchema({
    type: 'object',
    properties: { path: { type: 'string', additionalProperties: false } },
    required: ['path'],
    additionalProperties: false,
  }) as any;
  assert.equal(cleaned.additionalProperties, undefined);
  assert.equal(cleaned.properties.path.additionalProperties, undefined);
  assert.equal(cleaned.properties.path.type, 'string');
});

test('Gemini errors show the real reason instead of temporarily unavailable', () => {
  const schema = explainGeminiError(new LlmHttpError(400, 'Invalid JSON payload received. Unknown name "additionalProperties" at tools[0].function_declarations[0].parameters'));
  assert.equal(schema.code, 'unavailable');
  assert.match(schema.message, /additionalProperties|rejected/i);
  assert.doesNotMatch(schema.message, /temporarily unavailable/);

  const zero = explainGeminiError(new LlmHttpError(429, 'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-omni-1.2-flash'));
  assert.equal(zero.code, 'model_unavailable');
  assert.match(zero.message, /isn.t included|quota is 0|not included/i);

  const daily = explainGeminiError(new LlmHttpError(429, 'Generate content requests per day limit exceeded on Free Tier.'));
  assert.equal(daily.code, 'usage_limit');
  assert.ok(daily.resetsAt && daily.resetsAt > Date.now());
  assert.match(daily.message, /daily API limit|resets/i);
});

test('API key and Google sign-in can be stored together; the API key is the default active path', () => {
  const merged = mergeGeminiCredentials({ refreshToken: 'rt', authMode: 'oauth', projectId: 'proj' }, { apiKey: 'AIzaSyAAAAAAAAAAAAAAAAAAAAAAAA', preferredAuth: 'api_key' });
  assert.equal(merged.refreshToken, 'rt');
  assert.equal(merged.apiKey?.startsWith('AIza'), true);
  assert.deepEqual(geminiAuthOrder(merged), ['api_key', 'oauth']);
  const info = geminiEntitlement(merged);
  assert.equal(info.authMode, 'both');
  assert.equal(info.activeAuth, 'api_key');
  assert.match(info.entitlement, /API key/i);
  assert.match(GEMINI_NO_FREE_TIER, /Use an AI Studio API key/);
});

test('usage tooltip leads with Limit reached when remaining is 0%', () => {
  const at = Date.parse('2026-11-16T16:00:00+01:00');
  const text = usageTooltip({
    remainingPercent: 0, estimated: false, source: 'provider',
    windows: [{ label: 'Daily', usedPercent: 100, resetsAt: at }],
    note: 'This AI Studio API key reached its daily API limit.',
  }, Date.parse('2026-11-16T08:30:00+01:00'));
  assert.match(text, /Limit reached/);
  assert.match(text, /resets/);
  const credits = usageTooltip({ remainingPercent: 0, estimated: false, source: 'balance', windows: [{ label: 'Credits', usedPercent: 100, resetsAt: null }], note: 'No credits' });
  assert.match(credits, /No credits/);
});
