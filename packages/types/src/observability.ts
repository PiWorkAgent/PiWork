/**
 * Agent Observability data model.
 *
 * One Trace is one user request (a prompt submission until the agent run has
 * settled). Spans are the timed execution nodes inside it (turns, LLM
 * requests, tools, context captures, compactions, retries). Events are the
 * normalized, ordered log that the collector produces from the runtime's own
 * events.
 *
 * Everything here must be JSON-safe: the main process persists it as JSON and
 * sends it to the renderer over IPC.
 */

export type TraceStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export type SpanType =
  | 'agent'
  | 'turn'
  | 'llm'
  | 'tool'
  | 'subagent'
  | 'context'
  | 'retry'
  | 'compaction'
  | 'custom';

export type SpanStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export type ObservabilityEventType =
  | 'trace.started'
  | 'trace.completed'
  | 'trace.failed'
  | 'agent.started'
  | 'agent.completed'
  | 'turn.started'
  | 'turn.completed'
  | 'llm.started'
  | 'llm.completed'
  | 'llm.failed'
  | 'llm.streaming'
  | 'llm.http'
  | 'tool.started'
  | 'tool.completed'
  | 'tool.failed'
  | 'subagent.started'
  | 'subagent.completed'
  | 'context.captured'
  | 'context.changed'
  | 'compaction.started'
  | 'compaction.completed'
  | 'retry.started'
  | 'retry.completed'
  | 'error.occurred';

export type EventSource = 'pi-runtime' | 'chat-adapter' | 'observability';

export interface TraceIntegrityIssue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  spanId?: string;
}

export interface TraceIntegritySummary {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  issues: TraceIntegrityIssue[];
  checkedAt: number;
}

export interface ObservabilityEvaluationScore {
  id: string;
  label: string;
  score: number;
  reason?: string;
}

export interface ObservabilityAiEvaluation {
  status: 'completed' | 'failed';
  model?: string;
  overallScore?: number;
  summary: string;
  dimensions: ObservabilityEvaluationScore[];
  issues?: string[];
  promptVersion: string;
  error?: string;
  createdAt: number;
  durationMs?: number;
}

export interface ObservabilityHumanFeedback {
  rating: 'up' | 'down' | null;
  note?: string;
  updatedAt?: number;
}

export interface ObservabilityEvaluation {
  ai?: ObservabilityAiEvaluation;
  human?: ObservabilityHumanFeedback;
}

export interface ObservabilityTrace {
  traceId: string;
  sessionId: string;
  conversationId?: string;
  title: string;
  input: unknown;
  output?: unknown;
  status: TraceStatus;
  startTime: number;
  endTime?: number;
  duration?: number;
  model?: string;
  provider?: string;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalTokens: number;
  totalCost?: number;
  costSource?: 'provider-reported' | 'catalog-estimate' | 'mixed' | 'unavailable';
  errorCount: number;
  llmCalls: number;
  toolCalls: number;
  /**
   * Estimated tokens the model paid for tool results in this trace (text
   * content only, heuristic — see observability/tokens.ts). Not part of the
   * provider-reported token totals: it answers "how much of this run's cost
   * was browser/tool output".
   */
  toolOutputTokensEst?: number;
  metadata?: Record<string, unknown>;
  /** Deterministic chain/integrity check result (derived). */
  integrity?: TraceIntegritySummary;
  /** AI / human answer evaluation, persisted with the trace. */
  evaluation?: ObservabilityEvaluation;
}

export interface ObservabilitySpan {
  spanId: string;
  traceId: string;
  parentSpanId?: string;
  sessionId: string;
  type: SpanType;
  name: string;
  status: SpanStatus;
  startTime: number;
  endTime?: number;
  duration?: number;
  input?: unknown;
  output?: unknown;
  error?: { type?: string; message: string; stack?: string };
  /** Captured model HTTP exchange(s) for LLM spans (when available). */
  http?: ObservabilityHttpCapture;
  metadata?: Record<string, unknown>;
}

export interface ObservabilityEvent {
  eventId: string;
  traceId: string;
  spanId?: string;
  parentSpanId?: string;
  sessionId: string;
  sequence: number;
  eventType: ObservabilityEventType;
  timestamp: number;
  payload?: unknown;
  source: EventSource;
  metadata?: Record<string, unknown>;
}

export interface ContextSnapshot {
  snapshotId: string;
  traceId: string;
  spanId?: string;
  sessionId: string;
  timestamp: number;
  provider?: string;
  model?: string;
  systemPrompt?: string;
  messages: unknown[];
  tools: unknown[];
  requestParameters?: Record<string, unknown>;
  tokenUsage?: ObservabilityUsage;
  estimatedTokenCount?: number;
  actualTokenCount?: number;
  captureLevel: 'actual-request' | 'pre-request' | 'estimated';
  source: string;
  metadata?: Record<string, unknown>;
}

export interface ToolExecution {
  toolExecutionId: string;
  traceId: string;
  spanId: string;
  sessionId: string;
  toolName: string;
  input?: unknown;
  output?: unknown;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startTime: number;
  endTime?: number;
  duration?: number;
  error?: { type?: string; message: string };
  metadata?: Record<string, unknown>;
}

export interface ObservabilityUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  estimatedCost?: number;
  actualCost?: number;
  currency: string;
  usageSource: 'provider-reported' | 'catalog-estimate' | 'unavailable';
}

export interface UsageRecord extends ObservabilityUsage {
  usageId: string;
  traceId: string;
  spanId?: string;
  sessionId: string;
  provider?: string;
  model?: string;
  timestamp: number;
}

export interface ObservabilityHttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | null;
  bodyBytes?: number;
  bodyTruncated?: boolean;
  /** True when the body was deliberately omitted by privacy settings. */
  bodyOmitted?: boolean;
  contentType?: string;
  startedAt: number;
}

export interface ObservabilityHttpResponse {
  status?: number;
  statusText?: string;
  headers: Record<string, string>;
  body?: string | null;
  bodyBytes?: number;
  bodyTruncated?: boolean;
  bodyOmitted?: boolean;
  contentType?: string;
  receivedAt?: number;
  completedAt?: number;
  durationMs?: number;
  error?: string;
}

export interface ObservabilityHttpAttempt {
  request: ObservabilityHttpRequest;
  response?: ObservabilityHttpResponse;
}

/** Raw HTTP-layer capture for one model request (one streamFn invocation; retries are attempts). */
export interface ObservabilityHttpCapture {
  requestId: string;
  provider?: string;
  model?: string;
  api?: string;
  startedAt: number;
  finishedAt: number;
  capturedVia: 'fetch' | 'payload' | 'none';
  attempts: ObservabilityHttpAttempt[];
  /** Provider-level payload object when no raw fetch request body was captured. */
  requestPayload?: string;
  /** True when requestPayload was omitted by privacy settings. */
  requestPayloadOmitted?: boolean;
  /** Fallback status/headers from onResponse when no fetch attempt was captured. */
  response?: { status?: number; headers: Record<string, string> };
  error?: string;
}

export interface ObservabilityTraceDetail {
  trace: ObservabilityTrace;
  spans: ObservabilitySpan[];
  events: ObservabilityEvent[];
  contextSnapshots: ContextSnapshot[];
  toolExecutions: ToolExecution[];
  usage: UsageRecord[];
}

/**
 * Session-wide projection: all (recent) traces of one conversation merged
 * into a single read model. `traces` is newest-first for the selector; the
 * combined detail orders spans/events/snapshots chronologically so the
 * trajectory view can render the whole session like one timeline.
 */
export interface ObservabilitySessionTrajectory {
  sessionId: string;
  traces: ObservabilityTrace[];
  /** True when older traces exist beyond the requested limit. */
  truncated: boolean;
  detail: ObservabilityTraceDetail;
}

export interface ObservabilityContextDiffQuery {
  traceId?: string;
  fromSnapshotId?: string;
  toSnapshotId: string;
  /** Compare against the previous snapshot of the same session across traces. */
  sessionWide?: boolean;
}

export interface ObservabilityTraceQuery {
  sessionId?: string;
  status?: TraceStatus;
  search?: string;
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
  sort?: 'newest' | 'oldest' | 'duration' | 'tokens';
}

export interface ObservabilityTraceListResult {
  traces: ObservabilityTrace[];
  total: number;
  limit: number;
  offset: number;
}

export interface ObservabilityEventQuery {
  traceId?: string;
  sessionId?: string;
  eventType?: ObservabilityEventType;
  search?: string;
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
}

export interface ObservabilityEventQueryResult {
  events: ObservabilityEvent[];
  total: number;
  limit: number;
  offset: number;
}

export interface ObservabilityContextSnapshotSummary {
  snapshotId: string;
  traceId: string;
  spanId?: string;
  timestamp: number;
  provider?: string;
  model?: string;
  captureLevel: ContextSnapshot['captureLevel'];
  source: string;
  messageCount: number;
  toolCount: number;
  estimatedTokenCount?: number;
  systemPromptPreview?: string;
}

export interface ObservabilityContextDiff {
  fromSnapshotId: string;
  toSnapshotId: string;
  systemPromptChanged: boolean;
  addedMessages: Array<{ index: number; role: string; preview: string }>;
  removedMessages: Array<{ index: number; role: string; preview: string }>;
  toolsAdded: string[];
  toolsRemoved: string[];
  messageCountFrom: number;
  messageCountTo: number;
}

export interface ObservabilityModelStats {
  provider: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cost: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
  ttftSamples: number;
  avgTtftMs?: number;
  errors: number;
  retries: number;
}

export interface ObservabilityToolStats {
  toolName: string;
  calls: number;
  errors: number;
  avgDurationMs: number;
  maxDurationMs: number;
  totalDurationMs: number;
  /** Estimated model tokens of this tool's results (text only). */
  totalOutputTokensEst?: number;
  /** Calls whose result was flagged truncated (plugin or contract). */
  truncatedCalls?: number;
}

export interface ObservabilityTimelineBucket {
  date: string;
  traces: number;
  tokens: number;
  cost: number;
  errors: number;
}

export interface ObservabilityQualityStats {
  aiEvaluated: number;
  avgAiScore?: number;
  humanUp: number;
  humanDown: number;
  integrityPassed: number;
  integrityWarnings: number;
  integrityErrors: number;
}

export interface ObservabilityUsageStats {
  quality: ObservabilityQualityStats;
  totals: {
    traces: number;
    completed: number;
    failed: number;
    running: number;
    cancelled: number;
    llmCalls: number;
    toolCalls: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    /** Estimated model tokens paid for tool results (text only). */
    toolOutputTokensEst?: number;
    cost: number;
    avgDurationMs: number;
    errorRate: number;
  };
  byModel: ObservabilityModelStats[];
  byTool: ObservabilityToolStats[];
  buckets: ObservabilityTimelineBucket[];
}

export interface ObservabilityRecentToolExecution extends ToolExecution {
  traceTitle?: string;
}

export interface ObservabilityToolQueryResult {
  stats: ObservabilityToolStats[];
  slowest: ToolExecution[];
  recent: ToolExecution[];
  total: number;
}

export interface ObservabilityLlmBlockTiming {
  type: string;
  index: number;
  startAt: number;
  endAt?: number;
  chars: number;
  toolName?: string;
}

export interface ObservabilityLlmRecentCall {
  spanId: string;
  traceId: string;
  sessionId: string;
  /** Trace title (the user prompt preview). */
  traceTitle?: string;
  traceStatus?: TraceStatus;
  sessionTitle?: string;
  provider?: string;
  model?: string;
  api?: string;
  thinkingLevel?: string;
  status: SpanStatus;
  startTime: number;
  duration?: number;
  ttftMs?: number;
  decodeMs?: number;
  stopReason?: string;
  rawStopReason?: string;
  responseId?: string;
  turnIndex?: number;
  errorMessage?: string;
  error?: { type?: string; message: string };
  diagnostics?: unknown;
  contextSnapshotId?: string;
  textChars?: number;
  thinkingChars?: number;
  toolCalls?: number;
  blocks?: ObservabilityLlmBlockTiming[];
  outputPreview?: string;
  usage?: ObservabilityUsage;
  httpStatus?: number;
  httpUrl?: string;
  httpDurationMs?: number;
  httpCapturedVia?: 'fetch' | 'payload' | 'none';
  httpAttempts?: number;
}

export interface ObservabilityLlmQueryResult {
  stats: ObservabilityModelStats[];
  recent: ObservabilityLlmRecentCall[];
  total: number;
}

export interface ObservabilitySettings {
  /** Master switch: when off, new events are ignored (existing data stays). */
  enabled: boolean;
  /** Persist full prompt/message context in snapshots. Off = metadata only. */
  savePromptPayloads: boolean;
  /** Persist tool input/output payloads. Off = names/durations only. */
  saveToolPayloads: boolean;
  /** Redact API keys / bearer tokens / credential-like fields. */
  redactSecrets: boolean;
  /** Days to keep finished traces; 0 keeps everything. */
  retentionDays: number;
  /** Maximum traces kept on disk; oldest finished traces are pruned. */
  maxTraces: number;
}

export const DEFAULT_OBSERVABILITY_SETTINGS: ObservabilitySettings = {
  enabled: true,
  savePromptPayloads: true,
  saveToolPayloads: true,
  redactSecrets: true,
  retentionDays: 30,
  maxTraces: 500,
};

export interface ObservabilityEventCount {
  eventType: ObservabilityEventType;
  count: number;
}

export interface ObservabilityClearResult {
  cleared: number;
}

/**
 * Structured telemetry a tool result may carry in `details.observability`.
 *
 * This is the plugin → trace channel: a plugin knows things the host's tool
 * span cannot infer (which site a browser tool acted on, whether its snapshot
 * was truncated, which notes were injected, how long each internal step
 * took). The host whitelists these fields into the tool span — page content
 * and input values must never ride here.
 */
export interface ToolObservabilityTelemetry {
  browser?: {
    /** Registrable domain the call acted on. */
    site?: string;
    tabId?: string;
    /** Login / captcha pages are surfaced as their own trace facet. */
    authKind?: 'login' | 'captcha' | null;
    /** The tool result was cut down (plugin-side snapshot cap). */
    truncated?: boolean;
    /** Note ids injected into the tool's response (ids + counts only). */
    injectedNotes?: { count?: number; ids?: string[]; chars?: number };
    /** Recipe names offered as hints in the response. */
    recipeHints?: string[];
    /** Recipe the call replayed, when it named one. */
    recipe?: string;
    recipeReplay?: boolean;
    steps?: number;
    failedStep?: number;
    observe?: { shown?: number; total?: number; mode?: string };
  };
  /**
   * Sub-steps inside the tool call, in execution order. Offsets (`at`) and
   * durations (`ms`) are relative to the tool call start; the host turns them
   * into child spans under the tool span.
   */
  ops?: Array<{ name: string; ms?: number; at?: number; meta?: string }>;
}
