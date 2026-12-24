/**
 * Secret redaction for observability payloads.
 *
 * Runs before payloads are persisted or sent to the renderer. Redaction is
 * best-effort and conservative: structured credential fields are dropped and
 * well-known token shapes inside free text are masked. It is not a substitute
 * for the settings that stop prompt / tool payloads from being stored at all.
 */

const SECRET_FIELD =
  /^(?:api[_-]?key|apikey|authorization|proxy[_-]?authorization|x-api-key|x_api_key|password|passwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|cookie|set-cookie)$/i;

const SECRET_FIELD_FRAGMENT =
  /(?:api[_-]?key|secret|password|authorization|cookie|access[_-]?token|refresh[_-]?token|auth[_-]?token)/i;

const TEXT_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [
    /("(?:api[_-]?key|apikey|authorization|proxy-authorization|x-api-key|x_api_key|password|passwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|cookie|set-cookie)"\s*:\s*")[^"]*(")/gi,
    '$1[REDACTED]$2',
  ],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_API_KEY]'],
  [/\b(?:sk|pk)-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, '[REDACTED_TOKEN]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_TOKEN]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/((?:api[_-]?key|access[_-]?token|auth[_-]?token|password|secret)\s*[=:]\s*)(["']?)[^\s"'&,;]{6,}/gi, '$1$2[REDACTED]'],
];

export function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of TEXT_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function isSecretField(key: string): boolean {
  return SECRET_FIELD.test(key) || SECRET_FIELD_FRAGMENT.test(key);
}

export function redactValue(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (depth > 24) return '[max depth]';
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'function' || typeof value === 'symbol') return undefined;
    return value;
  }
  if (seen.has(value as object)) return '[circular]';
  seen.add(value as object);
  if (Array.isArray(value)) {
    const out = value.slice(0, 500).map((item) => redactValue(item, depth + 1, seen));
    if (value.length > 500) out.push(`…[${value.length - 500} more items]`);
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretField(key) && typeof field === 'string') {
      out[key] = '[REDACTED]';
      continue;
    }
    const next = redactValue(field, depth + 1, seen);
    if (next !== undefined) out[key] = next;
  }
  return out;
}
