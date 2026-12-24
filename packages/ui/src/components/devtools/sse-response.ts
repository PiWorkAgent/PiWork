/**
 * Merge an SSE model response stream into the equivalent complete (non-streaming)
 * response object, so captured raw HTTP traffic can be analysed as a single JSON
 * payload instead of dozens/hundreds of incremental chunks.
 *
 * Supports the streaming formats PiWork's model providers use:
 *   - Anthropic Messages (`message_start`, `content_block_*`, `message_delta`)
 *   - OpenAI Chat Completions (`chat.completion.chunk` deltas)
 *   - OpenAI Responses (`response.*` events, completed response payload)
 *   - Google Generative AI (`candidates[].content.parts` chunks)
 *
 * Pure function over the captured body text; never throws.
 */

export type SseResponseFormat =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';

export interface SseMergedResponse {
  ok: boolean;
  format?: SseResponseFormat;
  formatLabel?: string;
  /** Complete response object when ok. */
  data?: unknown;
  /** Number of JSON SSE data chunks consumed. */
  chunkCount: number;
  error?: string;
}

const FORMAT_LABEL: Record<SseResponseFormat, string> = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Generative AI',
};

const ANTHROPIC_EVENT_TYPES = new Set([
  'message_start',
  'message_delta',
  'message_stop',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
]);

type AnyRecord = Record<string, any>;

interface ParsedEvent {
  event?: string;
  json?: AnyRecord;
}

function parseSseEvents(body: string): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length > 0) {
      const payload = dataLines.join('\n').trim();
      if (payload && payload !== '[DONE]') {
        try {
          const parsed = JSON.parse(payload);
          if (parsed && typeof parsed === 'object') {
            events.push({ event: eventName, json: parsed as AnyRecord });
          }
        } catch {
          /* ignore non-JSON data lines */
        }
      }
    }
    eventName = undefined;
    dataLines = [];
  };

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine;
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
    }
  }
  flush();
  return events;
}

// ── Anthropic Messages ──────────────────────────────────────────

function mergeAnthropic(events: ParsedEvent[]): AnyRecord | null {
  let message: AnyRecord | null = null;
  const blocks = new Map<number, AnyRecord>();
  const partialJson = new Map<number, string>();
  let sawAnthropicEvent = false;

  const ensureMessage = (): AnyRecord => {
    if (!message) {
      message = { type: 'message', role: 'assistant', content: [] };
    }
    return message;
  };

  for (const parsed of events) {
    const json = parsed.json;
    if (!json) continue;
    const type = String(json.type ?? parsed.event ?? '');
    if (!ANTHROPIC_EVENT_TYPES.has(type) && type !== 'ping' && type !== 'error') continue;
    if (type !== 'ping' && type !== 'error') sawAnthropicEvent = true;

    switch (type) {
      case 'message_start': {
        const start = json.message;
        if (start && typeof start === 'object') {
          message = {
            ...start,
            content: Array.isArray(start.content) ? [...start.content] : [],
          };
        } else {
          ensureMessage();
        }
        break;
      }
      case 'content_block_start': {
        ensureMessage();
        const index = typeof json.index === 'number' ? json.index : blocks.size;
        const block = json.content_block && typeof json.content_block === 'object'
          ? { ...json.content_block }
          : {};
        blocks.set(index, block);
        break;
      }
      case 'content_block_delta': {
        ensureMessage();
        const index = typeof json.index === 'number' ? json.index : 0;
        let block = blocks.get(index);
        if (!block) {
          block = { type: 'text', text: '' };
          blocks.set(index, block);
        }
        const delta = (json.delta ?? {}) as AnyRecord;
        const deltaType = typeof delta.type === 'string' ? delta.type : '';
        if (deltaType === 'text_delta' || typeof delta.text === 'string') {
          block.text = (typeof block.text === 'string' ? block.text : '') + String(delta.text ?? '');
        } else if (deltaType === 'thinking_delta' || typeof delta.thinking === 'string') {
          block.thinking =
            (typeof block.thinking === 'string' ? block.thinking : '') + String(delta.thinking ?? '');
        } else if (deltaType === 'signature_delta' || typeof delta.signature === 'string') {
          block.signature =
            (typeof block.signature === 'string' ? block.signature : '') +
            String(delta.signature ?? '');
        } else if (
          deltaType === 'input_json_delta' ||
          typeof delta.partial_json === 'string'
        ) {
          partialJson.set(index, (partialJson.get(index) ?? '') + String(delta.partial_json ?? ''));
        } else if (deltaType === 'citations_delta' && delta.citation !== undefined) {
          block.citations = [
            ...(Array.isArray(block.citations) ? block.citations : []),
            delta.citation,
          ];
        } else {
          for (const [key, value] of Object.entries(delta)) {
            if (key === 'type' || typeof value !== 'string') continue;
            block[key] = typeof block[key] === 'string' ? block[key] + value : value;
          }
        }
        break;
      }
      case 'content_block_stop': {
        const index = typeof json.index === 'number' ? json.index : 0;
        const raw = partialJson.get(index);
        if (raw !== undefined) {
          const block = blocks.get(index);
          if (block) {
            try {
              block.input = JSON.parse(raw);
            } catch {
              block.input = raw;
            }
          }
          partialJson.delete(index);
        }
        break;
      }
      case 'message_delta': {
        const target = ensureMessage();
        const delta = json.delta;
        if (delta && typeof delta === 'object') Object.assign(target, delta);
        if (json.usage && typeof json.usage === 'object') {
          target.usage = {
            ...(target.usage && typeof target.usage === 'object' ? target.usage : {}),
            ...json.usage,
          };
        }
        break;
      }
      case 'error': {
        const error = json.error as AnyRecord | undefined;
        const detail =
          error && typeof error === 'object'
            ? `${String(error.type ?? 'error')}: ${String(error.message ?? '')}`.trim()
            : String(json.message ?? 'stream error');
        return { __error: detail };
      }
      default:
        break;
    }
  }

  if (!sawAnthropicEvent) return null;
  const target = ensureMessage();
  // Stream ended without content_block_stop (truncated capture): keep best-effort input.
  for (const [index, raw] of partialJson.entries()) {
    const block = blocks.get(index);
    if (!block) continue;
    try {
      block.input = JSON.parse(raw);
    } catch {
      block.input = raw;
    }
  }
  if (blocks.size > 0) {
    target.content = [...blocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, block]) => block);
  }
  return target;
}

// ── OpenAI Chat Completions ─────────────────────────────────────

interface OpenAiToolCallAcc {
  id?: string;
  type?: string;
  function: { name?: string; arguments: string };
}

interface OpenAiChoiceAcc {
  index: number;
  message: AnyRecord;
  finishReason: unknown;
  logprobs: unknown;
  toolCalls: Map<number, OpenAiToolCallAcc>;
  legacyFunctionCall?: { name?: string; arguments?: string };
}

function mergeOpenAiDelta(message: AnyRecord, delta: AnyRecord, choice: OpenAiChoiceAcc): void {
  for (const [key, value] of Object.entries(delta)) {
    if (key === 'role') {
      if (typeof value === 'string') message.role = value;
      continue;
    }
    if (key === 'tool_calls' && Array.isArray(value)) {
      for (const rawToolCall of value) {
        if (!rawToolCall || typeof rawToolCall !== 'object') continue;
        const toolCall = rawToolCall as AnyRecord;
        const index = typeof toolCall.index === 'number' ? toolCall.index : choice.toolCalls.size;
        let acc = choice.toolCalls.get(index);
        if (!acc) {
          acc = { function: { arguments: '' } };
          choice.toolCalls.set(index, acc);
        }
        if (typeof toolCall.id === 'string' && toolCall.id) acc.id = toolCall.id;
        if (typeof toolCall.type === 'string' && toolCall.type) acc.type = toolCall.type;
        const fn = toolCall.function;
        if (fn && typeof fn === 'object') {
          if (typeof fn.name === 'string' && fn.name) {
            acc.function.name = `${acc.function.name ?? ''}${fn.name}`;
          }
          if (typeof fn.arguments === 'string') {
            acc.function.arguments += fn.arguments;
          }
        }
      }
      continue;
    }
    if (key === 'function_call' && value && typeof value === 'object') {
      const fn = value as AnyRecord;
      choice.legacyFunctionCall ??= {};
      if (typeof fn.name === 'string') {
        choice.legacyFunctionCall.name = `${choice.legacyFunctionCall.name ?? ''}${fn.name}`;
      }
      if (typeof fn.arguments === 'string') {
        choice.legacyFunctionCall.arguments = `${choice.legacyFunctionCall.arguments ?? ''}${fn.arguments}`;
      }
      continue;
    }
    if (key === 'content') {
      if (typeof value === 'string') {
        message.content = (typeof message.content === 'string' ? message.content : '') + value;
      } else if (Array.isArray(value)) {
        message.content = [
          ...(Array.isArray(message.content) ? message.content : []),
          ...value,
        ];
      } else if (value === null) {
        if (message.content === undefined) message.content = null;
      }
      continue;
    }
    if (typeof value === 'string') {
      message[key] = (typeof message[key] === 'string' ? message[key] : '') + value;
    } else if (Array.isArray(value)) {
      message[key] = [...(Array.isArray(message[key]) ? message[key] : []), ...value];
    } else if (value && typeof value === 'object') {
      message[key] = {
        ...(message[key] && typeof message[key] === 'object' ? message[key] : {}),
        ...(value as AnyRecord),
      };
    } else {
      message[key] = value;
    }
  }
}

function mergeOpenAiChat(chunks: AnyRecord[]): AnyRecord | null {
  const choices = new Map<number, OpenAiChoiceAcc>();
  let id = '';
  let created: unknown;
  let model = '';
  let usage: unknown;
  let systemFingerprint: unknown;
  let serviceTier: unknown;
  let sawChoice = false;

  for (const chunk of chunks) {
    if (typeof chunk.id === 'string' && chunk.id) id = chunk.id;
    if (chunk.created !== undefined) created = chunk.created;
    if (typeof chunk.model === 'string' && chunk.model) model = chunk.model;
    if (chunk.system_fingerprint !== undefined) systemFingerprint = chunk.system_fingerprint;
    if (chunk.service_tier !== undefined) serviceTier = chunk.service_tier;
    if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
    const list = chunk.choices;
    if (!Array.isArray(list)) continue;
    for (const rawChoice of list) {
      if (!rawChoice || typeof rawChoice !== 'object') continue;
      const choice = rawChoice as AnyRecord;
      const index = typeof choice.index === 'number' ? choice.index : 0;
      let acc = choices.get(index);
      if (!acc) {
        acc = {
          index,
          message: { role: 'assistant', content: null },
          finishReason: null,
          logprobs: null,
          toolCalls: new Map(),
        };
        choices.set(index, acc);
      }
      sawChoice = true;
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        acc.finishReason = choice.finish_reason;
      }
      if (choice.logprobs !== undefined && choice.logprobs !== null) acc.logprobs = choice.logprobs;
      const delta = choice.delta ?? choice.message;
      if (delta && typeof delta === 'object') {
        mergeOpenAiDelta(acc.message, delta as AnyRecord, acc);
      }
      // Legacy text completion chunks carry `text` instead of a `delta`.
      if (typeof choice.text === 'string') {
        acc.message = {
          ...acc.message,
          text: `${typeof acc.message.text === 'string' ? acc.message.text : ''}${choice.text}`,
        };
      }
    }
  }

  if (!sawChoice) return null;
  const mergedChoices = [...choices.values()]
    .sort((a, b) => a.index - b.index)
    .map((acc) => {
      const message = { ...acc.message };
      if (acc.toolCalls.size > 0) {
        message.tool_calls = [...acc.toolCalls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, toolCall]) => ({
            ...(toolCall.id ? { id: toolCall.id } : {}),
            type: toolCall.type ?? 'function',
            function: {
              name: toolCall.function.name ?? '',
              arguments: toolCall.function.arguments,
            },
          }));
      }
      if (acc.legacyFunctionCall) message.function_call = acc.legacyFunctionCall;
      return {
        index: acc.index,
        message,
        ...(acc.logprobs !== null ? { logprobs: acc.logprobs } : {}),
        finish_reason: acc.finishReason,
      };
    });

  const result: AnyRecord = {
    id,
    object: 'chat.completion',
    ...(created !== undefined ? { created } : {}),
    model,
    choices: mergedChoices,
  };
  if (systemFingerprint !== undefined) result.system_fingerprint = systemFingerprint;
  if (serviceTier !== undefined) result.service_tier = serviceTier;
  if (usage !== undefined) result.usage = usage;
  return result;
}

// ── OpenAI Responses ────────────────────────────────────────────

const RESPONSES_TERMINAL_TYPES = new Set([
  'response.completed',
  'response.incomplete',
  'response.failed',
  'response.done',
]);

function mergeOpenAiResponses(events: ParsedEvent[]): AnyRecord | null {
  let latest: AnyRecord | null = null;
  let terminal: AnyRecord | null = null;
  let sawResponsesEvent = false;
  for (const parsed of events) {
    const json = parsed.json;
    if (!json) continue;
    const type = String(json.type ?? parsed.event ?? '');
    if (!type.startsWith('response.')) continue;
    sawResponsesEvent = true;
    if (json.response && typeof json.response === 'object') {
      latest = json.response as AnyRecord;
      if (RESPONSES_TERMINAL_TYPES.has(type)) terminal = latest;
    }
  }
  if (!sawResponsesEvent) return null;
  if (terminal) return terminal;
  if (latest) {
    const status = typeof latest.status === 'string' ? latest.status : undefined;
    if (status && status !== 'completed' && status !== 'incomplete') {
      return {
        __error: `SSE 流未包含 completed 事件（当前状态：${status}，响应可能被截断）`,
      };
    }
    return latest;
  }
  return { __error: 'SSE 流中没有包含完整 response 对象的事件' };
}

// ── Google Generative AI ────────────────────────────────────────

function mergeGeminiPart(parts: AnyRecord[], rawPart: unknown): void {
  if (!rawPart || typeof rawPart !== 'object') return;
  const part = rawPart as AnyRecord;
  if (typeof part.text === 'string') {
    const last = parts[parts.length - 1];
    const sameKind =
      last &&
      typeof last.text === 'string' &&
      last.thought === part.thought &&
      last.functionCall === undefined &&
      part.functionCall === undefined;
    if (sameKind) {
      last.text += part.text;
    } else {
      parts.push({ ...part });
    }
    return;
  }
  parts.push({ ...part });
}

function mergeGoogle(chunks: AnyRecord[]): AnyRecord | null {
  const candidates = new Map<number, AnyRecord>();
  let modelVersion: unknown;
  let responseId: unknown;
  let usageMetadata: unknown;
  let promptFeedback: unknown;
  let sawCandidate = false;

  for (const chunk of chunks) {
    if (chunk.modelVersion !== undefined) modelVersion = chunk.modelVersion;
    if (chunk.responseId !== undefined) responseId = chunk.responseId;
    if (chunk.usageMetadata !== undefined) usageMetadata = chunk.usageMetadata;
    if (chunk.promptFeedback !== undefined) promptFeedback = chunk.promptFeedback;
    const list = chunk.candidates;
    if (!Array.isArray(list)) continue;
    for (const rawCandidate of list) {
      if (!rawCandidate || typeof rawCandidate !== 'object') continue;
      const candidate = rawCandidate as AnyRecord;
      const index = typeof candidate.index === 'number' ? candidate.index : 0;
      let acc = candidates.get(index);
      if (!acc) {
        acc = {
          index,
          content: { role: 'model', parts: [] as AnyRecord[] },
        };
        candidates.set(index, acc);
      }
      sawCandidate = true;
      const content = candidate.content as AnyRecord | undefined;
      if (content && typeof content === 'object') {
        if (typeof content.role === 'string') acc.content.role = content.role;
        if (Array.isArray(content.parts)) {
          for (const part of content.parts) mergeGeminiPart(acc.content.parts, part);
        }
      }
      if (candidate.finishReason !== undefined) acc.finishReason = candidate.finishReason;
      if (candidate.safetyRatings !== undefined) acc.safetyRatings = candidate.safetyRatings;
      if (candidate.citationMetadata !== undefined) acc.citationMetadata = candidate.citationMetadata;
      if (candidate.groundingMetadata !== undefined) acc.groundingMetadata = candidate.groundingMetadata;
      if (candidate.avgLogprobs !== undefined) acc.avgLogprobs = candidate.avgLogprobs;
    }
  }
  if (!sawCandidate) return null;
  return {
    ...(modelVersion !== undefined ? { modelVersion } : {}),
    ...(responseId !== undefined ? { responseId } : {}),
    candidates: [...candidates.values()].sort((a, b) => a.index - b.index),
    ...(usageMetadata !== undefined ? { usageMetadata } : {}),
    ...(promptFeedback !== undefined ? { promptFeedback } : {}),
  };
}

// ── Entry point ─────────────────────────────────────────────────

function finish(
  format: SseResponseFormat,
  data: AnyRecord | null,
  chunkCount: number,
): SseMergedResponse {
  if (!data) {
    return { ok: false, chunkCount, error: '未识别到可合并的 SSE 响应格式' };
  }
  if (typeof data.__error === 'string') {
    return {
      ok: false,
      format,
      formatLabel: FORMAT_LABEL[format],
      chunkCount,
      error: data.__error,
    };
  }
  return {
    ok: true,
    format,
    formatLabel: FORMAT_LABEL[format],
    data,
    chunkCount,
  };
}

/**
 * Try to assemble a complete response out of an SSE body. When the capture was
 * truncated or the provider format is unknown, returns `{ ok: false, error }`
 * instead of throwing.
 */
export function mergeSseResponse(body: string): SseMergedResponse {
  const events = parseSseEvents(body);
  const chunks = events.map((item) => item.json).filter(Boolean) as AnyRecord[];
  const chunkCount = chunks.length;
  if (chunkCount === 0) {
    return { ok: false, chunkCount: 0, error: '没有解析到 SSE JSON 数据' };
  }

  const eventTypes = events.map((item) => String(item.json?.type ?? item.event ?? ''));
  const isAnthropic = eventTypes.some((type) => ANTHROPIC_EVENT_TYPES.has(type));
  if (isAnthropic) {
    return finish('anthropic-messages', mergeAnthropic(events), chunkCount);
  }

  const isResponses = eventTypes.some((type) => type.startsWith('response.'));
  if (isResponses) {
    return finish('openai-responses', mergeOpenAiResponses(events), chunkCount);
  }

  const isOpenAiChat = chunks.some(
    (chunk) =>
      chunk.object === 'chat.completion.chunk' ||
      (Array.isArray(chunk.choices) &&
        chunk.choices.some(
          (choice: AnyRecord | undefined) =>
            choice && (choice.delta !== undefined || choice.finish_reason !== undefined || typeof choice.text === 'string'),
        )),
  );
  if (isOpenAiChat) {
    return finish('openai-completions', mergeOpenAiChat(chunks), chunkCount);
  }

  if (chunks.some((chunk) => Array.isArray(chunk.candidates))) {
    return finish('google-generative-ai', mergeGoogle(chunks), chunkCount);
  }

  return {
    ok: false,
    chunkCount,
    error: '未识别到可合并的 SSE 响应格式',
  };
}
