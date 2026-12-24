/**
 * JSON-safe deep sanitization for observability records.
 *
 * - strips base64 image payloads down to metadata (the raw data is huge and
 *   not useful in a trace)
 * - drops/redacts credentials when enabled
 * - truncates very long strings and oversized collections so a pathological
 *   tool result can never bloat or stall the observability store
 */

import { redactValue } from './redact.js';

export interface SanitizeOptions {
  redactSecrets: boolean;
  maxStringLength?: number;
  maxArrayLength?: number;
  maxDepth?: number;
}

const DEFAULT_MAX_STRING = 20_000;
const DEFAULT_MAX_ARRAY = 300;
const DEFAULT_MAX_DEPTH = 16;

function looksLikeImageData(holder: Record<string, unknown>, key: string): boolean {
  if (typeof holder[key] !== 'string') return false;
  // Only the payload-bearing keys of an image block are omitted; sibling
  // fields such as text/alt must still be reported (and truncated normally).
  if (key !== 'data' && key !== 'base64' && key !== 'source') return false;
  const mime = holder.mimeType ?? holder.mediaType ?? holder.type;
  if (typeof mime === 'string' && mime.toLowerCase().includes('image')) return true;
  if (key === 'data' && typeof holder.url === 'string' && holder.url.startsWith('data:image')) return true;
  return false;
}

function truncateString(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

export function sanitizeValue(value: unknown, options: SanitizeOptions): unknown {
  const maxString = options.maxStringLength ?? DEFAULT_MAX_STRING;
  const maxArray = options.maxArrayLength ?? DEFAULT_MAX_ARRAY;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const seen = new WeakSet<object>();

  const walk = (input: unknown, depth: number): unknown => {
    if (depth > maxDepth) return '[max depth]';
    if (input === null || input === undefined) return input === undefined ? undefined : null;
    if (typeof input === 'string') {
      const text = truncateString(input, maxString);
      return options.redactSecrets ? redactValue(text) : text;
    }
    if (typeof input === 'number' || typeof input === 'boolean') return input;
    if (typeof input === 'bigint') return input.toString();
    if (typeof input === 'function' || typeof input === 'symbol') return undefined;
    if (typeof input !== 'object') return String(input);
    if (seen.has(input as object)) return '[circular]';
    seen.add(input as object);
    if (Array.isArray(input)) {
      const out = input.slice(0, maxArray).map((item) => walk(item, depth + 1));
      if (input.length > maxArray) out.push(`…[${input.length - maxArray} more items]`);
      return out;
    }
    const source = input as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(source)) {
      if (options.redactSecrets && typeof field === 'string' && isSecretKey(key)) {
        out[key] = '[REDACTED]';
        continue;
      }
      if (typeof field === 'string' && looksLikeImageData(source, key)) {
        out[key] = `[omitted image data: ${field.length} chars]`;
        continue;
      }
      const next = walk(field, depth + 1);
      if (next !== undefined) out[key] = next;
    }
    return out;
  };

  return walk(value, 0);
}

function isSecretKey(key: string): boolean {
  return /(?:api[_-]?key|apikey|authorization|password|passwd|secret|cookie|access[_-]?token|refresh[_-]?token|auth[_-]?token)/i.test(
    key,
  );
}

/** Compact one-line preview of arbitrary content for titles/events. */
export function previewText(value: unknown, max = 160): string {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (Array.isArray(value)) {
    text = value
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object') {
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') return b.text;
          if (b.type === 'thinking' && typeof b.thinking === 'string') return b.thinking;
          if (b.type === 'toolCall' || b.type === 'tool_call') {
            return `${String(b.name ?? 'tool')}(${JSON.stringify(b.arguments ?? b.input ?? b.args ?? {})})`;
          }
          if (b.type === 'toolResult' && typeof b.toolName === 'string') return `[toolResult ${b.toolName}]`;
          if (b.type === 'image') return '[image]';
        }
        return '';
      })
      .filter(Boolean)
      .join(' ');
  } else if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj.role && obj.content !== undefined) return previewText(obj.content, max);
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  } else if (value != null) {
    text = String(value);
  }
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (!block || typeof block !== 'object') return '';
      const b = block as Record<string, unknown>;
      if (typeof b.text === 'string') return b.text;
      if (typeof b.thinking === 'string') return b.thinking;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

export function contentChars(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (typeof b.text === 'string') total += b.text.length;
    if (typeof b.thinking === 'string') total += b.thinking.length;
    if (typeof b.data === 'string') total += b.data.length;
  }
  return total;
}

export function messageContentSummary(message: unknown): { preview: string; chars: number; role: string } {
  if (!message || typeof message !== 'object') {
    return { preview: previewText(message, 120), chars: 0, role: 'unknown' };
  }
  const obj = message as Record<string, unknown>;
  const content = obj.content;
  const text = contentText(content);
  const fallback = text || (typeof content === 'string' ? content : '');
  return {
    preview: previewText(fallback, 120),
    chars: contentChars(content),
    role: String(obj.role ?? 'unknown'),
  };
}
