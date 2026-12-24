import type { ObservabilitySpan, ObservabilityTrace, SpanStatus, SpanType } from '@pi/types';
import type { ObservabilityEventType } from '@pi/types';

export function fmtMs(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value >= 60_000) return `${(value / 60_000).toFixed(1)}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)}s`;
  return `${Math.round(value)}ms`;
}

export function fmtNum(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function fmtCost(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value > 0 && value < 0.01) return `$${value.toFixed(5)}`;
  return `$${value.toFixed(4)}`;
}

export function fmtPct(ratio: number | null | undefined): string {
  if (ratio == null || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(1)}%`;
}

export function fmtClock(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—';
  const date = new Date(ts);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function fmtDateTime(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—';
  const date = new Date(ts);
  return date.toLocaleString([], {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function fmtOffset(ts: number | null | undefined, base: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—';
  if (base == null || !Number.isFinite(base)) return fmtClock(ts);
  return `+${fmtMs(Math.max(0, ts - base))}`;
}

export const SPAN_TYPE_LABEL: Record<SpanType, string> = {
  agent: 'Agent',
  turn: 'Turn',
  llm: 'LLM',
  tool: 'Tool',
  subagent: 'Subagent',
  context: 'Context',
  retry: 'Retry',
  compaction: 'Compaction',
  custom: 'Custom',
};

export const SPAN_COLOR: Record<SpanType, string> = {
  agent: 'bg-slate-400',
  turn: 'bg-slate-300 dark:bg-slate-600',
  llm: 'bg-violet-500',
  tool: 'bg-orange-500',
  subagent: 'bg-sky-500',
  context: 'bg-emerald-500',
  retry: 'bg-red-500',
  compaction: 'bg-zinc-500',
  custom: 'bg-pink-500',
};

export const SPAN_BAR_COLOR: Record<SpanType, string> = {
  agent: '#94a3b8',
  turn: '#cbd5e1',
  llm: '#8b5cf6',
  tool: '#f97316',
  subagent: '#3b82f6',
  context: '#10b981',
  retry: '#ef4444',
  compaction: '#71717a',
  custom: '#ec4899',
};

export const SPAN_TEXT_COLOR: Record<SpanType, string> = {
  agent: 'text-slate-600 dark:text-slate-300',
  turn: 'text-slate-500 dark:text-slate-400',
  llm: 'text-violet-600 dark:text-violet-400',
  tool: 'text-orange-600 dark:text-orange-400',
  subagent: 'text-sky-600 dark:text-sky-400',
  context: 'text-emerald-600 dark:text-emerald-400',
  retry: 'text-red-600 dark:text-red-400',
  compaction: 'text-zinc-600 dark:text-zinc-400',
  custom: 'text-pink-600 dark:text-pink-400',
};

export const SPAN_BADGE: Record<SpanType, string> = {
  agent: 'bg-slate-500/15 text-slate-600 dark:text-slate-300',
  turn: 'bg-slate-500/10 text-slate-500 dark:text-slate-400',
  llm: 'bg-violet-500/15 text-violet-600 dark:text-violet-400',
  tool: 'bg-orange-500/15 text-orange-600 dark:text-orange-400',
  subagent: 'bg-sky-500/15 text-sky-600 dark:text-sky-400',
  context: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  retry: 'bg-red-500/15 text-red-600 dark:text-red-400',
  compaction: 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-400',
  custom: 'bg-pink-500/15 text-pink-600 dark:text-pink-400',
};

export const STATUS_LABEL: Record<SpanStatus | 'running' | 'completed' | 'failed' | 'cancelled', string> = {
  running: '运行中',
  completed: '完成',
  failed: '失败',
  cancelled: '已取消',
};

export const STATUS_CLASS: Record<string, string> = {
  running: 'bg-blue-500/15 text-blue-600 dark:text-blue-400',
  completed: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  failed: 'bg-red-500/15 text-red-600 dark:text-red-400',
  cancelled: 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-400',
};

export const EVENT_LABEL: Record<ObservabilityEventType, string> = {
  'trace.started': 'Trace 开始',
  'trace.completed': 'Trace 完成',
  'trace.failed': 'Trace 失败',
  'agent.started': 'Agent 开始',
  'agent.completed': 'Agent 结束',
  'turn.started': 'Turn 开始',
  'turn.completed': 'Turn 结束',
  'llm.started': 'LLM 请求',
  'llm.completed': 'LLM 完成',
  'llm.failed': 'LLM 失败',
  'llm.streaming': '首 Token',
  'llm.http': 'HTTP 请求/响应',
  'tool.started': '工具调用',
  'tool.completed': '工具完成',
  'tool.failed': '工具失败',
  'subagent.started': 'Subagent 开始',
  'subagent.completed': 'Subagent 结束',
  'context.captured': '上下文快照',
  'context.changed': '上下文变化',
  'compaction.started': '压缩开始',
  'compaction.completed': '压缩完成',
  'retry.started': '重试开始',
  'retry.completed': '重试结束',
  'error.occurred': '错误',
};


function combineCostSource(traces: ObservabilityTrace[]): ObservabilityTrace['costSource'] {
  const sources = new Set(
    traces
      .map((trace) => trace.costSource)
      .filter((source): source is NonNullable<ObservabilityTrace['costSource']> =>
        Boolean(source && source !== 'unavailable'),
      ),
  );
  if (sources.size === 0) return 'unavailable';
  if (sources.size === 1) return [...sources][0];
  return 'mixed';
}

/**
 * Build the synthetic session-level trace summary shown while the trajectory
 * view is in "全部（当前会话）" mode. Mirrors the main-process combiner so live
 * push updates to individual traces are reflected without a refetch.
 */
export function buildSessionTraceSummary(
  tracesNewestFirst: readonly ObservabilityTrace[],
  fallback?: ObservabilityTrace | null,
): ObservabilityTrace | null {
  if (tracesNewestFirst.length === 0) return null;
  const traces = [...tracesNewestFirst].sort((a, b) => a.startTime - b.startTime);
  const sessionId = traces[0].sessionId;
  const anyRunning = traces.some((trace) => trace.status === 'running');
  const allFailed = traces.every((trace) => trace.status === 'failed');
  const allCancelled = traces.every((trace) => trace.status === 'cancelled');
  const status: ObservabilityTrace['status'] = anyRunning
    ? 'running'
    : allFailed
      ? 'failed'
      : allCancelled
        ? 'cancelled'
        : 'completed';
  const startTime = Math.min(...traces.map((trace) => trace.startTime));
  const allFinished = traces.every((trace) => trace.endTime !== undefined);
  const endTime = allFinished
    ? Math.max(...traces.map((trace) => trace.endTime ?? trace.startTime))
    : undefined;
  const providers = new Set(traces.map((trace) => trace.provider).filter(Boolean));
  const models = new Set(traces.map((trace) => trace.model).filter(Boolean));
  const knownDurations = traces
    .map((trace) => trace.duration ?? (trace.endTime !== undefined ? trace.endTime - trace.startTime : undefined))
    .filter((value): value is number => typeof value === 'number');
  const anyCost = traces.some((trace) => trace.totalCost !== undefined);
  const lastOutput = [...traces].reverse().find((trace) => trace.output !== undefined)?.output;
  const integrityIssues = traces.flatMap((trace) => trace.integrity?.issues ?? []);
  const hasIntegrity = traces.some((trace) => trace.integrity !== undefined);
  const integrity = hasIntegrity
    ? {
        ok: integrityIssues.length === 0,
        errorCount: integrityIssues.filter((issue) => issue.severity === 'error').length,
        warningCount: integrityIssues.filter((issue) => issue.severity === 'warning').length,
        issues: integrityIssues,
        checkedAt: Date.now(),
      }
    : fallback?.metadata?.sessionWide && fallback.integrity
      ? fallback.integrity
      : undefined;
  return {
    traceId: `session:${sessionId}`,
    sessionId,
    title: `会话轨迹 · ${traces.length} 次运行`,
    input: null,
    output: lastOutput,
    status,
    startTime,
    endTime,
    duration: knownDurations.length > 0 ? knownDurations.reduce((sum, value) => sum + value, 0) : undefined,
    model: models.size === 1 ? [...models][0] : undefined,
    provider: providers.size === 1 ? [...providers][0] : undefined,
    totalInputTokens: traces.reduce((sum, trace) => sum + trace.totalInputTokens, 0),
    totalOutputTokens: traces.reduce((sum, trace) => sum + trace.totalOutputTokens, 0),
    totalCacheReadTokens: traces.reduce((sum, trace) => sum + trace.totalCacheReadTokens, 0),
    totalCacheWriteTokens: traces.reduce((sum, trace) => sum + trace.totalCacheWriteTokens, 0),
    totalTokens: traces.reduce((sum, trace) => sum + trace.totalTokens, 0),
    totalCost: anyCost ? traces.reduce((sum, trace) => sum + (trace.totalCost ?? 0), 0) : undefined,
    costSource: combineCostSource(traces),
    errorCount: traces.reduce((sum, trace) => sum + trace.errorCount, 0),
    llmCalls: traces.reduce((sum, trace) => sum + trace.llmCalls, 0),
    toolCalls: traces.reduce((sum, trace) => sum + trace.toolCalls, 0),
    ...(integrity ? { integrity } : {}),
    metadata: {
      ...(fallback?.metadata ?? {}),
      sessionWide: true,
      traceIds: traces.map((trace) => trace.traceId),
      traceCount: traces.length,
    },
  };
}

export function spanSummary(span: ObservabilitySpan): string {
  const meta = span.metadata ?? {};
  if (span.type === 'llm') {
    const provider = typeof meta.provider === 'string' ? meta.provider : '';
    const model = typeof meta.model === 'string' ? meta.model : '';
    const stop = typeof meta.stopReason === 'string' ? meta.stopReason : '';
    const parts = [provider && model ? `${provider}/${model}` : model, stop && `stop=${stop}`];
    if (typeof meta.ttftMs === 'number') parts.push(`TTFT ${fmtMs(meta.ttftMs)}`);
    if (span.status === 'failed' && typeof meta.errorMessage === 'string') {
      parts.push(meta.errorMessage.slice(0, 80));
    }
    return parts.filter(Boolean).join(' · ');
  }
  if (span.type === 'tool') {
    const isError = meta.isError === true;
    const argsPreview = typeof meta.argsPreview === 'string' ? meta.argsPreview : '';
    return `${isError ? '错误 · ' : ''}${argsPreview}`;
  }
  if (span.type === 'context') {
    const count = meta.messageCount;
    const tools = meta.toolCount;
    return `pre-request · ${typeof count === 'number' ? count : '—'} 条消息 · ${typeof tools === 'number' ? tools : '—'} 个工具`;
  }
  if (span.type === 'compaction') {
    const reason = typeof meta.reason === 'string' ? meta.reason : '';
    return reason ? `reason=${reason}` : '';
  }
  if (span.type === 'retry') {
    const attempt = meta.attempt;
    const err = typeof meta.errorMessage === 'string' ? meta.errorMessage : '';
    return `${typeof attempt === 'number' ? `attempt ${attempt}` : ''}${err ? ` · ${err.slice(0, 80)}` : ''}`;
  }
  if (span.type === 'turn') {
    const stop = typeof meta.stopReason === 'string' ? meta.stopReason : '';
    return stop ? `stop=${stop}` : '';
  }
  return '';
}

export function eventSummary(event: { eventType: string; payload?: unknown }): string {
  const payload = event.payload;
  if (!payload || typeof payload !== 'object') return '';
  const p = payload as Record<string, unknown>;
  if (event.eventType === 'context.changed' && p.change === 'user_message') {
    return `用户消息：${String(p.preview ?? '')}`;
  }
  if (event.eventType === 'context.changed' && p.change === 'input-queued') {
    return `${String(p.kind ?? 'input')}：${String(p.preview ?? '')}`;
  }
  if (event.eventType === 'tool.started') {
    return `${String(p.toolName ?? '')} ${String(p.argsPreview ?? '')}`;
  }
  if (event.eventType === 'tool.completed' || event.eventType === 'tool.failed') {
    return `${String(p.toolName ?? '')} ${p.durationMs != null ? fmtMs(Number(p.durationMs)) : ''}${p.error ? ` · ${String(p.error)}` : ''}`;
  }
  if (event.eventType === 'llm.completed' || event.eventType === 'llm.failed') {
    const duration = typeof p.durationMs === 'number' ? fmtMs(p.durationMs) : '';
    const stop = p.stopReason ? `stop=${String(p.stopReason)}` : '';
    return [p.model ? String(p.model) : '', duration, stop].filter(Boolean).join(' · ');
  }
  if (event.eventType === 'llm.streaming') {
    const ttft = typeof p.ttftMs === 'number' ? fmtMs(p.ttftMs) : '—';
    return `TTFT ${ttft}`;
  }
  if (event.eventType === 'context.captured') {
    return `${String(p.messageCount ?? '—')} 条消息 · ${String(p.toolCount ?? '—')} 个工具`;
  }
  if (event.eventType === 'error.occurred') {
    return String(p.message ?? '');
  }
  if (p.change) return `change=${String(p.change)}`;
  const flat = JSON.stringify(payload);
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
}
