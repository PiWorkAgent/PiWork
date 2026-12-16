export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cost?: number;
}

export interface ContextUsageInfo {
  tokens: number | null;
  contextWindow: number;
  /** 0–100, as returned by the SDK's getContextUsage(). Not a 0–1 ratio. */
  percent: number | null;
}

export interface SessionStatsInfo {
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number;
  contextUsage?: ContextUsageInfo;
}

/**
 * Per-reply metrics for one assistant message (live stream only; not persisted).
 *
 * A UI message is one turn: a tool loop may run several model calls before it
 * is complete. Every value here is accumulated over those calls, so it
 * describes the whole reply and lines up with the message's `usage`
 * (the output token count comes from that usage, not from a character
 * estimate). Historical messages reload without timing data; their token count
 * still comes from the persisted `usage`.
 */
export interface MessageTiming {
  /** Tokens per second: output tokens / generation time in seconds */
  tps: number;
  /** Time spent streaming thinking/reasoning blocks, in ms */
  thinkingTimeMs: number;
  /** Time spent streaming model output, in ms */
  generationTimeMs: number;
}

/** Tool execution timing */
export interface ToolTiming {
  toolCallId: string;
  toolName: string;
  durationMs: number;
}
