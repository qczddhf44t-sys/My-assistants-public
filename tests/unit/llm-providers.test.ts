import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SESSION_SECRET ??= 'test-session-secret-llm';
process.env.HOST ??= '127.0.0.1';
process.env.DEV_LOGIN ??= '1';

const { isGeminiFreeTierModel, pickDefaultClaudeModel, pickDefaultGeminiModel } = await import('../../server/src/providers/llm-models.js');
const { collapseTurns, completedResponse, functionTools, toAnthropicMessages, toGeminiContentsWithNames } = await import('../../server/src/providers/llm-history.js');
const { AnthropicProvider } = await import('../../server/src/providers/anthropic.js');
const { GeminiProvider } = await import('../../server/src/providers/gemini.js');
const { codexReasoningEffort } = await import('../../server/src/providers/codex-models.js');
const { encryptConnector, decryptConnector } = await import('../../server/src/connector-crypto.js');

test('default model pickers prefer current Sonnet and Gemini Flash from a live list', () => {
  assert.equal(pickDefaultClaudeModel([
    { id: 'claude-haiku-4-5', displayName: 'Haiku' },
    { id: 'claude-sonnet-4-5', displayName: 'Sonnet' },
    { id: 'claude-opus-4-1', displayName: 'Opus' },
  ]), 'claude-sonnet-4-5');
  assert.equal(pickDefaultGeminiModel([
    { id: 'models/gemini-2.0-flash', displayName: 'Flash 2.0' },
    { id: 'models/gemini-2.5-pro', displayName: 'Pro 2.5' },
    { id: 'models/gemini-2.5-flash', displayName: 'Flash 2.5' },
    { id: 'models/gemini-embedding-001', displayName: 'Embedding' },
  ]), 'gemini-2.5-flash');
});

test('Gemini picker only auto-selects free-tier Flash / Flash-Lite models', () => {
  assert.equal(isGeminiFreeTierModel('models/gemini-2.5-flash'), true);
  assert.equal(isGeminiFreeTierModel('gemini-2.0-flash-lite'), true);
  assert.equal(isGeminiFreeTierModel('gemini-2.5-pro'), false);
  assert.equal(isGeminiFreeTierModel('imagen-3'), false);
  assert.equal(isGeminiFreeTierModel('gemini-omni-1.2-flash'), false);
  assert.equal(isGeminiFreeTierModel('gemini-3.5-flash-lite'), true);
  assert.equal(pickDefaultGeminiModel([
    { id: 'models/gemini-2.5-pro', displayName: 'Pro 2.5' },
    { id: 'models/gemini-2.0-flash-lite', displayName: 'Flash Lite' },
    { id: 'models/gemini-2.5-flash', displayName: 'Flash 2.5' },
  ]), 'gemini-2.5-flash');
  assert.equal(pickDefaultGeminiModel([
    { id: 'models/gemini-2.5-pro', displayName: 'Pro 2.5' },
  ]), null);
});



test('connector encryption round-trips a key and is not plaintext', () => {
  const blob = encryptConnector({ apiKey: 'sk-ant-secret-value-123456' });
  assert.doesNotMatch(blob, /sk-ant-secret-value/);
  assert.equal(decryptConnector<{ apiKey: string }>(blob).apiKey, 'sk-ant-secret-value-123456');
});

test('history conversion maps function calls for Anthropic and Gemini', () => {
  const items = [
    { role: 'user', content: 'Weather in Paris?' },
    { type: 'function_call', call_id: 'c1', name: 'agenda', arguments: '{"days":2}' },
    { type: 'function_call_output', call_id: 'c1', output: 'Lunch at noon' },
  ];
  const turns = collapseTurns(items);
  assert.equal(turns[0].role, 'user');
  assert.equal(turns[1].toolCalls?.[0].name, 'agenda');
  assert.equal(turns[2].toolResults?.[0].output, 'Lunch at noon');
  const anthropic = toAnthropicMessages(items);
  assert.equal(anthropic[1].content[0].type, 'tool_use');
  assert.equal(anthropic[2].content[0].type, 'tool_result');
  const gemini = toGeminiContentsWithNames(items);
  assert.equal(gemini[1].parts[0].functionCall.name, 'agenda');
  assert.equal(gemini[2].parts[0].functionResponse.name, 'agenda');
  assert.deepEqual(functionTools([{ type: 'function', name: 'agenda', description: 'd', parameters: { type: 'object' } }]).map((t) => t.name), ['agenda']);
  const done = completedResponse('Hi', [{ call_id: 'c1', name: 'agenda', arguments: '{}' }]);
  assert.equal(done.response.output[1].type, 'function_call');
});

function sse(...events: unknown[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

async function collect(provider: { stream: (req: any) => AsyncIterable<any> }, tools = [{ type: 'function', name: 'agenda', description: 'Agenda', parameters: { type: 'object', properties: { days: { type: 'integer' } } } }]) {
  const events = [];
  for await (const ev of provider.stream({
    input: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'Plan my day.' }],
    tools,
    signal: new AbortController().signal,
  })) events.push(ev);
  return events;
}

test('native thinking settings respect the selected model capabilities', async (t) => {
  const defaultModel = {
    model: 'gpt-default',
    isDefault: true,
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map((reasoningEffort) => ({ reasoningEffort })),
  };
  const models = [defaultModel, { model: 'gpt-limited', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }];
  assert.equal(codexReasoningEffort(models, undefined, 'xhigh'), 'xhigh');
  assert.equal(codexReasoningEffort(models, 'gpt-limited', 'xhigh'), 'high');
  assert.equal(codexReasoningEffort(models, 'gpt-limited', 'low'), 'high');
  assert.equal(codexReasoningEffort(models, 'gpt-unknown', 'high'), undefined);

  const fetchMock = t.mock.method(globalThis, 'fetch', async (_url, _init) => sse());
  const cases = [
    { provider: new GeminiProvider('test', 'gemini-2.5-flash'), field: 'generationConfig', expected: { temperature: 0.7, thinkingConfig: { thinkingBudget: 16384 } } },
    { provider: new GeminiProvider('test', 'gemini-3-pro-preview'), field: 'generationConfig', expected: { temperature: 0.7, thinkingConfig: { thinkingLevel: 'HIGH' } } },
    { provider: new GeminiProvider('test', 'gemini-2.0-flash'), field: 'generationConfig', expected: { temperature: 0.7 } },
    { provider: new AnthropicProvider('test', 'claude-sonnet-4-6'), field: 'output_config', expected: { effort: 'max' } },
    { provider: new AnthropicProvider('test', 'claude-sonnet-4-5'), field: 'output_config', expected: undefined },
  ];
  for (const [index, { provider, field, expected }] of cases.entries()) {
    await collect({
      stream: (req) => provider.stream({ ...req, effort: 'xhigh' }),
    });
    const request = fetchMock.mock.calls[index].arguments[1] as RequestInit;
    assert.deepEqual(JSON.parse(String(request.body))[field], expected);
  }
});

test('Anthropic adapter streams text and maps a tool call', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => sse(
    { type: 'message_start', message: { usage: { input_tokens: 11 } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let me check.' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'agenda' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"days":7}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', usage: { output_tokens: 8 } },
  )) as typeof fetch;
  try {
    const events = await collect(new AnthropicProvider('sk-ant-test-key-1234567890', 'claude-sonnet-4-5'));
    assert.equal(events[0].type, 'response.output_text.delta');
    assert.equal(events[0].delta, 'Let me check.');
    const done = events.at(-1);
    assert.equal(done.type, 'response.completed');
    assert.equal(done.response.output[0].content[0].text, 'Let me check.');
    assert.equal(done.response.output[1].name, 'agenda');
    assert.equal(JSON.parse(done.response.output[1].arguments).days, 7);
    assert.equal(done.response.usage.input_tokens, 11);
  } finally {
    globalThis.fetch = original;
  }
});

test('Gemini adapter streams text and maps a function call', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => sse(
    { candidates: [{ content: { parts: [{ text: 'Sure.' }] } }], usageMetadata: { promptTokenCount: 4 } },
    { candidates: [{ content: { parts: [{ functionCall: { name: 'agenda', args: { days: 3 } } }] } }], usageMetadata: { candidatesTokenCount: 6 } },
  )) as typeof fetch;
  try {
    const events = await collect(new GeminiProvider('AIzaSyTestKey1234567890123', 'gemini-2.5-flash'));
    assert.equal(events[0].delta, 'Sure.');
    const done = events.at(-1);
    assert.equal(done.response.output[1].name, 'agenda');
    assert.equal(JSON.parse(done.response.output[1].arguments).days, 3);
    assert.equal(done.response.usage.output_tokens, 6);
  } finally {
    globalThis.fetch = original;
  }
});

const { CustomOpenAIProvider, isPrivateAddress, preferredChatModelIds, testChatModelIds, validateCustomBaseUrl, testCustomKey, CUSTOM_LLM_PRESETS, isOpenRouterFreeModel, isOpenRouterBaseUrl, openRouterHasPaidCredits, applyOpenRouterEntitlement, preferredOpenRouterFreeModel, sanitizeCohereSchema } = await import('../../server/src/providers/custom-openai.js');
const { toOpenAIChatMessages } = await import('../../server/src/providers/llm-history.js');

test('custom endpoint URL validation blocks SSRF targets', async () => {
  for (const ip of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '172.20.1.1', '192.168.1.10', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
  assert.equal(await validateCustomBaseUrl('https://1.1.1.1/v1/'), 'https://1.1.1.1/v1');
  await assert.rejects(validateCustomBaseUrl('http://api.groq.com/openai/v1'), /https/);
  await assert.rejects(validateCustomBaseUrl('https://169.254.169.254/latest'), /blocked/);
  await assert.rejects(validateCustomBaseUrl('https://10.1.2.3/v1'), /blocked/);
  await assert.rejects(validateCustomBaseUrl('https://[fd00::1]/v1'), /blocked/);
  await assert.rejects(validateCustomBaseUrl('https://tts:8880/v1'), /blocked/);
  await assert.rejects(validateCustomBaseUrl('https://user:pw@1.1.1.1/v1'), /username or password/);
  await assert.rejects(validateCustomBaseUrl('ftp://1.1.1.1/v1'), /https/);
  // Loopback over http is allowed for local development only, never in production.
  assert.equal(await validateCustomBaseUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1');
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try { await assert.rejects(validateCustomBaseUrl('http://localhost:11434/v1'), /blocked/); }
  finally { process.env.NODE_ENV = prev; }
});

test('custom endpoint test lists models, or falls back to a 1-token chat', async () => {
  const original = globalThis.fetch;
  const seen: string[] = [];
  let listStatus = 200;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    seen.push(`${init?.method ?? 'GET'} ${href}`);
    assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer gsk_test_key_123456');
    assert.equal(init?.redirect, 'manual');
    if (href.endsWith('/models')) return new Response(listStatus === 200 ? JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile' }, { id: 'gemma2-9b-it' }] }) : '{}', { status: listStatus });
    if (href.endsWith('/chat/completions')) return new Response(JSON.stringify({ choices: [{ message: { content: 'O' } }] }), { status: 200 });
    return new Response('no', { status: 404 });
  }) as typeof fetch;
  try {
    const listed = await testCustomKey('https://1.1.1.1/openai/v1', 'gsk_test_key_123456', 'llama-3.3-70b-versatile');
    assert.equal(listed.model, 'llama-3.3-70b-versatile');
    assert.equal(listed.models.length, 2);
    listStatus = 404;
    const chat = await testCustomKey('https://1.1.1.1/openai/v1', 'gsk_test_key_123456', 'my-model');
    assert.equal(chat.model, 'my-model');
    assert.ok(seen.some((s) => s.startsWith('POST') && s.endsWith('/chat/completions')));
    listStatus = 401;
    await assert.rejects(testCustomKey('https://1.1.1.1/openai/v1', 'gsk_test_key_123456', 'my-model'), /API key was rejected/);
    // A listed model is still verified with a 1-token chat so a public /models list cannot hide a bad key.
    listStatus = 200;
    let chatStatus = 403;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'bigcode/starcoder2-15b' }, { id: 'openai/gpt-oss-20b' }] }), { status: 200 });
      if (href.endsWith('/chat/completions')) return new Response(JSON.stringify({ status: 403, title: 'Forbidden', detail: 'Authorization failed' }), { status: chatStatus });
      return new Response('no', { status: 404 });
    }) as typeof fetch;
    await assert.rejects(testCustomKey('https://integrate.api.nvidia.com/v1', 'nvapi-fake-key-1234567890'), /API key was rejected/);
    chatStatus = 410;
    await assert.rejects(
      testCustomKey('https://integrate.api.nvidia.com/v1', 'nvapi-fake-key-1234567890', 'meta/llama-3.3-70b-instruct'),
      /isn.?t available/,
    );
    const picked = await (async () => {
      chatStatus = 200;
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        if (href.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'bigcode/starcoder2-15b' }, { id: 'openai/gpt-oss-20b' }, { id: 'google/gemma-3-4b-it' }] }), { status: 200 });
        if (href.endsWith('/chat/completions')) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          // The connect test must use a small/fast model, not a reasoning model like gpt-oss-20b that can queue for minutes.
          assert.equal(body.model, 'google/gemma-3-4b-it');
          assert.equal(body.max_tokens, 1);
          return new Response(JSON.stringify({ choices: [{ message: { content: 'O' } }] }), { status: 200 });
        }
        return new Response('no', { status: 404 });
      }) as typeof fetch;
      return testCustomKey('https://integrate.api.nvidia.com/v1', 'nvapi-valid-looking-key-123');
    })();
    assert.equal(picked.model, 'google/gemma-3-4b-it');
  } finally {
    globalThis.fetch = original;
  }
});

test('connect test times out instead of hanging and returns a warning when the key was not rejected', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-oss-20b' }, { id: 'google/gemma-3-4b-it' }] }), { status: 200 });
    if (href.endsWith('/chat/completions')) {
      return await new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        if (init?.signal?.aborted) return abort();
        init?.signal?.addEventListener('abort', abort, { once: true });
      });
    }
    return new Response('no', { status: 404 });
  }) as typeof fetch;
  try {
    const started = Date.now();
    const result = await testCustomKey('https://integrate.api.nvidia.com/v1', 'nvapi-valid-looking-key-123', undefined, undefined, { budgetMs: 250, attemptMs: 80 });
    assert.ok(Date.now() - started < 2000, 'the connect test must not hang');
    assert.match(String(result.warning), /timed out/i);
    // Default saved model can still be the preferred chat model; we just don't wait on it during connect.
    assert.equal(result.model, 'openai/gpt-oss-20b');
    assert.ok(result.models.some((m) => m.id === 'google/gemma-3-4b-it'));
  } finally {
    globalThis.fetch = original;
  }
});

test('NVIDIA preset uses the current NIM base URL and prefers live chat models', async () => {
  const nvidia = CUSTOM_LLM_PRESETS.find((p) => p.id === 'nvidia');
  assert.ok(nvidia);
  assert.equal(nvidia.baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.equal(await validateCustomBaseUrl('https://integrate.api.nvidia.com/v1/'), 'https://integrate.api.nvidia.com/v1');
  assert.deepEqual(
    preferredChatModelIds([
      { id: 'bigcode/starcoder2-15b', displayName: 'starcoder' },
      { id: 'nvidia/nv-embedqa-mistral-7b-v2', displayName: 'embed' },
      { id: 'google/gemma-3-12b-it', displayName: 'gemma' },
      { id: 'openai/gpt-oss-20b', displayName: 'gpt-oss' },
    ]),
    ['openai/gpt-oss-20b', 'google/gemma-3-12b-it', 'bigcode/starcoder2-15b', 'nvidia/nv-embedqa-mistral-7b-v2'],
  );
  assert.deepEqual(
    testChatModelIds([
      { id: 'bigcode/starcoder2-15b', displayName: 'starcoder' },
      { id: 'nvidia/nv-embedqa-mistral-7b-v2', displayName: 'embed' },
      { id: 'google/gemma-3-12b-it', displayName: 'gemma' },
      { id: 'openai/gpt-oss-20b', displayName: 'gpt-oss' },
    ]),
    ['google/gemma-3-12b-it', 'bigcode/starcoder2-15b', 'nvidia/nv-embedqa-mistral-7b-v2', 'openai/gpt-oss-20b'],
  );
});

test('Z.ai preset uses the general API endpoint and defaults to the free Flash model', async () => {
  const zai = CUSTOM_LLM_PRESETS.find((p) => p.id === 'zai');
  assert.ok(zai);
  assert.equal(zai.baseUrl, 'https://api.z.ai/api/paas/v4');
  assert.equal(zai.model, 'glm-4.7-flash');
  const cohere = CUSTOM_LLM_PRESETS.find((p) => p.id === 'cohere');
  assert.ok(cohere);
  assert.equal(cohere.baseUrl, 'https://api.cohere.ai/compatibility/v1');
  assert.equal(cohere.model, 'command-a-plus-05-2026');
  assert.equal(await validateCustomBaseUrl('https://api.z.ai/api/paas/v4/'), 'https://api.z.ai/api/paas/v4');
  assert.equal(await validateCustomBaseUrl('https://api.cohere.ai/compatibility/v1/'), 'https://api.cohere.ai/compatibility/v1');
});

test('Cohere tool schemas drop unsupported JSON Schema fields', () => {
  const cleaned = sanitizeCohereSchema({
    type: 'object',
    additionalProperties: false,
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    properties: {
      name: { type: 'string', default: 'x' },
    },
    required: ['name'],
  });
  assert.deepEqual(cleaned, { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] });
});

test('OpenRouter preset defaults to a current :free chat model', async () => {
  const openrouter = CUSTOM_LLM_PRESETS.find((p) => p.id === 'openrouter');
  assert.ok(openrouter);
  assert.equal(openrouter.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(openrouter.model, 'google/gemma-4-31b-it:free');
  assert.ok(isOpenRouterBaseUrl(openrouter.baseUrl));
  assert.ok(!isOpenRouterBaseUrl('https://api.groq.com/openai/v1'));
});

test('OpenRouter free vs paid model detection uses :free, the free router, and pricing', () => {
  assert.equal(isOpenRouterFreeModel('google/gemma-4-31b-it:free'), true);
  assert.equal(isOpenRouterFreeModel('openrouter/free'), true);
  assert.equal(isOpenRouterFreeModel('google/gemini-4-carbon', { prompt: 0, completion: 0 }), true);
  assert.equal(isOpenRouterFreeModel('google/gemini-4-carbon', { prompt: 1.5, completion: 7.5 }), false);
  assert.equal(isOpenRouterFreeModel('openrouter/auto', { prompt: -1, completion: -1 }), false);
  assert.equal(isOpenRouterFreeModel('google/gemini-4-hydrogen'), false);
});

test('OpenRouter credit entitlement treats free-tier, zero limit, and empty balance as no paid access', () => {
  assert.equal(openRouterHasPaidCredits({ is_free_tier: true }), false);
  assert.equal(openRouterHasPaidCredits({ is_free_tier: false, limit: 0 }), false);
  assert.equal(openRouterHasPaidCredits({ is_free_tier: false, limit: 10, limit_remaining: 0 }), false);
  assert.equal(openRouterHasPaidCredits({ is_free_tier: false, limit: null }, { total_credits: 5, total_usage: 5 }), false);
  assert.equal(openRouterHasPaidCredits({ is_free_tier: false, limit: null }, { total_credits: 10, total_usage: 2 }), true);
  assert.equal(openRouterHasPaidCredits({ is_free_tier: false, limit: null, limit_remaining: null }), true);
});

test('OpenRouter entitlement dims paid models when the key has no credits and picks a free default', () => {
  const listed = [
    { id: 'google/gemini-4-carbon', displayName: 'Gemini 4 Carbon', pricing: { prompt: 1.5, completion: 7.5 } },
    { id: 'openrouter/auto', displayName: 'Auto', pricing: { prompt: -1, completion: -1 } },
    { id: 'whisper-large-v3:free', displayName: 'Whisper', pricing: { prompt: 0, completion: 0 } },
    { id: 'google/gemma-4-31b-it:free', displayName: 'Gemma 4 31B (free)', pricing: { prompt: 0, completion: 0 } },
    { id: 'openrouter/free', displayName: 'Free router', pricing: { prompt: 0, completion: 0 } },
  ];
  const dimmed = applyOpenRouterEntitlement(listed, false);
  assert.equal(dimmed.find((m) => m.id === 'google/gemini-4-carbon')?.available, false);
  assert.equal(dimmed.find((m) => m.id === 'google/gemini-4-carbon')?.hint, 'Not on your plan');
  assert.equal(dimmed.find((m) => m.id === 'openrouter/auto')?.available, false);
  assert.equal(dimmed.find((m) => m.id === 'google/gemma-4-31b-it:free')?.available, true);
  assert.equal(dimmed.find((m) => m.id === 'openrouter/free')?.available, true);
  assert.equal(preferredOpenRouterFreeModel(dimmed), 'google/gemma-4-31b-it:free');
  const funded = applyOpenRouterEntitlement(dimmed, true);
  assert.equal(funded.find((m) => m.id === 'google/gemini-4-carbon')?.available, true);
  assert.equal(funded.find((m) => m.id === 'google/gemini-4-carbon')?.hint, undefined);
});

test('OpenRouter connect test on a free-tier key defaults to a :free model and marks paid ones unavailable', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method || 'GET'} ${url}`);
    if (url.endsWith('/models')) {
      return new Response(JSON.stringify({
        data: [
          { id: 'google/gemini-4-carbon', name: 'Gemini 4 Carbon', pricing: { prompt: '1.5', completion: '7.5' } },
          { id: 'google/gemma-4-31b-it:free', name: 'Gemma 4 31B (free)', pricing: { prompt: '0', completion: '0' } },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/key')) {
      return new Response(JSON.stringify({ data: { is_free_tier: true, limit: 0, limit_remaining: 0, usage: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/credits')) {
      return new Response(JSON.stringify({ error: { message: 'Only management keys can perform this operation' } }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/chat/completions')) {
      const body = JSON.parse(String(init?.body || '{}'));
      assert.equal(body.model, 'google/gemma-4-31b-it:free');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('unexpected', { status: 500 });
  }) as typeof fetch;
  try {
    const result = await testCustomKey('https://openrouter.ai/api/v1', 'sk-or-test-key-1234567890', undefined, undefined, { budgetMs: 4000, attemptMs: 1000 });
    assert.equal(result.model, 'google/gemma-4-31b-it:free');
    assert.equal(result.models.find((m) => m.id === 'google/gemini-4-carbon')?.available, false);
    assert.equal(result.models.find((m) => m.id === 'google/gemma-4-31b-it:free')?.available, true);
    assert.ok(calls.some((c) => c.includes('/key')));
  } finally {
    globalThis.fetch = original;
  }
});



test('custom OpenAI-compatible adapter maps 402 payment/credits errors to a usage limit, not a generic outage', async () => {
  const original = globalThis.fetch;
  const { ProviderError } = await import('../../server/src/providers/types.js');
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: 'Payment required, insufficient credits' } }), { status: 402 })) as typeof fetch;
  try {
    const provider = new CustomOpenAIProvider('https://openrouter.ai/api/v1', 'or-test-key-123456', 'google/gemini-4-hydrogen', 'OpenRouter 1');
    const stream = provider.stream({ input: [{ role: 'user', content: 'Hi' }], tools: [], effort: 'low', signal: new AbortController().signal });
    await assert.rejects(async () => { for await (const _ of stream) { /* drain */ } }, (e: unknown) => e instanceof ProviderError && e.code === 'usage_limit' && /credits|free model/i.test(e.message) && !/temporarily unavailable/i.test(e.message));
  } finally {
    globalThis.fetch = original;
  }
});

test('custom OpenAI-compatible adapter streams text, tool calls, and maps 429 to a fallback-able limit', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => sse(
    { choices: [{ delta: { content: 'Checking.' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'agenda', arguments: '{"da' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ys":2}' } }] } }], usage: { prompt_tokens: 5, completion_tokens: 3 } },
  )) as typeof fetch;
  try {
    const events = await collect(new CustomOpenAIProvider('https://1.1.1.1/v1', 'gsk_test_key_123456', 'llama-3.3-70b-versatile', 'Groq'));
    assert.equal(events[0].delta, 'Checking.');
    const done = events.at(-1);
    assert.equal(done.response.output[1].name, 'agenda');
    assert.equal(JSON.parse(done.response.output[1].arguments).days, 2);
    assert.equal(done.response.usage.output_tokens, 3);
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: 'Rate limit reached' } }), { status: 429 })) as typeof fetch;
    await assert.rejects(collect(new CustomOpenAIProvider('https://1.1.1.1/v1', 'gsk_test_key_123456', 'm', 'Groq')), (e: any) => e.code === 'usage_limit');
  } finally {
    globalThis.fetch = original;
  }
});

test('history conversion to OpenAI chat messages keeps tool calls paired', () => {
  const messages = toOpenAIChatMessages([
    { role: 'user', content: 'What is on my agenda?' },
    { type: 'function_call', call_id: 'c1', name: 'agenda', arguments: '{"days":1}' },
    { type: 'function_call_output', call_id: 'c1', output: 'Dentist at 10' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Dentist at 10.' }] },
  ]);
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(messages[1].tool_calls[0].id, 'c1');
  assert.equal(messages[2].tool_call_id, 'c1');
});
