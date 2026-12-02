import { randomUUID } from 'node:crypto';
import { ProviderError, type ModelProvider, type ModelRequest } from './types.js';
import { errorFromHttp, LlmHttpError, readJson, readSse } from './llm-http.js';
import { completedResponse, extractSystem, functionTools, toAnthropicMessages } from './llm-history.js';
import { pickDefaultClaudeModel, type LlmModelOption } from './llm-models.js';
import { isThinkingEffort } from '../thinking-effort.js';

const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_API = 'https://api.anthropic.com/v1';

function claudeOutputConfig(model: string, effort: ModelRequest['effort']) {
  if (!isThinkingEffort(effort)) return undefined;
  if (/^claude-(?:(?:opus|sonnet)-4-6|mythos-preview)(?:-\d{8})?$/.test(model)) {
    return { effort: effort === 'xhigh' ? 'max' : effort };
  }
  if (/^claude-(?:opus-4-[78]|(?:opus|sonnet)-5(?:-5)?|haiku-5-5|(?:fable|mythos)-5(?:-[12])?)(?:-\d{8})?$/.test(model)) {
    return { effort };
  }
  return undefined;
}

function headers(apiKey: string): Record<string, string> {
  return { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION, 'content-type': 'application/json' };
}

function wrap(error: unknown): never {
  if (error instanceof ProviderError) throw error;
  const status = error instanceof LlmHttpError ? error.status : (error as { status?: number })?.status;
  const text = String((error as Error)?.message ?? error);
  if (status === 401 || status === 403 || /invalid.?api.?key|authentication|unauthorized/i.test(text)) {
    throw new ProviderError('login_required', 'Claude is not connected or the API key was rejected. Check Settings → AI models, then resume.');
  }
  if (status === 429 || /rate.?limit|usage.?limit|quota/i.test(text)) {
    throw new ProviderError('usage_limit', 'Claude usage limit reached. Wait for the allowance to reset, then resume. No paid fallback was used.');
  }
  if (/model.*(not found|not available|not exist)|unsupported.*model/i.test(text)) {
    throw new ProviderError('model_unavailable', 'This Claude model is unavailable for your key. Choose another model in Settings, then resume.');
  }
  throw new ProviderError('unavailable', 'Claude is temporarily unavailable. Check the connection in Settings, then resume.');
}

export async function listAnthropicModels(apiKey: string, signal?: AbortSignal): Promise<LlmModelOption[]> {
  const rows = [];
  const cursors = new Set<string>();
  const url = new URL(`${ANTHROPIC_API}/models?limit=100`);
  signal ??= AbortSignal.timeout(10_000);
  while (true) {
    const res = await fetch(url.href, { headers: headers(apiKey), signal });
    const body = await readJson(res);
    if (!res.ok) throw errorFromHttp(res, body, 'Could not list Claude models.');
    if (Array.isArray(body.data)) rows.push(...body.data);
    if (!body.has_more) break;
    const cursor = body.last_id;
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw new Error('Claude could not finish listing models.');
    cursors.add(cursor);
    url.searchParams.set('after_id', cursor);
  }
  return rows
    .map((row: any) => ({ id: String(row.id ?? ''), displayName: String(row.display_name ?? row.id ?? '') }))
    .filter((row: LlmModelOption) => row.id);
}

export async function testAnthropicKey(apiKey: string, signal?: AbortSignal): Promise<{ models: LlmModelOption[]; model: string }> {
  const models = await listAnthropicModels(apiKey, signal);
  const model = pickDefaultClaudeModel(models);
  if (!model) throw new Error('This Claude key did not return any models.');
  return { models, model };
}

export class AnthropicProvider implements ModelProvider {
  readonly name = 'claude';
  constructor(private readonly apiKey: string, private readonly model: string) {}

  async *stream(req: ModelRequest): AsyncIterable<any> {
    const { system, items } = extractSystem(req.input);
    const tools = functionTools(req.tools).map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters?.type ? tool.parameters : { type: 'object', properties: {}, ...tool.parameters },
    }));
    let res: Response;
    try {
      res = await fetch(`${ANTHROPIC_API}/messages`, {
        method: 'POST',
        headers: headers(this.apiKey),
        body: JSON.stringify({
          model: this.model,
          max_tokens: 8192,
          output_config: claudeOutputConfig(this.model, req.effort),
          stream: true,
          system: system || undefined,
          messages: toAnthropicMessages(items),
          tools: tools.length ? tools : undefined,
        }),
        signal: req.signal,
      });
    } catch (error) {
      if (req.signal.aborted) throw error;
      wrap(error);
    }
    if (!res.ok) wrap(errorFromHttp(res, await readJson(res), 'Claude request failed.'));

    let text = '';
    let streamed = '';
    const calls: { call_id: string; name: string; arguments: string }[] = [];
    const open = new Map<number, { call_id: string; name: string; json: string }>();
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    try {
      for await (const ev of readSse(res)) {
        const type = ev?.type;
        if (type === 'message_start') {
          inputTokens = ev.message?.usage?.input_tokens ?? inputTokens;
        } else if (type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          open.set(ev.index, { call_id: ev.content_block.id || randomUUID(), name: ev.content_block.name, json: '' });
        } else if (type === 'content_block_delta') {
          if (ev.delta?.type === 'text_delta' && ev.delta.text) {
            text += ev.delta.text;
            streamed += ev.delta.text;
            yield { type: 'response.output_text.delta', delta: ev.delta.text };
          } else if (ev.delta?.type === 'input_json_delta') {
            const block = open.get(ev.index);
            if (block) block.json += ev.delta.partial_json ?? '';
          }
        } else if (type === 'content_block_stop') {
          const block = open.get(ev.index);
          if (block) {
            let args = block.json || '{}';
            try { JSON.parse(args); } catch { args = '{}'; }
            calls.push({ call_id: block.call_id, name: block.name, arguments: args });
            open.delete(ev.index);
          }
        } else if (type === 'message_delta') {
          outputTokens = ev.usage?.output_tokens ?? outputTokens;
          inputTokens = ev.usage?.input_tokens ?? inputTokens;
        } else if (type === 'error') {
          wrap(new LlmHttpError(500, ev.error?.message ?? 'Claude stream error'));
        }
      }
    } catch (error) {
      if (req.signal.aborted) throw error;
      wrap(error);
    }

    // Keep streamed text as-is; yield a completed envelope the agent loop already understands.
    void streamed;
    yield completedResponse(text, calls, { input_tokens: inputTokens, output_tokens: outputTokens });
  }
}
