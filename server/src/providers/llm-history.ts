/** Convert the app's Responses-style history into Anthropic and Gemini payloads. */

export interface FnTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export function functionTools(tools: any[]): FnTool[] {
  return (tools ?? [])
    .filter((tool) => tool && (tool.type === 'function' || typeof tool.name === 'string') && tool.type !== 'web_search' && tool.type !== 'x_search')
    .map((tool) => ({
      name: String(tool.name),
      description: String(tool.description ?? ''),
      parameters: (tool.parameters ?? tool.input_schema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
    }));
}

export function extractSystem(input: any[]): { system: string; items: any[] } {
  const parts: string[] = [];
  const items: any[] = [];
  for (const item of input ?? []) {
    if (item?.role === 'system') parts.push(contentToText(item.content));
    else items.push(item);
  }
  return { system: parts.join('\n\n').trim(), items };
}

export function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      return String(part?.text ?? part?.input_text ?? part?.output_text ?? '');
    }).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object' && 'text' in (content as object)) return String((content as { text: unknown }).text ?? '');
  return '';
}

export function parseDataUrl(url: string): { mediaType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(url);
  if (!match) return null;
  return { mediaType: match[1], data: match[2] };
}

function imageUrlFromPart(part: any): string | null {
  if (!part || typeof part !== 'object') return null;
  if (typeof part.image_url === 'string') return part.image_url;
  if (typeof part.image_url?.url === 'string') return part.image_url.url;
  if (typeof part.url === 'string') return part.url;
  return null;
}

function userPartsFromContent(content: unknown): { text: string; images: { mediaType: string; data: string }[] } {
  if (typeof content === 'string') return { text: content, images: [] };
  const images: { mediaType: string; data: string }[] = [];
  const texts: string[] = [];
  if (Array.isArray(content)) {
    for (const part of content) {
      const url = imageUrlFromPart(part);
      if (url) {
        const parsed = parseDataUrl(url);
        if (parsed) images.push(parsed);
        else texts.push('[image]');
        continue;
      }
      const text = typeof part === 'string' ? part : String(part?.text ?? part?.input_text ?? '');
      if (text) texts.push(text);
    }
  } else if (content) texts.push(contentToText(content));
  return { text: texts.join('\n'), images };
}

function outputText(item: any): string {
  if (typeof item?.content === 'string') return item.content;
  if (Array.isArray(item?.content)) return contentToText(item.content);
  return '';
}

function toolOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    return output.map((part) => {
      if (typeof part === 'string') return part;
      if (part?.type === 'input_image' || imageUrlFromPart(part)) return '[screenshot attached]';
      return String(part?.text ?? part?.input_text ?? '');
    }).filter(Boolean).join('\n');
  }
  return contentToText(output);
}

interface NeutralMessage {
  role: 'user' | 'assistant';
  text?: string;
  images?: { mediaType: string; data: string }[];
  toolCalls?: { id: string; name: string; arguments: string }[];
  toolResults?: { id: string; output: string }[];
}

/** Collapse Responses-style items into alternating user/assistant turns with tool calls. */
export function collapseTurns(items: any[]): NeutralMessage[] {
  const turns: NeutralMessage[] = [];
  const push = (turn: NeutralMessage) => {
    if (!turn.text && !turn.images?.length && !turn.toolCalls?.length && !turn.toolResults?.length) return;
    turns.push(turn);
  };
  let current: NeutralMessage | null = null;
  const flush = () => { if (current) { push(current); current = null; } };

  for (const item of items) {
    if (item?.type === 'function_call') {
      if (!current || current.role !== 'assistant' || current.toolResults?.length) { flush(); current = { role: 'assistant', toolCalls: [] }; }
      current.toolCalls = current.toolCalls ?? [];
      current.toolCalls.push({ id: String(item.call_id ?? item.id ?? ''), name: String(item.name ?? ''), arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) });
      continue;
    }
    if (item?.type === 'function_call_output') {
      if (!current || current.role !== 'user' || current.toolCalls?.length) { flush(); current = { role: 'user', toolResults: [] }; }
      current.toolResults = current.toolResults ?? [];
      current.toolResults.push({ id: String(item.call_id ?? ''), output: toolOutputText(item.output) });
      continue;
    }
    if (item?.type === 'message' && item.role === 'assistant') {
      flush();
      current = { role: 'assistant', text: outputText(item) };
      flush();
      continue;
    }
    if (item?.role === 'assistant' && item.type !== 'function_call_output') {
      flush();
      current = { role: 'assistant', text: contentToText(item.content) };
      flush();
      continue;
    }
    if (item?.role === 'user' || item?.type === 'message') {
      flush();
      const parts = userPartsFromContent(item.content ?? item.text ?? '');
      current = { role: 'user', text: parts.text, images: parts.images };
      flush();
    }
  }
  flush();
  return turns;
}

export function toAnthropicMessages(items: any[]): { role: 'user' | 'assistant'; content: any[] }[] {
  const messages: { role: 'user' | 'assistant'; content: any[] }[] = [];
  for (const turn of collapseTurns(items)) {
    const content: any[] = [];
    if (turn.role === 'user') {
      for (const result of turn.toolResults ?? []) {
        content.push({ type: 'tool_result', tool_use_id: result.id, content: result.output.slice(0, 80_000) });
      }
      if (turn.text) content.push({ type: 'text', text: turn.text });
      for (const image of turn.images ?? []) {
        content.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } });
      }
    } else {
      if (turn.text) content.push({ type: 'text', text: turn.text });
      for (const call of turn.toolCalls ?? []) {
        let input: unknown = {};
        try { input = JSON.parse(call.arguments || '{}'); } catch { input = { _raw: call.arguments }; }
        content.push({ type: 'tool_use', id: call.id || `call_${messages.length}`, name: call.name, input });
      }
    }
    if (content.length) messages.push({ role: turn.role, content });
  }
  if (!messages.length) messages.push({ role: 'user', content: [{ type: 'text', text: 'Continue.' }] });
  if (messages[0]?.role !== 'user') messages.unshift({ role: 'user', content: [{ type: 'text', text: 'Continue from the conversation so far.' }] });
  return messages;
}

export function toGeminiContents(items: any[]): { role: 'user' | 'model'; parts: any[] }[] {
  const contents: { role: 'user' | 'model'; parts: any[] }[] = [];
  for (const turn of collapseTurns(items)) {
    const parts: any[] = [];
    if (turn.role === 'user') {
      for (const result of turn.toolResults ?? []) {
        parts.push({ functionResponse: { name: result.id, response: { result: result.output.slice(0, 80_000) } } });
      }
      // Gemini functionResponse.name should be the function name, not call id.
      // Fix: collapseTurns stores id only. We'll pass name via a richer tool result if we can.
      if (turn.text) parts.push({ text: turn.text });
      for (const image of turn.images ?? []) {
        parts.push({ inlineData: { mimeType: image.mediaType, data: image.data } });
      }
    } else {
      if (turn.text) parts.push({ text: turn.text });
      for (const call of turn.toolCalls ?? []) {
        let args: unknown = {};
        try { args = JSON.parse(call.arguments || '{}'); } catch { args = { _raw: call.arguments }; }
        parts.push({ functionCall: { name: call.name, args } });
      }
    }
    if (parts.length) contents.push({ role: turn.role === 'assistant' ? 'model' : 'user', parts });
  }
  if (!contents.length) contents.push({ role: 'user', parts: [{ text: 'Continue.' }] });
  if (contents[0]?.role !== 'user') contents.unshift({ role: 'user', parts: [{ text: 'Continue from the conversation so far.' }] });
  return contents;
}

/** Map tool results to Gemini functionResponse using the matching call's function name. */
export function toGeminiContentsWithNames(items: any[]): { role: 'user' | 'model'; parts: any[] }[] {
  const callNames = new Map<string, string>();
  for (const item of items) {
    if (item?.type === 'function_call') callNames.set(String(item.call_id ?? item.id ?? ''), String(item.name ?? ''));
  }
  const contents = toGeminiContents(items);
  for (const content of contents) {
    for (const part of content.parts) {
      if (part.functionResponse && callNames.has(part.functionResponse.name)) {
        const name = callNames.get(part.functionResponse.name)!;
        part.functionResponse.name = name || part.functionResponse.name;
      }
    }
  }
  return contents;
}

export function completedResponse(text: string, calls: { call_id: string; name: string; arguments: string }[], usage?: { input_tokens?: number; output_tokens?: number }) {
  const output: any[] = [];
  if (text) output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  for (const call of calls) {
    output.push({ type: 'function_call', call_id: call.call_id, name: call.name, arguments: call.arguments });
  }
  if (!output.length) output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] });
  return { type: 'response.completed' as const, response: { output, usage } };
}

/** Convert history into OpenAI Chat Completions messages (for OpenAI-compatible custom endpoints). */
export function toOpenAIChatMessages(items: any[]): any[] {
  const messages: any[] = [];
  for (const turn of collapseTurns(items)) {
    if (turn.role === 'user') {
      for (const result of turn.toolResults ?? []) {
        messages.push({ role: 'tool', tool_call_id: result.id, content: result.output.slice(0, 80_000) });
      }
      if (turn.images?.length) {
        messages.push({ role: 'user', content: [
          ...(turn.text ? [{ type: 'text', text: turn.text }] : []),
          ...turn.images.map((image) => ({ type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } })),
        ] });
      } else if (turn.text) {
        messages.push({ role: 'user', content: turn.text });
      }
    } else {
      const toolCalls = (turn.toolCalls ?? []).map((call, i) => ({ id: call.id || `call_${messages.length}_${i}`, type: 'function', function: { name: call.name, arguments: call.arguments || '{}' } }));
      if (!turn.text && !toolCalls.length) continue;
      messages.push({ role: 'assistant', content: turn.text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    }
  }
  if (!messages.length) messages.push({ role: 'user', content: 'Continue.' });
  if (messages[0]?.role !== 'user') messages.unshift({ role: 'user', content: 'Continue from the conversation so far.' });
  return messages;
}
