import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SESSION_SECRET ||= 'test-secret-antigravity-0123456789';
process.env.DB_PATH ||= path.join(os.tmpdir(), `agy-unit-${process.pid}.db`);

const { AntigravityProvider, agyAccountHome, buildAgyPrompt, classifyAgyError, listAgyModels, parseAgyModelsOutput, parseAgyQuotaModels } = await import('../../server/src/providers/antigravity.ts');
const { ProviderError } = await import('../../server/src/providers/types.ts');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fake-bin-'));
after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(process.env.DB_PATH!, { force: true });
});

function makeFakeAgy(name: string, scriptBody: string): string {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return file;
}

describe('parseAgyModelsOutput', () => {
  it('parses model slugs and display names while stripping spinner and ANSI sequences', () => {
    const raw = [
      '\r\x1b[36m⠋ Fetching available models...\x1b[0m\r\x1b[36m⠙ Fetching available models...\x1b[0m\rgemini-4-neon-medium      Gemini 4 Neon (Medium)',
      'gemini-4-hydrogen         Gemini 4 Hydrogen',
      'gemini-4-argon-high\tGemini 4 Argon (High)',
      'gemini-4-hydrogen         Duplicate Should Be Ignored',
    ].join('\n');
    const parsed = parseAgyModelsOutput(raw);
    assert.deepEqual(parsed, [
      { id: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
      { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' },
      { id: 'gemini-4-argon-high', displayName: 'Gemini 4 Argon (High)' },
    ]);
  });

  it('keeps prompt under Linux MAX_ARG_STRLEN (128KB) on 600KB histories while preserving system prompt, latest user message, and tools', () => {
    const input: any[] = [
      { role: 'system', content: 'SYSTEM_MARKER_START ' + 'x'.repeat(30_000) + ' SYSTEM_MARKER_END' },
    ];
    for (let i = 0; i < 60; i++) {
      input.push({ role: 'user', content: `old message ${i} ` + 'y'.repeat(10_000) });
    }
    input.push({ role: 'user', content: 'LATEST_USER_MESSAGE_YO' });
    const tools = [{ type: 'function', name: 'mac_shell', description: 'Run a shell command', parameters: { type: 'object' } }];
    const prompt = buildAgyPrompt({ input, tools, signal: new AbortController().signal }, tools);
    assert.ok(Buffer.byteLength(prompt, 'utf8') <= 95_000, `Prompt bytes ${Buffer.byteLength(prompt, 'utf8')} exceeded 95KB`);
    assert.ok(prompt.includes('SYSTEM_MARKER_START'));
    assert.ok(prompt.includes('LATEST_USER_MESSAGE_YO'));
    assert.ok(prompt.includes('"availableFunctions"'));
    assert.ok(prompt.includes('"mac_shell"'));
  });
});

describe('listAgyModels', () => {
  it('returns parsed models from an agy binary', async () => {
    const fake = makeFakeAgy('agy-models-ok', `
      if (process.argv[2] === 'models') {
        process.stdout.write('gemini-4-neon     Gemini 4 Neon\\ngemini-4-argon    Gemini 4 Argon\\n');
        process.exit(0);
      }
      process.exit(1);
    `);
    const models = await listAgyModels(undefined, fake);
    assert.equal(models.length, 2);
    assert.equal(models[0].id, 'gemini-4-neon');
    assert.equal(models[1].displayName, 'Gemini 4 Argon');
  });

  it('throws login_required when agy reports an auth error', async () => {
    const fake = makeFakeAgy('agy-models-auth', `
      process.stderr.write('Error: unauthenticated, please sign in\\n');
      process.exit(1);
    `);
    await assert.rejects(
      () => listAgyModels(undefined, fake),
      (err: any) => err instanceof ProviderError && err.code === 'login_required',
    );
  });

  it('throws unavailable when binary path does not exist', async () => {
    await assert.rejects(
      () => listAgyModels(undefined, path.join(tmpDir, 'does-not-exist-agy')),
      (err: any) => err instanceof ProviderError && err.code === 'unavailable',
    );
  });

  it('rejects with Google verification URL when agy models exits 0 with fallback models but cli.log records Verify your account', async () => {
    const accountId = `test_verify_${process.pid}`;
    const home = agyAccountHome(accountId);
    const logDir = path.join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(logDir, { recursive: true });
    try {
      const fake = makeFakeAgy('agy-models-verify', `
        const fs = require('node:fs');
        const path = require('node:path');
        const logPath = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'cli.log');
        fs.writeFileSync(logPath, JSON.stringify({
          status: 'PERMISSION_DENIED',
          validation_error_message: 'Verify your account to continue.',
          validation_url: 'https://accounts.google.com/v3/signin/continue?plt=TESTTOKEN123'
        }));
        process.stdout.write('gemini-3.8-flash-high\\tGemini 3.8 Flash (High)\\n');
        process.exit(0);
      `);
      await assert.rejects(
        () => listAgyModels(undefined, fake, accountId),
        (err: any) =>
          err instanceof ProviderError
          && err.code === 'login_required'
          && err.message.includes('Google requires verifying this account')
          && err.message.includes('https://accounts.google.com/v3/signin/continue?plt=TESTTOKEN123'),
      );
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('classifyAgyError', () => {
  it('preserves Google account verification URL instead of generic CLI sign-in message', () => {
    const err = classifyAgyError(
      'Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n'
      + 'Alternatively, try signing in with another personal Google account.\n'
      + 'Please verify your account in your browser to continue:\n'
      + 'https://accounts.google.com/v3/signin/continue?plt=ABC123&flowName=GlifWebSignIn',
    );
    assert.equal(err.code, 'login_required');
    assert.ok(err.message.includes('Google requires verifying this account'));
    assert.ok(err.message.includes('https://accounts.google.com/v3/signin/continue?plt=ABC123&flowName=GlifWebSignIn'));
  });
});

describe('AntigravityProvider', () => {
  it('streams text deltas and completed response in plain chat mode', async () => {
    const fake = makeFakeAgy('agy-chat-ok', `
      const args = process.argv.slice(2);
      if (args.includes('--json-schema')) {
        process.stderr.write('unexpected --json-schema in plain chat mode');
        process.exit(1);
      }
      console.log(JSON.stringify({ event: 'init', init: { model: 'gemini-4-neon' } }));
      console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Hello ' } }));
      console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: 'world!' } }));
      console.log(JSON.stringify({
        event: 'result',
        result: { status: 'SUCCESS', response: 'Hello world!', usage: { input_tokens: 100, output_tokens: 5, cache_read_tokens: 20 } },
      }));
    `);
    const provider = new AntigravityProvider('gemini-4-neon', fake);
    const events: any[] = [];
    for await (const ev of provider.stream({
      input: [{ role: 'user', content: 'Say hi' }],
      tools: [],
      effort: 'low',
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }
    const deltas = events.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta);
    assert.deepEqual(deltas, ['Hello ', 'world!']);
    const completed = events.find((e) => e.type === 'response.completed');
    assert.ok(completed);
    assert.equal(completed.response.output[0].content[0].text, 'Hello world!');
    assert.deepEqual(completed.response.usage, { input_tokens: 100, output_tokens: 5, cached_input_tokens: 20 });
  });

  it('uses --json-schema and returns validated function_call entries in tool mode', async () => {
    const fake = makeFakeAgy('agy-tools-ok', `
      const args = process.argv.slice(2);
      if (!args.includes('--json-schema')) {
        process.stderr.write('missing --json-schema');
        process.exit(1);
      }
      console.log(JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: '',
          structured_output: {
            text: 'Checking weather now.',
            calls: [{ name: 'get_weather', arguments: '{"city":"Paris"}' }],
          },
          usage: { input_tokens: 200, output_tokens: 30, cache_read_tokens: 0 },
        },
      }));
    `);
    const provider = new AntigravityProvider('gemini-4-argon', fake);
    const events: any[] = [];
    for await (const ev of provider.stream({
      input: [{ role: 'user', content: 'Weather in Paris?' }],
      tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' } }],
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }
    const completed = events.find((e) => e.type === 'response.completed');
    assert.ok(completed);
    assert.equal(completed.response.output[0].type, 'message');
    assert.equal(completed.response.output[0].content[0].text, 'Checking weather now.');
    assert.equal(completed.response.output[1].type, 'function_call');
    assert.equal(completed.response.output[1].name, 'get_weather');
    assert.equal(completed.response.output[1].arguments, '{"city":"Paris"}');
  });

  it('does not pass --effort when an explicit --model is selected (e.g. claude-opus-4-6-thinking)', async () => {
    const fake = makeFakeAgy('agy-no-effort-with-model', `
      const args = process.argv.slice(2);
      if (args.includes('--effort')) {
        process.stderr.write('--effort is not supported for model "claude-opus-4-6-thinking"');
        process.exit(1);
      }
      console.log(JSON.stringify({
        event: 'result',
        result: { status: 'SUCCESS', response: 'OK' },
      }));
    `);
    const provider = new AntigravityProvider('claude-opus-4-6-thinking', fake);
    const events: any[] = [];
    for await (const ev of provider.stream({
      input: [{ role: 'user', content: 'yo' }],
      tools: [],
      effort: 'medium',
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }
    const completed = events.find((e) => e.type === 'response.completed');
    assert.ok(completed);
    assert.equal(completed.response.output[0].content[0].text, 'OK');
  });

  it('maps quota errors to ProviderError(usage_limit)', async () => {
    const fake = makeFakeAgy('agy-quota-err', `
      console.log(JSON.stringify({
        event: 'result',
        result: { status: 'ERROR', error: '429 RESOURCE_EXHAUSTED: quota exceeded' },
      }));
      process.exit(1);
    `);
    const provider = new AntigravityProvider('gemini-4-neon', fake);
    await assert.rejects(async () => {
      for await (const _ev of provider.stream({
        input: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: new AbortController().signal,
      })) { /* drain */ }
    }, (err: any) => err instanceof ProviderError && err.code === 'usage_limit');
  });
});

describe('parseAgyQuotaModels', () => {
  it('extracts Gemini and Claude quota pools and picks the active model remaining percentage', () => {
    const models = {
      'gemini-3.8-flash-tiered': { quotaInfo: { remainingFraction: 0.9773, resetTime: '2026-11-26T04:16:40Z' } },
      'claude-sonnet-4-6': { quotaInfo: { remainingFraction: 0.3364, resetTime: '2026-11-26T05:41:08Z' } },
      tab_flash_lite_preview: { quotaInfo: { remainingFraction: 1 } },
    };
    const geminiSnap = parseAgyQuotaModels(models, 'gemini-3.8-flash-high');
    assert.ok(geminiSnap);
    assert.equal(geminiSnap.remainingPercent, 98);
    assert.equal(geminiSnap.windows.length, 2);

    const claudeSnap = parseAgyQuotaModels(models, 'claude-sonnet-4-6');
    assert.ok(claudeSnap);
    assert.equal(claudeSnap.remainingPercent, 34);
  });
});
