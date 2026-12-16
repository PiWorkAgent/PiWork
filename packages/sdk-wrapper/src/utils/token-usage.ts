import type { TokenUsage } from '@pi/types';

/**
 * Map the SDK's `Usage` onto our `TokenUsage`.
 *
 * `totalTokens` from the SDK already includes cached prompt tokens. The old
 * fallback (`input + output`) did not, so any payload without an explicit
 * total under-reported a cache-heavy turn by an order of magnitude.
 *
 * Shared between the streaming adapter (chat.ts) and the session loader
 * (session.ts): the live reply's usage and the reloaded message's usage must
 * be the same kind of number.
 */
export function sdkUsageToTokenUsage(usage: any): TokenUsage | undefined {
  if (!usage) return undefined;
  const input = usage.input ?? usage.inputTokens ?? 0;
  const output = usage.output ?? usage.outputTokens ?? 0;
  const cacheRead = usage.cacheRead ?? usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWrite ?? usage.cacheWriteTokens ?? 0;
  const cost = typeof usage.cost === 'number' ? usage.cost : usage.cost?.total;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: usage.totalTokens ?? input + output + cacheRead + cacheWrite,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    cost: typeof cost === 'number' ? cost : 0,
  };
}

/**
 * Sum one entry's usage into a merged message.
 *
 * A single UI message can contain several assistant entries (one per model
 * call in a tool loop). Keeping only the first entry's usage made a reloaded
 * conversation report a fraction of its tokens and cost.
 */
export function addTokenUsage(target: TokenUsage | undefined, extra: TokenUsage | undefined): TokenUsage | undefined {
  if (!extra) return target;
  if (!target) return { ...extra };
  return {
    inputTokens: target.inputTokens + extra.inputTokens,
    outputTokens: target.outputTokens + extra.outputTokens,
    totalTokens: target.totalTokens + extra.totalTokens,
    cacheReadTokens: (target.cacheReadTokens ?? 0) + (extra.cacheReadTokens ?? 0),
    cacheWriteTokens: (target.cacheWriteTokens ?? 0) + (extra.cacheWriteTokens ?? 0),
    cost: (target.cost ?? 0) + (extra.cost ?? 0),
  };
}
