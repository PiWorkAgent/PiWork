/**
 * Deterministic Trace integrity checks ("链路自检").
 *
 * Pure function over a stored TraceDetail. No AI involved: these rules verify
 * that the recorded chain is structurally sound, internally consistent, and
 * that the raw HTTP capture (when present) agrees with the normalized records.
 */

import type {
  ObservabilitySpan,
  ObservabilityTraceDetail,
  TraceIntegrityIssue,
  TraceIntegritySummary,
} from '@pi/types';

function preview(value: unknown, max = 120): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function parseJsonSafe(text: string | null | undefined): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function usageTotalFromObject(value: unknown): number | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  const num = (field: unknown): number | undefined =>
    typeof field === 'number' && Number.isFinite(field) ? field : undefined;
  const direct =
    num(obj.total_tokens) ??
    num(obj.totalTokens) ??
    num(obj.total);
  if (direct !== undefined) return direct;
  const prompt = num(obj.prompt_tokens) ?? num(obj.input_tokens) ?? num(obj.inputTokens);
  const completion = num(obj.completion_tokens) ?? num(obj.output_tokens) ?? num(obj.outputTokens);
  if (prompt !== undefined || completion !== undefined) {
    const cacheRead =
      num((obj.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens) ??
      num(obj.cache_read_input_tokens) ??
      num(obj.cacheReadTokens) ??
      0;
    const cacheWrite =
      num(obj.cache_creation_input_tokens) ?? num(obj.cacheWriteTokens) ?? 0;
    // OpenAI's prompt_tokens already includes cached tokens; Anthropic-style
    // input_tokens excludes cache read/creation tokens.
    const isAnthropicStyle =
      obj.cache_read_input_tokens !== undefined || obj.cache_creation_input_tokens !== undefined;
    const totalPrompt = isAnthropicStyle ? (prompt ?? 0) + cacheRead + cacheWrite : (prompt ?? 0);
    return totalPrompt + (completion ?? 0);
  }
  return undefined;
}

/** Pull a usage total from a raw JSON response or an SSE stream of JSON chunks. */
export function usageTotalFromResponseBody(body: string | null | undefined): number | undefined {
  if (!body) return undefined;
  const direct = parseJsonSafe(body);
  if (direct) {
    const candidates: unknown[] = [
      direct,
      (direct as Record<string, unknown>).usage,
      (direct as Record<string, unknown>).message,
    ];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object') continue;
      const directTotal = usageTotalFromObject(candidate);
      if (directTotal !== undefined) return directTotal;
      const nested = (candidate as Record<string, unknown>).usage;
      const nestedTotal = usageTotalFromObject(nested);
      if (nestedTotal !== undefined) return nestedTotal;
    }
    return undefined;
  }
  // SSE: `data: {...}` lines. Usage is often split across chunks (Anthropic
  // message_start carries input_tokens, message_delta carries final
  // output_tokens), so merge the usage objects instead of taking the last one.
  let merged: Record<string, unknown> | undefined;
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    const parsed = parseJsonSafe(payload) as Record<string, unknown> | undefined;
    if (!parsed || typeof parsed !== 'object') continue;
    const usage = parsed.usage ?? (parsed.message as Record<string, unknown> | undefined)?.usage;
    if (!usage || typeof usage !== 'object') continue;
    merged = { ...(merged ?? {}), ...(usage as Record<string, unknown>) };
  }
  return usageTotalFromObject(merged);
}

function toolCallIdsOf(span: ObservabilitySpan): string[] {
  if (!Array.isArray(span.output)) return [];
  const ids: string[] = [];
  for (const block of span.output) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    const type = String(b.type ?? '');
    if (type !== 'toolCall' && type !== 'tool_call') continue;
    const id = b.id ?? b.toolCallId;
    if (typeof id === 'string' && id) ids.push(id);
  }
  return ids;
}

export function checkTraceIntegrity(detail: ObservabilityTraceDetail): TraceIntegritySummary {
  const issues: TraceIntegrityIssue[] = [];
  const push = (
    code: string,
    severity: TraceIntegrityIssue['severity'],
    message: string,
    spanId?: string,
  ): void => {
    if (issues.length >= 100) return;
    issues.push({ code, severity, message, ...(spanId ? { spanId } : {}) });
  };

  const trace = detail.trace;
  const spans = detail.spans ?? [];
  const tools = detail.toolExecutions ?? [];
  const snapshots = detail.contextSnapshots ?? [];
  const usageRecords = detail.usage ?? [];
  const byId = new Map(spans.map((span) => [span.spanId, span]));

  // ── Trace root ──
  const agentSpans = spans.filter((span) => span.type === 'agent');
  if (agentSpans.length === 0) {
    push('missing-agent-span', 'error', '缺少 agent 根 Span');
  } else if (agentSpans.length > 1) {
    push('multiple-agent-spans', 'warning', `存在 ${agentSpans.length} 个 agent Span`);
  }

  // ── Span tree ──
  for (const span of spans) {
    if (span.traceId !== trace.traceId) {
      push('span-trace-mismatch', 'error', `Span ${span.name} 的 traceId 与所属 Trace 不一致`, span.spanId);
    }
    if (typeof span.duration === 'number' && span.duration < 0) {
      push('negative-duration', 'error', `Span ${span.name} 的耗时为负数`, span.spanId);
    }
    if (typeof span.startTime === 'number' && span.startTime < trace.startTime - 500) {
      push(
        'span-before-trace-start',
        'warning',
        `Span ${span.name} 的开始时间早于 Trace 开始时间`,
        span.spanId,
      );
    }
    if (!span.parentSpanId) continue;
    const parent = byId.get(span.parentSpanId);
    if (!parent) {
      push(
        'broken-parent',
        'error',
        `Span ${span.name} 的父 Span ${span.parentSpanId} 不存在`,
        span.spanId,
      );
      continue;
    }
    if (parent.traceId !== span.traceId) {
      push('cross-trace-parent', 'error', `Span ${span.name} 的父 Span 属于其他 Trace`, span.spanId);
    }
    // Cycle guard.
    const seen = new Set<string>([span.spanId]);
    let cursor: ObservabilitySpan | undefined = parent;
    while (cursor?.parentSpanId) {
      if (seen.has(cursor.spanId)) {
        push('parent-cycle', 'error', `Span ${span.name} 的父子链存在环`, span.spanId);
        break;
      }
      seen.add(cursor.spanId);
      cursor = byId.get(cursor.parentSpanId);
    }
    if (
      typeof span.startTime === 'number' &&
      typeof parent.startTime === 'number' &&
      span.startTime < parent.startTime - 500
    ) {
      push(
        'child-before-parent',
        'warning',
        `Span ${span.name} 开始于父 Span ${parent.name} 之前`,
        span.spanId,
      );
    }
    if (
      typeof span.endTime === 'number' &&
      typeof parent.endTime === 'number' &&
      span.endTime > parent.endTime + 500
    ) {
      push(
        'child-after-parent-end',
        'warning',
        `Span ${span.name} 结束晚于父 Span ${parent.name}`,
        span.spanId,
      );
    }
  }

  // ── Finished traces must not keep running nodes ──
  if (trace.status !== 'running') {
    for (const span of spans) {
      if (span.status === 'running') {
        push('running-span-in-finished-trace', 'error', `Trace 已结束但 Span ${span.name} 仍为运行中`, span.spanId);
      }
    }
    for (const tool of tools) {
      if (tool.status === 'running') {
        push('running-tool-in-finished-trace', 'error', `Trace 已结束但工具 ${tool.toolName} 仍为运行中`, tool.spanId);
      }
    }
  }

  // ── Token / cost totals ──
  const tokenSums = {
    inputTokens: sum(usageRecords.map((item) => item.inputTokens ?? 0)),
    outputTokens: sum(usageRecords.map((item) => item.outputTokens ?? 0)),
    cacheReadTokens: sum(usageRecords.map((item) => item.cacheReadTokens ?? 0)),
    cacheWriteTokens: sum(usageRecords.map((item) => item.cacheWriteTokens ?? 0)),
    totalTokens: sum(usageRecords.map((item) => item.totalTokens ?? 0)),
  };
  const totalChecks: Array<[string, number | undefined, number, string]> = [
    ['totalInputTokens', trace.totalInputTokens, tokenSums.inputTokens, '输入 tokens'],
    ['totalOutputTokens', trace.totalOutputTokens, tokenSums.outputTokens, '输出 tokens'],
    ['totalCacheReadTokens', trace.totalCacheReadTokens, tokenSums.cacheReadTokens, '缓存读 tokens'],
    ['totalCacheWriteTokens', trace.totalCacheWriteTokens, tokenSums.cacheWriteTokens, '缓存写 tokens'],
    ['totalTokens', trace.totalTokens, tokenSums.totalTokens, '总 tokens'],
  ];
  for (const [code, recorded, computed, label] of totalChecks) {
    if (typeof recorded === 'number' && recorded !== computed) {
      push('token-total-mismatch', 'error', `${label}不一致：记录 ${recorded}，明细之和 ${computed}`);
    }
  }
  const knownCosts = usageRecords
    .map((item) => item.actualCost ?? item.estimatedCost)
    .filter((value): value is number => typeof value === 'number');
  const costSum = sum(knownCosts);
  if (typeof trace.totalCost === 'number' && Math.abs(trace.totalCost - costSum) > 1e-9) {
    push('cost-total-mismatch', 'warning', `总成本不一致：记录 ${trace.totalCost}，明细之和 ${costSum}`);
  }

  // ── LLM spans: context snapshot / usage / HTTP cross-checks ──
  let missingHttpCount = 0;
  for (const span of spans) {
    if (span.type !== 'llm') continue;
    const meta = span.metadata ?? {};
    const snapshotId = typeof meta.contextSnapshotId === 'string' ? meta.contextSnapshotId : undefined;
    const snapshot = snapshotId
      ? snapshots.find((item) => item.snapshotId === snapshotId)
      : undefined;
    if (snapshotId && !snapshot) {
      push('missing-context-snapshot', 'warning', `LLM 请求引用的上下文快照 ${snapshotId.slice(0, 8)} 不存在`, span.spanId);
    } else if (!snapshotId) {
      push('no-context-snapshot', 'warning', 'LLM 请求没有关联上下文快照', span.spanId);
    }
    const metaUsage = meta.usage as Record<string, unknown> | undefined;
    if (!metaUsage) {
      push('llm-usage-missing', 'warning', 'LLM 请求没有记录 token usage', span.spanId);
    }
    for (const callId of toolCallIdsOf(span)) {
      const matched =
        spans.some((item) => item.type === 'tool' && item.metadata?.toolCallId === callId) ||
        tools.some((item) => item.metadata?.toolCallId === callId);
      if (!matched) {
        push('tool-call-without-span', 'warning', `模型发起的工具调用 ${callId} 没有对应的 Tool Span`, span.spanId);
      }
    }

    const http = span.http;
    if (!http) {
      missingHttpCount += 1;
      continue;
    }
    if (http.attempts.length === 0) {
      if (http.capturedVia === 'fetch') {
        push('http-fetch-without-attempts', 'error', '标记为 fetch 捕获但没有 HTTP 记录', span.spanId);
      } else if (http.capturedVia === 'payload') {
        push('http-payload-fallback', 'warning', '未经过可拦截的 fetch，仅有 Provider payload/状态头', span.spanId);
      } else {
        push('http-capture-empty', 'warning', '没有捕获到原始 HTTP 数据', span.spanId);
      }
      continue;
    }
    const firstAttempt = http.attempts[0];
    const lastAttempt = http.attempts[http.attempts.length - 1];
    const requestBody = parseJsonSafe(firstAttempt.request.body) as Record<string, unknown> | undefined;
    if (requestBody && typeof requestBody.model === 'string' && typeof meta.model === 'string') {
      if (requestBody.model !== meta.model) {
        push(
          'http-model-mismatch',
          'warning',
          `HTTP 请求模型 ${requestBody.model} 与记录的 ${meta.model} 不一致`,
          span.spanId,
        );
      }
    }
    const api = typeof meta.api === 'string' ? meta.api : '';
    if (requestBody && snapshot && /openai/i.test(api)) {
      if (
        Array.isArray(requestBody.messages) &&
        Array.isArray(snapshot.messages) &&
        requestBody.messages.length !== snapshot.messages.length
      ) {
        push(
          'http-messages-mismatch',
          'warning',
          `HTTP 请求消息数 ${requestBody.messages.length} 与上下文快照 ${snapshot.messages.length} 不一致`,
          span.spanId,
        );
      }
      if (
        Array.isArray(requestBody.tools) &&
        Array.isArray(snapshot.tools) &&
        requestBody.tools.length !== snapshot.tools.length
      ) {
        push(
          'http-tools-mismatch',
          'warning',
          `HTTP 请求工具数 ${requestBody.tools.length} 与上下文快照 ${snapshot.tools.length} 不一致`,
          span.spanId,
        );
      }
    }
    for (let index = 0; index < http.attempts.length; index += 1) {
      const attempt = http.attempts[index];
      const response = attempt.response;
      if (!response || response.status === undefined) {
        if (!response?.error) {
          push('http-response-missing', 'warning', `HTTP 尝试 #${index + 1} 没有响应状态`, span.spanId);
        }
        continue;
      }
      // Earlier attempts may be 4xx/5xx followed by a successful retry; only
      // the final attempt determines whether the span should be failed.
      if (
        index === http.attempts.length - 1 &&
        response.status >= 400 &&
        span.status !== 'failed'
      ) {
        push(
          'http-status-mismatch',
          'warning',
          `HTTP 状态 ${response.status} 但 LLM Span 状态为 ${span.status}`,
          span.spanId,
        );
      } else if (response.status >= 400 && index < http.attempts.length - 1) {
        push(
          'http-retried-after-error',
          'warning',
          `HTTP 尝试 #${index + 1} 返回 ${response.status}，后续已重试`,
          span.spanId,
        );
      }
      if (attempt.request.bodyTruncated || response.bodyTruncated) {
        push('http-body-truncated', 'warning', '原始 HTTP 报文超过上限已被截断', span.spanId);
      }
    }
    const responseBody = lastAttempt.response?.body;
    if (responseBody && metaUsage && typeof metaUsage.totalTokens === 'number') {
      const httpTotal = usageTotalFromResponseBody(responseBody);
      if (httpTotal !== undefined && Math.abs(httpTotal - metaUsage.totalTokens) > 0) {
        push(
          'http-usage-mismatch',
          'warning',
          `HTTP 响应 usage 总计 ${httpTotal} 与记录的 ${metaUsage.totalTokens} 不一致`,
          span.spanId,
        );
      }
    }
  }
  if (missingHttpCount > 0) {
    push(
      'no-http-capture',
      'warning',
      `${missingHttpCount} 次 LLM 请求没有原始 HTTP 捕获数据（旧版本记录或未经过 fetch）`,
    );
  }
  if (trace.llmCalls > 0 && usageRecords.length === 0) {
    push('missing-usage-records', 'warning', 'Trace 有 LLM 调用但没有 usage 记录');
  }

  // ── Tool span / execution pairing ──
  for (const span of spans) {
    if (span.type !== 'tool') continue;
    const execution = tools.find((item) => item.spanId === span.spanId);
    if (!execution) {
      push('tool-span-without-execution', 'error', `工具 Span ${span.name} 没有对应的 ToolExecution 记录`, span.spanId);
    } else if (execution.status !== 'running' && span.status !== 'running' && execution.status !== span.status) {
      push(
        'tool-status-mismatch',
        'warning',
        `工具 ${span.name} 的 Span 状态 ${span.status} 与执行记录状态 ${execution.status} 不一致`,
        span.spanId,
      );
    }
  }
  for (const execution of tools) {
    if (!byId.has(execution.spanId)) {
      push('tool-execution-without-span', 'error', `工具执行 ${execution.toolName} 的 Span 不存在`, execution.spanId);
    }
    if (execution.status === 'failed' && !execution.error) {
      push('tool-error-missing', 'warning', `失败的工具调用 ${execution.toolName} 没有错误信息`, execution.spanId);
    }
  }

  const errorCount = issues.filter((item) => item.severity === 'error').length;
  const warningCount = issues.filter((item) => item.severity === 'warning').length;
  return {
    ok: errorCount === 0 && warningCount === 0,
    errorCount,
    warningCount,
    issues,
    checkedAt: Date.now(),
  };
}

export function summarizeIntegrity(issues: TraceIntegrityIssue[]): TraceIntegritySummary {
  const errorCount = issues.filter((item) => item.severity === 'error').length;
  const warningCount = issues.filter((item) => item.severity === 'warning').length;
  return {
    ok: errorCount === 0 && warningCount === 0,
    errorCount,
    warningCount,
    issues: issues.slice(0, 100),
    checkedAt: Date.now(),
  };
}

export { preview as integrityPreview };
