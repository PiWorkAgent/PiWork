/**
 * File-backed observability storage + query service (main process only).
 *
 * Layout under `<userData>/observability/`:
 *   settings.json
 *   traces/<traceId>.json
 *
 * Each trace is a self-contained JSON document (trace + spans + events +
 * context snapshots + tool executions + usage). Writes are debounced and
 * atomic (temp file + rename). On startup unfinished traces from a previous
 * process are repaired into `failed` so the UI never shows a permanently
 * "running" ghost.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_OBSERVABILITY_SETTINGS,
  type ContextSnapshot,
  type ObservabilityContextDiff,
  type ObservabilityContextSnapshotSummary,
  type ObservabilityEvaluation,
  type ObservabilityEvent,
  type ObservabilityEventQuery,
  type ObservabilityEventQueryResult,
  type ObservabilityLlmQueryResult,
  type ObservabilityLlmRecentCall,
  type ObservabilityModelStats,
  type ObservabilitySettings,
  type ObservabilitySpan,
  type ObservabilityTimelineBucket,
  type ObservabilityToolQueryResult,
  type ObservabilityToolStats,
  type ObservabilityTrace,
  type ObservabilityTraceDetail,
  type ObservabilityTraceListResult,
  type ObservabilityTraceQuery,
  type ObservabilityUsage,
  type ObservabilityUsageStats,
  type ToolExecution,
  type UsageRecord,
} from '@pi/types';
import { contentText, messageContentSummary, previewText } from './sanitize.js';
import { checkTraceIntegrity, summarizeIntegrity } from './integrity.js';

const TRACE_WRITE_DEBOUNCE_MS = 400;
const MAX_EVENTS_RETURNED = 2_000;

interface StatsFilter {
  sessionId?: string;
  from?: number;
  to?: number;
}

function sanitizeSettings(raw: unknown): ObservabilitySettings {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const num = (input: unknown, fallback: number, min: number, max: number): number =>
    typeof input === 'number' && Number.isFinite(input)
      ? Math.max(min, Math.min(max, Math.round(input)))
      : fallback;
  const bool = (input: unknown, fallback: boolean): boolean =>
    typeof input === 'boolean' ? input : fallback;
  return {
    enabled: bool(value.enabled, DEFAULT_OBSERVABILITY_SETTINGS.enabled),
    savePromptPayloads: bool(
      value.savePromptPayloads,
      DEFAULT_OBSERVABILITY_SETTINGS.savePromptPayloads,
    ),
    saveToolPayloads: bool(value.saveToolPayloads, DEFAULT_OBSERVABILITY_SETTINGS.saveToolPayloads),
    redactSecrets: bool(value.redactSecrets, DEFAULT_OBSERVABILITY_SETTINGS.redactSecrets),
    retentionDays: num(
      value.retentionDays,
      DEFAULT_OBSERVABILITY_SETTINGS.retentionDays,
      0,
      3650,
    ),
    maxTraces: num(value.maxTraces, DEFAULT_OBSERVABILITY_SETTINGS.maxTraces, 1, 10_000),
  };
}

function messageFingerprint(message: unknown): string {
  try {
    return JSON.stringify(message ?? null);
  } catch {
    return String(message);
  }
}

function toolNameOf(tool: unknown, index: number): string {
  if (tool && typeof tool === 'object') {
    const name = (tool as Record<string, unknown>).name;
    if (typeof name === 'string' && name) return name;
  }
  return `tool-${index}`;
}

function usageOfSpan(span: ObservabilitySpan): ObservabilityUsage | undefined {
  const usage = span.metadata?.usage;
  if (!usage || typeof usage !== 'object') return undefined;
  return usage as ObservabilityUsage;
}

function costOfUsage(usage: ObservabilityUsage | undefined): number {
  if (!usage) return 0;
  return usage.actualCost ?? usage.estimatedCost ?? 0;
}


function normalizeLoadedDetail(input: Partial<ObservabilityTraceDetail>): ObservabilityTraceDetail {
  const trace = input.trace as ObservabilityTrace;
  trace.totalInputTokens = Number.isFinite(trace.totalInputTokens) ? trace.totalInputTokens : 0;
  trace.totalOutputTokens = Number.isFinite(trace.totalOutputTokens) ? trace.totalOutputTokens : 0;
  trace.totalCacheReadTokens = Number.isFinite(trace.totalCacheReadTokens) ? trace.totalCacheReadTokens : 0;
  trace.totalCacheWriteTokens = Number.isFinite(trace.totalCacheWriteTokens) ? trace.totalCacheWriteTokens : 0;
  trace.totalTokens = Number.isFinite(trace.totalTokens) ? trace.totalTokens : 0;
  trace.errorCount = Number.isFinite(trace.errorCount) ? trace.errorCount : 0;
  trace.llmCalls = Number.isFinite(trace.llmCalls) ? trace.llmCalls : 0;
  trace.toolCalls = Number.isFinite(trace.toolCalls) ? trace.toolCalls : 0;
  return {
    trace,
    spans: Array.isArray(input.spans) ? input.spans : [],
    events: Array.isArray(input.events) ? input.events : [],
    contextSnapshots: Array.isArray(input.contextSnapshots) ? input.contextSnapshots : [],
    toolExecutions: Array.isArray(input.toolExecutions) ? input.toolExecutions : [],
    usage: Array.isArray(input.usage) ? input.usage : [],
  };
}

export class ObservabilityStore {
  private readonly root: string;
  private readonly tracesDir: string;
  private readonly settingsPath: string;
  private readonly traces = new Map<string, ObservabilityTraceDetail>();
  private readonly writeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly writeChains = new Map<string, Promise<void>>();
  private settings: ObservabilitySettings = { ...DEFAULT_OBSERVABILITY_SETTINGS };
  /** Bumped by clearAll so in-flight flushes from before the clear do not resurrect files. */
  private generation = 0;

  constructor(rootDir: string) {
    this.root = rootDir;
    this.tracesDir = path.join(rootDir, 'traces');
    this.settingsPath = path.join(rootDir, 'settings.json');
  }

  async init(): Promise<void> {
    await fs.mkdir(this.tracesDir, { recursive: true });
    try {
      const raw = JSON.parse(await fs.readFile(this.settingsPath, 'utf8'));
      this.settings = sanitizeSettings(raw);
    } catch {
      this.settings = { ...DEFAULT_OBSERVABILITY_SETTINGS };
    }
    let entries: string[] = [];
    try {
      entries = await fs.readdir(this.tracesDir);
    } catch {
      entries = [];
    }
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(this.tracesDir, name);
      try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<ObservabilityTraceDetail>;
        if (!parsed?.trace?.traceId || typeof parsed.trace.status !== 'string') continue;
        const normalized = normalizeLoadedDetail(parsed);
        this.traces.set(normalized.trace.traceId, normalized);
      } catch (error) {
        console.warn(
          '[observability] failed to load trace file',
          name,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    let recovered = 0;
    for (const detail of this.traces.values()) {
      if (detail.trace.status !== 'running') continue;
      recovered += 1;
      this.repairInterruptedTrace(detail);
    }
    if (recovered > 0) await this.flushAll();
    await this.prune();
  }

  private repairInterruptedTrace(detail: ObservabilityTraceDetail): void {
    const lastEvent = detail.events.reduce(
      (max, event) => (event.timestamp > max ? event.timestamp : max),
      detail.trace.startTime,
    );
    const endTime = Math.max(detail.trace.startTime, lastEvent || detail.trace.startTime);
    detail.trace.status = 'failed';
    detail.trace.endTime = endTime;
    detail.trace.duration = endTime - detail.trace.startTime;
    detail.trace.errorCount = Math.max(1, detail.trace.errorCount);
    detail.trace.metadata = {
      ...(detail.trace.metadata ?? {}),
      recoveredFromInterruption: true,
      recoveredAt: Date.now(),
    };
    for (const span of detail.spans) {
      if (span.status !== 'running') continue;
      span.status = 'failed';
      span.endTime = endTime;
      span.duration = Math.max(0, endTime - span.startTime);
      span.error = span.error ?? {
        type: 'Interrupted',
        message: 'The application exited before this operation completed.',
      };
    }
    for (const tool of detail.toolExecutions) {
      if (tool.status !== 'running') continue;
      tool.status = 'failed';
      tool.endTime = endTime;
      tool.duration = Math.max(0, endTime - tool.startTime);
      tool.error = { type: 'Interrupted', message: 'The application exited before this tool completed.' };
    }
    try {
      detail.events.push({
        eventId: `recovered-${detail.trace.traceId}`,
        traceId: detail.trace.traceId,
        sessionId: detail.trace.sessionId,
        sequence: detail.events.reduce((max, event) => Math.max(max, event.sequence), 0) + 1,
        eventType: 'error.occurred',
        timestamp: endTime,
        source: 'observability',
        payload: { type: 'interrupted', message: 'Application exited while the trace was running' },
      });
    } catch {
      /* best-effort */
    }
  }

  getSettings(): ObservabilitySettings {
    return { ...this.settings };
  }

  async updateSettings(patch: Partial<ObservabilitySettings>): Promise<ObservabilitySettings> {
    this.settings = sanitizeSettings({ ...this.settings, ...patch });
    await fs.mkdir(this.root, { recursive: true });
    await fs.writeFile(this.settingsPath, JSON.stringify(this.settings, null, 2), 'utf8');
    return this.getSettings();
  }

  saveTrace(detail: ObservabilityTraceDetail, immediate = false): void {
    this.traces.set(detail.trace.traceId, detail);
    const id = detail.trace.traceId;
    const existing = this.writeTimers.get(id);
    if (immediate) {
      if (existing) clearTimeout(existing);
      this.writeTimers.delete(id);
      void this.flushTrace(id);
      return;
    }
    // Throttle (not reset) while a write is already scheduled: a long stream
    // keeps touching the trace, and resetting the timer every chunk would
    // starve persistence until the stream ends. The flush reads the latest
    // in-memory detail when it fires.
    if (existing) return;
    const timer = setTimeout(() => {
      this.writeTimers.delete(id);
      void this.flushTrace(id);
    }, TRACE_WRITE_DEBOUNCE_MS);
    timer.unref?.();
    this.writeTimers.set(id, timer);
  }

  async flushTrace(traceId: string): Promise<void> {
    if (!this.traces.has(traceId)) return;
    const generation = this.generation;
    const previous = this.writeChains.get(traceId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        // A clear / delete between scheduling and execution must not write
        // stale data back to disk.
        if (generation !== this.generation) return;
        const detail = this.traces.get(traceId);
        if (!detail) return;
        await fs.mkdir(this.tracesDir, { recursive: true });
        if (generation !== this.generation || !this.traces.has(traceId)) return;
        const file = path.join(this.tracesDir, `${traceId}.json`);
        const temp = `${file}.tmp`;
        const payload = JSON.stringify(detail);
        await fs.writeFile(temp, payload, 'utf8');
        if (generation !== this.generation || !this.traces.has(traceId)) {
          await fs.rm(temp, { force: true }).catch(() => undefined);
          return;
        }
        await fs.rename(temp, file);
      })
      .catch((error) => {
        console.warn(
          '[observability] failed to persist trace',
          traceId,
          error instanceof Error ? error.message : String(error),
        );
      });
    this.writeChains.set(traceId, next);
    await next;
  }

  async flushAll(): Promise<void> {
    for (const timer of this.writeTimers.values()) clearTimeout(timer);
    this.writeTimers.clear();
    await Promise.all([...this.traces.keys()].map((id) => this.flushTrace(id)));
  }

  async removeTrace(traceId: string): Promise<void> {
    const timer = this.writeTimers.get(traceId);
    if (timer) {
      clearTimeout(timer);
      this.writeTimers.delete(traceId);
    }
    this.traces.delete(traceId);
    const chain = this.writeChains.get(traceId);
    if (chain) await chain.catch(() => undefined);
    this.writeChains.delete(traceId);
    try {
      await fs.rm(path.join(this.tracesDir, `${traceId}.json`), { force: true });
    } catch {
      /* best-effort */
    }
  }

  async clearAll(): Promise<number> {
    this.generation += 1;
    for (const timer of this.writeTimers.values()) clearTimeout(timer);
    this.writeTimers.clear();
    const chains = [...this.writeChains.values()];
    await Promise.all(chains.map((chain) => chain.catch(() => undefined)));
    this.writeChains.clear();
    const count = this.traces.size;
    this.traces.clear();
    await fs.rm(this.tracesDir, { recursive: true, force: true });
    await fs.mkdir(this.tracesDir, { recursive: true });
    return count;
  }

  async prune(now = Date.now()): Promise<void> {
    const retentionMs = this.settings.retentionDays > 0 ? this.settings.retentionDays * 86_400_000 : 0;
    const finished = [...this.traces.values()]
      .filter((detail) => detail.trace.status !== 'running')
      .sort((a, b) => b.trace.startTime - a.trace.startTime);
    const keep: ObservabilityTraceDetail[] = [];
    const remove: string[] = [];
    finished.forEach((detail, index) => {
      const expired = retentionMs > 0 && now - detail.trace.startTime > retentionMs;
      if (expired || index >= this.settings.maxTraces) remove.push(detail.trace.traceId);
      else keep.push(detail);
    });
    for (const id of remove) await this.removeTrace(id);
  }

  private ensureIntegrity(detail: ObservabilityTraceDetail): void {
    if (!detail.trace.integrity) {
      detail.trace.integrity = checkTraceIntegrity(detail);
    }
  }

  getTraceDetail(traceId: string): ObservabilityTraceDetail | undefined {
    const detail = this.traces.get(traceId);
    if (detail) this.ensureIntegrity(detail);
    return detail;
  }

  listTraces(query: ObservabilityTraceQuery = {}): ObservabilityTraceListResult {
    const limit = Math.max(1, Math.min(500, query.limit ?? 50));
    const offset = Math.max(0, query.offset ?? 0);
    const search = query.search?.trim().toLowerCase();
    for (const detail of this.traces.values()) this.ensureIntegrity(detail);
    let list = [...this.traces.values()].map((detail) => detail.trace);
    if (query.sessionId) list = list.filter((trace) => trace.sessionId === query.sessionId);
    if (query.status) list = list.filter((trace) => trace.status === query.status);
    if (query.from !== undefined) list = list.filter((trace) => trace.startTime >= query.from!);
    if (query.to !== undefined) list = list.filter((trace) => trace.startTime <= query.to!);
    if (search) {
      list = list.filter((trace) => {
        const haystack = [
          trace.traceId,
          trace.sessionId,
          trace.title,
          trace.model,
          trace.provider,
          previewText(trace.input, 200),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(search);
      });
    }
    const sort = query.sort ?? 'newest';
    list.sort((a, b) => {
      if (sort === 'oldest') return a.startTime - b.startTime;
      if (sort === 'duration') return (b.duration ?? 0) - (a.duration ?? 0);
      if (sort === 'tokens') return b.totalTokens - a.totalTokens;
      return b.startTime - a.startTime;
    });
    const total = list.length;
    return { traces: list.slice(offset, offset + limit), total, limit, offset };
  }

  getTraceSpans(traceId: string): ObservabilitySpan[] {
    return this.traces.get(traceId)?.spans ?? [];
  }

  getTraceEvents(traceId: string): ObservabilityEvent[] {
    return this.traces.get(traceId)?.events ?? [];
  }

  searchEvents(query: ObservabilityEventQuery = {}): ObservabilityEventQueryResult {
    const limit = Math.max(1, Math.min(1_000, query.limit ?? 200));
    const offset = Math.max(0, query.offset ?? 0);
    const search = query.search?.trim().toLowerCase();
    const results: ObservabilityEvent[] = [];
    const details = query.traceId
      ? [this.traces.get(query.traceId)].filter(Boolean)
      : [...this.traces.values()];
    for (const detail of details) {
      if (!detail) continue;
      if (query.sessionId && detail.trace.sessionId !== query.sessionId) continue;
      for (const event of detail.events) {
        if (query.eventType && event.eventType !== query.eventType) continue;
        if (query.from !== undefined && event.timestamp < query.from) continue;
        if (query.to !== undefined && event.timestamp > query.to) continue;
        if (search) {
          const haystack = `${event.eventType} ${previewText(event.payload, 400)}`.toLowerCase();
          if (!haystack.includes(search)) continue;
        }
        results.push(event);
      }
    }
    results.sort((a, b) => a.timestamp - b.timestamp || a.sequence - b.sequence);
    const total = results.length;
    return {
      events: results.slice(offset, offset + Math.min(limit, MAX_EVENTS_RETURNED)),
      total,
      limit,
      offset,
    };
  }

  getContextSnapshots(traceId: string): ObservabilityContextSnapshotSummary[] {
    const detail = this.traces.get(traceId);
    if (!detail) return [];
    return detail.contextSnapshots.map((snapshot) => ({
      snapshotId: snapshot.snapshotId,
      traceId: snapshot.traceId,
      spanId: snapshot.spanId,
      timestamp: snapshot.timestamp,
      provider: snapshot.provider,
      model: snapshot.model,
      captureLevel: snapshot.captureLevel,
      source: snapshot.source,
      messageCount: snapshot.messages.length,
      toolCount: snapshot.tools.length,
      estimatedTokenCount: snapshot.estimatedTokenCount,
      systemPromptPreview: snapshot.systemPrompt ? previewText(snapshot.systemPrompt, 160) : undefined,
    }));
  }

  getContextSnapshotDetail(snapshotId: string): ContextSnapshot | undefined {
    for (const detail of this.traces.values()) {
      const found = detail.contextSnapshots.find((snapshot) => snapshot.snapshotId === snapshotId);
      if (found) return found;
    }
    return undefined;
  }

  getContextDiff(input: {
    traceId?: string;
    fromSnapshotId?: string;
    toSnapshotId: string;
    sessionWide?: boolean;
  }): ObservabilityContextDiff | undefined {
    const to = this.getContextSnapshotDetail(input.toSnapshotId);
    if (!to) return undefined;
    let ordered: ContextSnapshot[];
    if (input.sessionWide) {
      // Session-wide diff: previous snapshot across the conversation, in
      // chronological (trace start → snapshot timestamp) order.
      const sessionDetails = [...this.traces.values()]
        .filter((detail) => detail.trace.sessionId === to.sessionId)
        .sort((a, b) => a.trace.startTime - b.trace.startTime);
      ordered = sessionDetails.flatMap((detail) =>
        [...detail.contextSnapshots].sort((a, b) => a.timestamp - b.timestamp),
      );
    } else {
      const traceId = input.traceId ?? to.traceId;
      const detail = this.traces.get(traceId);
      if (!detail) return undefined;
      ordered = [...detail.contextSnapshots].sort((a, b) => a.timestamp - b.timestamp);
    }
    let from: ContextSnapshot | undefined;
    if (input.fromSnapshotId) {
      from = ordered.find((s) => s.snapshotId === input.fromSnapshotId);
    } else {
      const index = ordered.findIndex((s) => s.snapshotId === to.snapshotId);
      if (index > 0) from = ordered[index - 1];
    }
    if (!from) return undefined;
    return computeContextDiff(from, to);
  }

  /**
   * Merge the recent traces of one session into a single chronological
   * trajectory. Each trace keeps its own identity (spans/events carry their
   * traceId); statistics stay per-trace in storage.
   */
  getSessionTrajectory(
    sessionId: string,
    limit = 100,
  ):
    | {
        sessionId: string;
        traces: ObservabilityTrace[];
        truncated: boolean;
        detail: ObservabilityTraceDetail;
      }
    | undefined {
    const clamped = Math.max(1, Math.min(500, Math.round(limit)));
    const total = this.listTraces({ sessionId, limit: 1, offset: 0 }).total;
    if (total === 0) return undefined;
    const summaries = this.listTraces({ sessionId, limit: clamped, offset: 0, sort: 'newest' }).traces;
    const oldestFirst = [...summaries].reverse();
    const details = oldestFirst
      .map((trace) => this.traces.get(trace.traceId))
      .filter((detail): detail is ObservabilityTraceDetail => detail !== undefined);
    const traceIndex = new Map(details.map((detail, index) => [detail.trace.traceId, index]));
    const spans = details
      .flatMap((detail) => detail.spans)
      .sort((a, b) => a.startTime - b.startTime);
    const events = details
      .flatMap((detail) => detail.events)
      .sort(
        (a, b) =>
          a.timestamp - b.timestamp ||
          (traceIndex.get(a.traceId) ?? 0) - (traceIndex.get(b.traceId) ?? 0) ||
          a.sequence - b.sequence,
      );
    const contextSnapshots = details
      .flatMap((detail) => detail.contextSnapshots)
      .sort((a, b) => a.timestamp - b.timestamp);
    const toolExecutions = details
      .flatMap((detail) => detail.toolExecutions)
      .sort((a, b) => a.startTime - b.startTime);
    const usage = details
      .flatMap((detail) => detail.usage)
      .sort((a, b) => a.timestamp - b.timestamp);
    const combinedTrace = combineTraceSummaries(oldestFirst, sessionId);
    return {
      sessionId,
      traces: summaries,
      truncated: total > clamped,
      detail: {
        trace: combinedTrace,
        spans,
        events,
        contextSnapshots,
        toolExecutions,
        usage,
      },
    };
  }

  findSpanByHttpRequestId(
    requestId: string,
  ): { detail: ObservabilityTraceDetail; span: ObservabilitySpan } | undefined {
    for (const detail of this.traces.values()) {
      const span = detail.spans.find((item) => item.metadata?.httpRequestId === requestId);
      if (span) return { detail, span };
    }
    return undefined;
  }

  getToolExecutionDetail(toolExecutionId: string): ToolExecution | undefined {
    for (const detail of this.traces.values()) {
      const found = detail.toolExecutions.find((tool) => tool.toolExecutionId === toolExecutionId);
      if (found) return found;
    }
    return undefined;
  }

  updateTraceEvaluation(
    traceId: string,
    evaluation: ObservabilityEvaluation | undefined,
  ): ObservabilityTraceDetail | undefined {
    const detail = this.traces.get(traceId);
    if (!detail) return undefined;
    detail.trace.evaluation = evaluation;
    this.ensureIntegrity(detail);
    this.saveTrace(detail, true);
    return detail;
  }

  exportTrace(traceId: string): string | undefined {
    const detail = this.traces.get(traceId);
    if (!detail) return undefined;
    return JSON.stringify(detail, null, 2);
  }

  private detailsInFilter(filter: StatsFilter = {}): ObservabilityTraceDetail[] {
    return [...this.traces.values()].filter((detail) => {
      if (filter.sessionId && detail.trace.sessionId !== filter.sessionId) return false;
      if (filter.from !== undefined && detail.trace.startTime < filter.from) return false;
      if (filter.to !== undefined && detail.trace.startTime > filter.to) return false;
      return true;
    });
  }

  private aggregateModelStats(details: ObservabilityTraceDetail[]): ObservabilityModelStats[] {
    const map = new Map<string, ObservabilityModelStats>();
    const ensure = (
      provider: string,
      model: string,
    ): ObservabilityModelStats => {
      const key = `${provider}::${model}`;
      let stat = map.get(key);
      if (!stat) {
        stat = {
          provider,
          model,
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          cost: 0,
          avgLatencyMs: 0,
          maxLatencyMs: 0,
          ttftSamples: 0,
          errors: 0,
          retries: 0,
        };
        map.set(key, stat);
      }
      return stat;
    };
    for (const detail of details) {
      let latencySum = 0;
      let latencyCount = 0;
      let ttftSum = 0;
      for (const span of detail.spans) {
        if (span.type === 'llm') {
          const provider = String(span.metadata?.provider ?? detail.trace.provider ?? 'unknown');
          const model = String(span.metadata?.model ?? detail.trace.model ?? 'unknown');
          const stat = ensure(provider, model);
          stat.calls += 1;
          const usage = usageOfSpan(span);
          if (usage) {
            stat.inputTokens += usage.inputTokens;
            stat.outputTokens += usage.outputTokens;
            stat.cacheReadTokens += usage.cacheReadTokens;
            stat.cacheWriteTokens += usage.cacheWriteTokens;
            stat.totalTokens += usage.totalTokens;
            stat.cost += costOfUsage(usage);
          }
          if (typeof span.duration === 'number') {
            latencySum += span.duration;
            latencyCount += 1;
            stat.maxLatencyMs = Math.max(stat.maxLatencyMs, span.duration);
          }
          const ttft = span.metadata?.ttftMs;
          if (typeof ttft === 'number') {
            stat.ttftSamples += 1;
            ttftSum += ttft;
          }
          if (span.status === 'failed') stat.errors += 1;
        } else if (span.type === 'retry') {
          const provider = String(span.metadata?.provider ?? detail.trace.provider ?? 'unknown');
          const model = String(span.metadata?.model ?? detail.trace.model ?? 'unknown');
          ensure(provider, model).retries += 1;
        }
      }
      // latency/ttft are filled per detail above; aggregate them cleanly by
      // recomputing from all LLM spans in a second pass below.
      void latencySum;
      void latencyCount;
      void ttftSum;
    }
    // Recompute latencies across the filtered set (simple, exact; span counts
    // are small and this keeps the accumulator above readable).
    const latencies = new Map<string, { sum: number; count: number; ttftSum: number }>();
    for (const detail of details) {
      for (const span of detail.spans) {
        if (span.type !== 'llm') continue;
        const provider = String(span.metadata?.provider ?? detail.trace.provider ?? 'unknown');
        const model = String(span.metadata?.model ?? detail.trace.model ?? 'unknown');
        const key = `${provider}::${model}`;
        const acc = latencies.get(key) ?? { sum: 0, count: 0, ttftSum: 0 };
        if (typeof span.duration === 'number') {
          acc.sum += span.duration;
          acc.count += 1;
        }
        const ttft = span.metadata?.ttftMs;
        if (typeof ttft === 'number') acc.ttftSum += ttft;
        latencies.set(key, acc);
      }
    }
    for (const [key, stat] of map) {
      const acc = latencies.get(key);
      if (acc && acc.count > 0) stat.avgLatencyMs = acc.sum / acc.count;
      if (stat.ttftSamples > 0 && acc) stat.avgTtftMs = acc.ttftSum / stat.ttftSamples;
    }
    return [...map.values()].sort((a, b) => b.calls - a.calls || b.totalTokens - a.totalTokens);
  }

  private aggregateToolStats(details: ObservabilityTraceDetail[]): ObservabilityToolStats[] {
    const map = new Map<string, ObservabilityToolStats>();
    for (const detail of details) {
      for (const tool of detail.toolExecutions) {
        let stat = map.get(tool.toolName);
        if (!stat) {
          stat = {
            toolName: tool.toolName,
            calls: 0,
            errors: 0,
            avgDurationMs: 0,
            maxDurationMs: 0,
            totalDurationMs: 0,
          };
          map.set(tool.toolName, stat);
        }
        stat.calls += 1;
        if (tool.status === 'failed') stat.errors += 1;
        if (typeof tool.duration === 'number') {
          stat.totalDurationMs += tool.duration;
          stat.maxDurationMs = Math.max(stat.maxDurationMs, tool.duration);
        }
        const est = tool.metadata?.outputTokensEst;
        if (typeof est === 'number' && Number.isFinite(est)) {
          stat.totalOutputTokensEst = (stat.totalOutputTokensEst ?? 0) + est;
        }
        if (tool.metadata?.truncated === true) {
          stat.truncatedCalls = (stat.truncatedCalls ?? 0) + 1;
        }
      }
    }
    for (const stat of map.values()) {
      stat.avgDurationMs = stat.calls > 0 ? stat.totalDurationMs / stat.calls : 0;
    }
    return [...map.values()].sort(
      (a, b) => b.totalDurationMs - a.totalDurationMs || b.calls - a.calls,
    );
  }

  getUsageStats(filter: StatsFilter = {}): ObservabilityUsageStats {
    const details = this.detailsInFilter(filter);
    for (const detail of details) this.ensureIntegrity(detail);
    const quality: ObservabilityUsageStats['quality'] = {
      aiEvaluated: 0,
      avgAiScore: undefined,
      humanUp: 0,
      humanDown: 0,
      integrityPassed: 0,
      integrityWarnings: 0,
      integrityErrors: 0,
    };
    let aiScoreSum = 0;
    for (const detail of details) {
      const integrity = detail.trace.integrity;
      if (!integrity) continue;
      if (integrity.errorCount > 0) quality.integrityErrors += 1;
      else if (integrity.warningCount > 0) quality.integrityWarnings += 1;
      else quality.integrityPassed += 1;
      const evaluation = detail.trace.evaluation;
      if (
        evaluation?.ai?.status === 'completed' &&
        typeof evaluation.ai.overallScore === 'number'
      ) {
        quality.aiEvaluated += 1;
        aiScoreSum += evaluation.ai.overallScore;
      }
      if (evaluation?.human?.rating === 'up') quality.humanUp += 1;
      else if (evaluation?.human?.rating === 'down') quality.humanDown += 1;
    }
    if (quality.aiEvaluated > 0) quality.avgAiScore = aiScoreSum / quality.aiEvaluated;
    const totals: ObservabilityUsageStats['totals'] = {
      traces: details.length,
      completed: 0,
      failed: 0,
      running: 0,
      cancelled: 0,
      llmCalls: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      toolOutputTokensEst: 0,
      cost: 0,
      avgDurationMs: 0,
      errorRate: 0,
    };
    let durationSum = 0;
    let durationCount = 0;
    let errorTraces = 0;
    const buckets = new Map<string, ObservabilityTimelineBucket>();
    for (const detail of details) {
      const trace = detail.trace;
      totals[trace.status] += 1;
      totals.llmCalls += trace.llmCalls;
      totals.toolCalls += trace.toolCalls;
      totals.inputTokens += trace.totalInputTokens;
      totals.outputTokens += trace.totalOutputTokens;
      totals.cacheReadTokens += trace.totalCacheReadTokens;
      totals.cacheWriteTokens += trace.totalCacheWriteTokens;
      totals.totalTokens += trace.totalTokens;
      totals.toolOutputTokensEst =
        (totals.toolOutputTokensEst ?? 0) + (trace.toolOutputTokensEst ?? 0);
      totals.cost += trace.totalCost ?? 0;
      if (typeof trace.duration === 'number') {
        durationSum += trace.duration;
        durationCount += 1;
      }
      if (trace.status === 'failed' || trace.errorCount > 0) errorTraces += 1;
      const date = new Date(trace.startTime).toISOString().slice(0, 10);
      const bucket = buckets.get(date) ?? { date, traces: 0, tokens: 0, cost: 0, errors: 0 };
      bucket.traces += 1;
      bucket.tokens += trace.totalTokens;
      bucket.cost += trace.totalCost ?? 0;
      if (trace.status === 'failed') bucket.errors += 1;
      buckets.set(date, bucket);
    }
    totals.avgDurationMs = durationCount > 0 ? durationSum / durationCount : 0;
    totals.errorRate = details.length > 0 ? errorTraces / details.length : 0;
    return {
      quality,
      totals,
      byModel: this.aggregateModelStats(details),
      byTool: this.aggregateToolStats(details),
      buckets: [...buckets.values()].sort((a, b) => a.date.localeCompare(b.date)),
    };
  }

  getToolQuery(
    query: StatsFilter & { search?: string; limit?: number; onlyBrowser?: boolean } = {},
  ): ObservabilityToolQueryResult {
    const details = this.detailsInFilter(query);
    const search = query.search?.trim().toLowerCase();
    const matchesTool = (toolName: string): boolean => {
      if (query.onlyBrowser && !toolName.startsWith('browser_')) return false;
      if (search && !toolName.toLowerCase().includes(search)) return false;
      return true;
    };
    const executions: Array<{ execution: ToolExecution; trace: ObservabilityTrace }> = [];
    for (const detail of details) {
      for (const tool of detail.toolExecutions) {
        if (!matchesTool(tool.toolName)) continue;
        executions.push({ execution: tool, trace: detail.trace });
      }
    }
    const stats = this.aggregateToolStats(details).filter((stat) => matchesTool(stat.toolName));
    const slowest = [...executions]
      .sort((a, b) => (b.execution.duration ?? 0) - (a.execution.duration ?? 0))
      .slice(0, 10)
      .map((item) => item.execution);
    const recent = [...executions]
      .sort((a, b) => b.execution.startTime - a.execution.startTime)
      .slice(0, Math.max(1, Math.min(100, query.limit ?? 30)))
      .map((item) => item.execution);
    return { stats, slowest, recent, total: executions.length };
  }

  getLlmQuery(
    query: StatsFilter & { search?: string; limit?: number } = {},
  ): ObservabilityLlmQueryResult {
    const details = this.detailsInFilter(query);
    const search = query.search?.trim().toLowerCase();
    const stats = this.aggregateModelStats(details).filter((stat) => {
      if (!search) return true;
      return `${stat.provider} ${stat.model}`.toLowerCase().includes(search);
    });
    const recent: ObservabilityLlmQueryResult['recent'] = [];
    for (const detail of details) {
      for (const span of detail.spans) {
        if (span.type !== 'llm') continue;
        const provider = String(span.metadata?.provider ?? detail.trace.provider ?? '');
        const model = String(span.metadata?.model ?? detail.trace.model ?? '');
        if (search && !`${provider} ${model}`.toLowerCase().includes(search)) continue;
        const meta = span.metadata ?? {};
        const numOrUndef = (value: unknown): number | undefined =>
          typeof value === 'number' && Number.isFinite(value) ? value : undefined;
        const strOrUndef = (value: unknown): string | undefined =>
          typeof value === 'string' && value ? value : undefined;
        recent.push({
          spanId: span.spanId,
          traceId: span.traceId,
          sessionId: span.sessionId,
          traceTitle: detail.trace.title,
          traceStatus: detail.trace.status,
          sessionTitle: detail.trace.title,
          model: model || undefined,
          provider: provider || undefined,
          api: strOrUndef(meta.api),
          thinkingLevel: strOrUndef(meta.thinkingLevel),
          status: span.status,
          startTime: span.startTime,
          duration: span.duration,
          ttftMs: numOrUndef(meta.ttftMs),
          decodeMs: numOrUndef(meta.decodeMs),
          stopReason: strOrUndef(meta.stopReason),
          rawStopReason: strOrUndef(meta.rawStopReason),
          responseId: strOrUndef(meta.responseId),
          turnIndex: numOrUndef(meta.turnIndex),
          errorMessage: strOrUndef(meta.errorMessage) ?? span.error?.message,
          error: span.error,
          diagnostics: meta.diagnostics,
          contextSnapshotId: strOrUndef(meta.contextSnapshotId),
          textChars: numOrUndef(meta.textChars),
          thinkingChars: numOrUndef(meta.thinkingChars),
          toolCalls: numOrUndef(meta.toolCalls),
          blocks: Array.isArray(meta.blocks)
            ? (meta.blocks as ObservabilityLlmRecentCall['blocks'])
            : undefined,
          outputPreview: span.output !== undefined ? previewText(span.output, 180) : undefined,
          usage: usageOfSpan(span),
          httpStatus:
            span.http?.attempts[span.http.attempts.length - 1]?.response?.status ??
            span.http?.response?.status,
          httpUrl:
            span.http?.attempts[span.http.attempts.length - 1]?.request.url ??
            span.http?.attempts[0]?.request.url,
          httpDurationMs:
            span.http?.attempts[span.http.attempts.length - 1]?.response?.durationMs,
          httpCapturedVia: span.http?.capturedVia,
          httpAttempts: span.http?.attempts.length,
        });
      }
    }
    recent.sort((a, b) => b.startTime - a.startTime);
    return {
      stats,
      recent: recent.slice(0, Math.max(1, Math.min(100, query.limit ?? 30))),
      total: recent.length,
    };
  }
}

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

export function combineTraceSummaries(
  tracesOldestFirst: ObservabilityTrace[],
  sessionId: string,
): ObservabilityTrace {
  const traces = tracesOldestFirst;
  const anyRunning = traces.some((trace) => trace.status === 'running');
  const allFailed = traces.length > 0 && traces.every((trace) => trace.status === 'failed');
  const allCancelled = traces.length > 0 && traces.every((trace) => trace.status === 'cancelled');
  const status = anyRunning
    ? 'running'
    : allFailed
      ? 'failed'
      : allCancelled
        ? 'cancelled'
        : 'completed';
  const startTime = traces.length ? Math.min(...traces.map((trace) => trace.startTime)) : Date.now();
  const allFinished = traces.length > 0 && traces.every((trace) => trace.endTime !== undefined);
  const endTime = allFinished ? Math.max(...traces.map((trace) => trace.endTime ?? trace.startTime)) : undefined;
  const providers = new Set(traces.map((trace) => trace.provider).filter(Boolean));
  const models = new Set(traces.map((trace) => trace.model).filter(Boolean));
  const knownDurations = traces
    .map((trace) => trace.duration ?? (trace.endTime !== undefined ? trace.endTime - trace.startTime : undefined))
    .filter((value): value is number => typeof value === 'number');
  const anyCost = traces.some((trace) => trace.totalCost !== undefined);
  const lastOutput = [...traces].reverse().find((trace) => trace.output !== undefined)?.output;
  const totalCost = anyCost
    ? traces.reduce((sum, trace) => sum + (trace.totalCost ?? 0), 0)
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
    totalCost,
    costSource: combineCostSource(traces),
    errorCount: traces.reduce((sum, trace) => sum + trace.errorCount, 0),
    llmCalls: traces.reduce((sum, trace) => sum + trace.llmCalls, 0),
    toolCalls: traces.reduce((sum, trace) => sum + trace.toolCalls, 0),
    integrity: traces.some((trace) => trace.integrity)
      ? summarizeIntegrity(traces.flatMap((trace) => trace.integrity?.issues ?? []))
      : undefined,
    metadata: {
      sessionWide: true,
      traceIds: traces.map((trace) => trace.traceId),
      traceCount: traces.length,
    },
  };
}

export function computeContextDiff(
  from: ContextSnapshot,
  to: ContextSnapshot,
): ObservabilityContextDiff {
  const fromMessages = Array.isArray(from.messages) ? from.messages : [];
  const toMessages = Array.isArray(to.messages) ? to.messages : [];
  const fromRemaining = new Map<string, number>();
  for (const message of fromMessages) {
    const fp = messageFingerprint(message);
    fromRemaining.set(fp, (fromRemaining.get(fp) ?? 0) + 1);
  }
  const addedMessages: ObservabilityContextDiff['addedMessages'] = [];
  toMessages.forEach((message, index) => {
    const fp = messageFingerprint(message);
    const remaining = fromRemaining.get(fp) ?? 0;
    if (remaining > 0) {
      fromRemaining.set(fp, remaining - 1);
      return;
    }
    const summary = messageContentSummary(message);
    addedMessages.push({ index, role: summary.role, preview: summary.preview });
  });
  const toRemaining = new Map<string, number>();
  for (const message of toMessages) {
    const fp = messageFingerprint(message);
    toRemaining.set(fp, (toRemaining.get(fp) ?? 0) + 1);
  }
  const removedMessages: ObservabilityContextDiff['removedMessages'] = [];
  fromMessages.forEach((message, index) => {
    const fp = messageFingerprint(message);
    const remaining = toRemaining.get(fp) ?? 0;
    if (remaining > 0) {
      toRemaining.set(fp, remaining - 1);
      return;
    }
    const summary = messageContentSummary(message);
    removedMessages.push({ index, role: summary.role, preview: summary.preview });
  });
  const fromTools = new Set((from.tools ?? []).map((tool, index) => toolNameOf(tool, index)));
  const toTools = new Set((to.tools ?? []).map((tool, index) => toolNameOf(tool, index)));
  return {
    fromSnapshotId: from.snapshotId,
    toSnapshotId: to.snapshotId,
    systemPromptChanged: (from.systemPrompt ?? '') !== (to.systemPrompt ?? ''),
    addedMessages,
    removedMessages,
    toolsAdded: [...toTools].filter((name) => !fromTools.has(name)),
    toolsRemoved: [...fromTools].filter((name) => !toTools.has(name)),
    messageCountFrom: fromMessages.length,
    messageCountTo: toMessages.length,
  };
}

/** Helper used by tests/diagnostics. */
export function summarizeSnapshot(snapshot: ContextSnapshot): string {
  return `${snapshot.captureLevel} · ${snapshot.messages.length} messages · ${contentText(snapshot.systemPrompt).length} prompt chars`;
}
