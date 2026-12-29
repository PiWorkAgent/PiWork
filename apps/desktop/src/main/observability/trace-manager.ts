/**
 * TraceManager — maps the pi AgentSession event stream onto the normalized
 * observability model (Trace / Span / Event / ContextSnapshot /
 * ToolExecution / UsageRecord).
 *
 * Rules:
 * - The runtime only emits events; this file owns all aggregation.
 * - Failures in monitoring are contained: the host wraps hooks, and this
 *   class also catches around its own event handling.
 * - Nothing is fabricated: missing timing stays undefined, provider-reported
 *   cost and catalog-estimated cost are kept in separate fields, and context
 *   snapshots are captured from the session's resolved context (labelled
 *   `pre-request`, never `actual-request`).
 */

import { randomUUID } from 'node:crypto';
import type {
  ContextSnapshot,
  ObservabilityEvent,
  ObservabilityEventType,
  ObservabilityHttpAttempt,
  ObservabilityHttpCapture,
  ObservabilityHttpRequest,
  ObservabilityHttpResponse,
  ObservabilitySettings,
  ObservabilitySpan,
  ObservabilityTrace,
  ObservabilityTraceDetail,
  ObservabilityUsage,
  SpanStatus,
  SpanType,
  ToolExecution,
  TraceStatus,
  UsageRecord,
} from '@pi/types';
import type {
  CapturedContextSnapshot,
  ModelRequestStartInfo,
  PromptSubmittedInfo,
  RunSettledInfo,
  SessionEventInfo,
} from '@pi/sdk-wrapper/adapters';
import { redactText } from './redact.js';
import { checkTraceIntegrity } from './integrity.js';
import type { ObservabilityStore } from './store.js';
import {
  contentChars,
  contentText,
  messageContentSummary,
  previewText,
  sanitizeValue,
} from './sanitize.js';
import { estimateContentOutput } from './tokens.js';

/** A tool result's telemetry, whitelisted from `details` (see types). */
interface ExtractedToolTelemetry {
  browser?: Record<string, unknown>;
  ops: Array<{ name: string; ms?: number; at?: number; meta?: string }>;
  truncated?: boolean;
  imagesDropped?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function shortStr(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length > max ? text.slice(0, max) : text;
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : undefined;
}

function boolOf(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Read the telemetry a tool result may carry:
 * - `details.__contract` — written by the host's tool-contract gate;
 * - `details.observability` — written by a plugin (see ToolObservabilityTelemetry).
 *
 * Only whitelisted scalars/short ids are copied — never page text or input
 * values — so a plugin cannot smuggle payloads into the trace store this way.
 */
export function extractToolTelemetry(details: unknown): ExtractedToolTelemetry {
  const out: ExtractedToolTelemetry = { ops: [] };
  if (!isRecord(details)) return out;

  const contract = isRecord(details.__contract) ? details.__contract : undefined;
  if (contract) {
    if (typeof contract.truncated === 'boolean') out.truncated = contract.truncated;
    const imagesDropped = nonNegInt(contract.imagesDropped);
    if (imagesDropped && imagesDropped > 0) out.imagesDropped = imagesDropped;
  }

  const obs = isRecord(details.observability) ? details.observability : undefined;
  if (obs) {
    const browser = isRecord(obs.browser) ? obs.browser : undefined;
    if (browser) {
      const clean: Record<string, unknown> = {};
      const site = shortStr(browser.site, 120);
      if (site) clean.site = site;
      const tabId = shortStr(browser.tabId, 80);
      if (tabId) clean.tabId = tabId;
      if (browser.authKind === 'login' || browser.authKind === 'captcha') {
        clean.authKind = browser.authKind;
      }
      const truncated = boolOf(browser.truncated);
      if (truncated !== undefined) clean.truncated = truncated;
      if (truncated === true) out.truncated = true;

      const notes = isRecord(browser.injectedNotes) ? browser.injectedNotes : undefined;
      if (notes) {
        const count = nonNegInt(notes.count);
        const chars = nonNegInt(notes.chars);
        const ids = Array.isArray(notes.ids)
          ? notes.ids
              .map((id) => shortStr(id, 60))
              .filter((id): id is string => !!id)
              .slice(0, 20)
          : [];
        clean.injectedNotes = {
          ...(count !== undefined ? { count } : {}),
          ...(chars !== undefined ? { chars } : {}),
          ...(ids.length ? { ids } : {}),
        };
      }
      if (Array.isArray(browser.recipeHints)) {
        const hints = browser.recipeHints
          .map((name) => shortStr(name, 80))
          .filter((name): name is string => !!name)
          .slice(0, 5);
        if (hints.length) clean.recipeHints = hints;
      }
      const recipe = shortStr(browser.recipe, 80);
      if (recipe) clean.recipe = recipe;
      const recipeReplay = boolOf(browser.recipeReplay);
      if (recipeReplay !== undefined) clean.recipeReplay = recipeReplay;
      const steps = nonNegInt(browser.steps);
      if (steps !== undefined) clean.steps = steps;
      const failedStep = nonNegInt(browser.failedStep);
      if (failedStep !== undefined) clean.failedStep = failedStep;
      if (isRecord(browser.observe)) {
        const observe: Record<string, unknown> = {};
        const shown = nonNegInt(browser.observe.shown);
        const total = nonNegInt(browser.observe.total);
        const mode = shortStr(browser.observe.mode, 24);
        if (shown !== undefined) observe.shown = shown;
        if (total !== undefined) observe.total = total;
        if (mode) observe.mode = mode;
        if (Object.keys(observe).length > 0) clean.observe = observe;
      }
      if (Object.keys(clean).length > 0) out.browser = clean;
    }

    if (Array.isArray(obs.ops)) {
      for (const raw of obs.ops.slice(0, 20)) {
        if (!isRecord(raw)) continue;
        const name = shortStr(raw.name, 80);
        if (!name) continue;
        const ms = nonNegInt(raw.ms);
        const at = nonNegInt(raw.at);
        const meta = shortStr(raw.meta, 120);
        out.ops.push({
          name,
          ...(ms !== undefined ? { ms } : {}),
          ...(at !== undefined ? { at } : {}),
          ...(meta ? { meta } : {}),
        });
      }
    }
  }
  return out;
}

export type ObservabilityPushChannel =
  | 'event'
  | 'trace-updated'
  | 'span-updated'
  | 'usage-updated';

export interface ObservabilityUsageUpdatedPayload {
  traceId: string;
  sessionId: string;
  totals: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    cost?: number;
    costSource?: ObservabilityTrace['costSource'];
  };
}

export interface ObservabilityPushMessage {
  channel: ObservabilityPushChannel;
  payload: unknown;
}

const PUSH_FLUSH_MS = 100;
const STREAM_PUSH_INTERVAL_MS = 150;
const MAX_EVENTS_PER_TRACE = 5_000;
const MAX_ACTIVE_SPANS = 2_000;

interface LlmStreamBlock {
  type: string;
  index: number;
  startAt: number;
  endAt?: number;
  chars: number;
  toolName?: string;
}

interface LlmState {
  spanId: string;
  startMono: number;
  turnSpanId?: string;
  turnStartMono?: number;
  /** Wall-clock start of the provider request (assistant message timestamp). */
  requestStartTime?: number;
  /** Wall-clock time of the first non-empty token delta (not block-start). */
  firstTokenTime?: number;
  contextSnapshotId?: string;
  contextSpanId?: string;
  blocks: LlmStreamBlock[];
  textChars: number;
  thinkingChars: number;
  toolCallChars: number;
  toolCalls: number;
  streamingEventEmitted: boolean;
  lastPushAt: number;
  hadError?: boolean;
  httpRequestId?: string;
}

interface ToolState {
  spanId: string;
  executionId: string;
  toolName: string;
  startMono: number;
  startedAt: number;
  parentToolCallId?: string;
}

interface ActiveTraceState {
  detail: ObservabilityTraceDetail;
  sequence: number;
  traceStartMono: number;
  spanMono: Map<string, number>;
  agentSpanId: string;
  turnCount: number;
  currentTurn?: { spanId: string; index: number; startMono: number; startedAt: number };
  currentLlm?: LlmState;
  activeTools: Map<string, ToolState>;
  toolSpanByCallId: Map<string, string>;
  pendingModelRequests: Array<{
    requestId: string;
    provider?: string;
    model?: string;
    api?: string;
    startedAt: number;
  }>;
  /** Auxiliary (e.g. compaction) model requests mapped to their target span. */
  auxModelRequests: Map<string, string>;
  httpCaptures: Map<string, ObservabilityHttpCapture>;
  httpEventsEmitted: Set<string>;
  retry?: { spanId: string; startMono: number; attempt: number };
  compaction?: { spanId: string; startMono: number; reason?: string };
  lastLlmSpanId?: string;
  lastLlmStatus?: SpanStatus;
  lastModel?: string;
  lastProvider?: string;
  lastAssistantOutput?: unknown;
}

interface StartSpanOptions {
  type: SpanType;
  name: string;
  parentSpanId?: string;
  startTime?: number;
  monoStart?: number;
  status?: SpanStatus;
  endTime?: number;
  duration?: number;
  input?: unknown;
  output?: unknown;
  error?: ObservabilitySpan['error'];
  metadata?: Record<string, unknown>;
}

export class TraceManager {
  private readonly active = new Map<string, ActiveTraceState>();
  private readonly pendingEvents: ObservabilityEvent[] = [];
  private readonly pendingSpans = new Map<string, ObservabilitySpan>();
  private pendingTrace?: ObservabilityTrace;
  private readonly pendingUsage = new Map<string, ObservabilityUsageUpdatedPayload>();
  private pushTimer?: ReturnType<typeof setTimeout>;
  private readonly pushListeners = new Set<(message: ObservabilityPushMessage) => void>();
  /** requestId → PiWork session key, populated when a model request starts. */
  private readonly requestSessions = new Map<string, string>();

  constructor(private readonly store: ObservabilityStore) {}

  onPush(listener: (message: ObservabilityPushMessage) => void): () => void {
    this.pushListeners.add(listener);
    return () => this.pushListeners.delete(listener);
  }

  /** Active trace IDs, for diagnostics/tests. */
  activeTraceIds(): string[] {
    return [...this.active.values()].map((state) => state.detail.trace.traceId);
  }

  // ── Public ingestion entry points ─────────────────────────────────────

  handlePromptSubmitted(info: PromptSubmittedInfo): void {
    try {
      const settings = this.store.getSettings();
      if (!settings.enabled) return;
      const sessionId = info.sessionKey || 'default';
      const existing = this.active.get(sessionId);
      if (existing) {
        const preview = settings.savePromptPayloads
          ? previewText(info.content, 200)
          : '[omitted]';
        this.addEvent(existing, 'context.changed', {
          parentSpanId: existing.currentTurn?.spanId,
          payload: {
            change: 'input-queued',
            kind: info.kind,
            preview,
            imageCount: info.imageCount,
          },
        });
        const queued = Array.isArray(existing.detail.trace.metadata?.queuedInputs)
          ? (existing.detail.trace.metadata!.queuedInputs as unknown[])
          : [];
        existing.detail.trace.metadata = {
          ...(existing.detail.trace.metadata ?? {}),
          queuedInputs: [...queued, { kind: info.kind, preview, timestamp: info.timestamp }],
        };
        this.store.saveTrace(existing.detail);
        this.queueTrace(existing.detail.trace);
        return;
      }
      this.createTrace(sessionId, info, settings);
    } catch (error) {
      this.warn('handlePromptSubmitted', error);
    }
  }

  handleSessionEvent(info: SessionEventInfo): void {
    try {
      const settings = this.store.getSettings();
      const sessionId = info.sessionKey || 'default';
      // Disabling collection blocks NEW traces; an already-running trace keeps
      // receiving events so it can finish cleanly instead of staying half-open.
      if (!settings.enabled && !this.active.has(sessionId)) return;
      const event = info.event ?? {};
      const type = String(event.type ?? '');
      let state = this.active.get(sessionId);
      if (!state) {
        if (type !== 'agent_start') return;
        // A run started without going through the prompt hook (e.g. an
        // extension or a resumed run): create a trace at the first fact.
        this.createTrace(
          sessionId,
          {
            sessionKey: sessionId,
            piSessionId: info.piSessionId,
            cwd: info.cwd,
            sessionFile: info.sessionFile,
            kind: 'prompt',
            content: '',
            imageCount: 0,
            timestamp: info.timestamp,
          },
          settings,
          true,
        );
        state = this.active.get(sessionId);
        if (!state) return;
      }
      this.handleEvent(state, info, settings, type, event);
    } catch (error) {
      this.warn('handleSessionEvent', error);
    }
  }

  /** Push an externally updated trace record (evaluation / human feedback). */
  notifyTraceUpdated(detail: ObservabilityTraceDetail): void {
    this.queueTrace(detail.trace);
    this.flushPush();
  }

  /** A logical model request is about to be sent to the provider. */
  handleModelRequestStart(info: ModelRequestStartInfo): void {
    try {
      const sessionId = info.sessionKey || 'default';
      this.requestSessions.set(info.requestId, sessionId);
      if (this.requestSessions.size > 500) {
        const oldest = this.requestSessions.keys().next().value;
        if (oldest) this.requestSessions.delete(oldest);
      }
      const state = this.active.get(sessionId);
      if (!state) return;
      const pending = {
        requestId: info.requestId,
        provider: info.provider,
        model: info.model,
        api: info.api,
        startedAt: info.startedAt,
      };
      // Compaction/summarization requests happen outside a normal turn; link
      // them to the active compaction span instead of the next LLM turn.
      if (state.compaction && !state.currentLlm && !state.currentTurn) {
        state.auxModelRequests.set(info.requestId, state.compaction.spanId);
        const span = this.findSpan(state, state.compaction.spanId);
        if (span) {
          span.metadata = { ...(span.metadata ?? {}), httpRequestId: info.requestId };
        }
      } else {
        state.pendingModelRequests.push(pending);
        if (state.pendingModelRequests.length > 20) state.pendingModelRequests.shift();
      }
    } catch (error) {
      this.warn('handleModelRequestStart', error);
    }
  }

  /** Raw HTTP capture for a logical model request (partial or final). */
  handleModelHttpCapture(info: ObservabilityHttpCapture): void {
    try {
      const settings = this.store.getSettings();
      const capture = sanitizeHttpCapture(info, settings);
      const sessionId = this.requestSessions.get(info.requestId);
      const state = sessionId ? this.active.get(sessionId) : undefined;
      if (state) {
        state.httpCaptures.set(info.requestId, capture);
        if (state.httpCaptures.size > 20) {
          const oldest = state.httpCaptures.keys().next().value;
          if (oldest) state.httpCaptures.delete(oldest);
        }
        const auxSpanId = state.auxModelRequests.get(info.requestId);
        const span = auxSpanId
          ? this.findSpan(state, auxSpanId)
          : this.findLlmSpanByRequestId(state, info.requestId);
        if (span) {
          this.attachHttpCapture(state, span, capture);
          if (auxSpanId && isHttpCaptureFinal(capture)) {
            state.auxModelRequests.delete(info.requestId);
          }
        }
        return;
      }
      // The trace may already have been finalized (capture body finishes just
      // after message_end/settle). Fall back to locating the persisted span.
      const found = this.store.findSpanByHttpRequestId(info.requestId);
      if (!found) return;
      found.span.http = capture;
      found.span.metadata = httpMetadataPatch(found.span.metadata, capture);
      this.store.saveTrace(found.detail);
      this.queueSpan(found.span);
      this.queueTrace(found.detail.trace);
      this.flushPush();
    } catch (error) {
      this.warn('handleModelHttpCapture', error);
    }
  }

  private findLlmSpanByRequestId(
    state: ActiveTraceState,
    requestId: string,
  ): ObservabilitySpan | undefined {
    if (state.currentLlm?.httpRequestId === requestId) {
      const current = this.findSpan(state, state.currentLlm.spanId);
      if (current) return current;
    }
    return state.detail.spans.find(
      (span) => span.type === 'llm' && span.metadata?.httpRequestId === requestId,
    );
  }

  private attachHttpCapture(
    state: ActiveTraceState,
    span: ObservabilitySpan,
    capture: ObservabilityHttpCapture,
  ): void {
    span.http = capture;
    span.metadata = httpMetadataPatch(span.metadata, capture);
    if (isHttpCaptureFinal(capture) && !state.httpEventsEmitted.has(capture.requestId)) {
      state.httpEventsEmitted.add(capture.requestId);
      const attempts = capture.attempts;
      const first = attempts[0];
      const last = attempts[attempts.length - 1];
      this.addEvent(state, 'llm.http', {
        spanId: span.spanId,
        parentSpanId: span.parentSpanId,
        timestamp: last?.response?.completedAt ?? capture.finishedAt,
        payload: {
          requestId: capture.requestId,
          capturedVia: capture.capturedVia,
          method: first?.request.method ?? null,
          url: first?.request.url ?? null,
          status: last?.response?.status ?? capture.response?.status ?? null,
          attempts: attempts.length,
          requestBytes: first?.request.bodyBytes ?? null,
          responseBytes: last?.response?.bodyBytes ?? null,
          requestTruncated: Boolean(first?.request.bodyTruncated),
          responseTruncated: Boolean(last?.response?.bodyTruncated),
          error: capture.error ?? last?.response?.error ?? null,
        },
      });
    }
    this.queueSpan(span);
    this.store.saveTrace(state.detail);
  }

  handleRunSettled(info: RunSettledInfo): void {
    try {
      const key = info.sessionKey || info.sessionId || 'default';
      const state = this.active.get(key) ?? this.active.get(info.sessionId);
      if (!state) return;
      const status: TraceStatus = info.aborted
        ? 'cancelled'
        : info.outcome === 'error'
          ? 'failed'
          : 'completed';
      this.finalizeTrace(state, status, 'run-settled');
    } catch (error) {
      this.warn('handleRunSettled', error);
    }
  }

  /** Force-finish all active traces (used before clearing data / quitting). */
  finalizeAll(reason: 'app-quit' | 'cleared'): void {
    for (const state of [...this.active.values()]) {
      try {
        this.finalizeTrace(state, 'failed', reason);
      } catch {
        /* best-effort */
      }
    }
    this.active.clear();
  }

  flushPush(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = undefined;
    }
    const events = this.pendingEvents.splice(0);
    const spans = [...this.pendingSpans.values()];
    this.pendingSpans.clear();
    const trace = this.pendingTrace;
    this.pendingTrace = undefined;
    const usage = [...this.pendingUsage.values()];
    this.pendingUsage.clear();
    if (!events.length && !spans.length && !trace && !usage.length) return;
    const emit = (message: ObservabilityPushMessage) => {
      for (const listener of this.pushListeners) {
        try {
          listener(message);
        } catch {
          /* a bad listener must not break collection */
        }
      }
    };
    if (trace) emit({ channel: 'trace-updated', payload: { ...trace } });
    for (const span of spans) emit({ channel: 'span-updated', payload: { ...span } });
    for (const item of usage) emit({ channel: 'usage-updated', payload: item });
    for (const event of events) emit({ channel: 'event', payload: event });
  }

  // ── Trace creation ────────────────────────────────────────────────────

  private createTrace(
    sessionId: string,
    info: PromptSubmittedInfo,
    settings: ObservabilitySettings,
    lateStart = false,
  ): ObservabilityTraceDetail {
    const traceId = randomUUID();
    const agentSpanId = randomUUID();
    const startTime = info.timestamp || Date.now();
    const traceStartMono = performance.now();
    const promptStored = settings.savePromptPayloads;
    const input = promptStored
      ? sanitizeValue(info.content, { redactSecrets: settings.redactSecrets })
      : null;
    // Derive the title from the SANITIZED input so a secret in the prompt
    // cannot leak back through the title.
    const titleCandidate = promptStored
      ? previewText(typeof input === 'string' ? input : info.content, 80)
      : '';
    const title = titleCandidate || 'Agent run';
    const trace: ObservabilityTrace = {
      traceId,
      sessionId,
      title,
      input,
      status: 'running',
      startTime,
      model: undefined,
      provider: undefined,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      totalTokens: 0,
      errorCount: 0,
      llmCalls: 0,
      toolCalls: 0,
      costSource: 'unavailable',
      metadata: {
        piSessionId: info.piSessionId,
        cwd: info.cwd,
        sessionFile: info.sessionFile,
        kind: info.kind,
        lateStart,
        imageCount: info.imageCount,
        inputOmitted: !promptStored,
        runtime: 'pi-coding-agent',
      },
    };
    const agentSpan: ObservabilitySpan = {
      spanId: agentSpanId,
      traceId,
      sessionId,
      type: 'agent',
      name: 'Agent',
      status: 'running',
      startTime,
      metadata: { cwd: info.cwd || undefined, piSessionId: info.piSessionId },
    };
    const detail: ObservabilityTraceDetail = {
      trace,
      spans: [agentSpan],
      events: [],
      contextSnapshots: [],
      toolExecutions: [],
      usage: [],
    };
    const state: ActiveTraceState = {
      detail,
      sequence: 0,
      traceStartMono,
      spanMono: new Map([[agentSpanId, traceStartMono]]),
      agentSpanId,
      turnCount: 0,
      activeTools: new Map(),
      toolSpanByCallId: new Map(),
      pendingModelRequests: [],
      auxModelRequests: new Map(),
      httpCaptures: new Map(),
      httpEventsEmitted: new Set(),
    };
    this.active.set(sessionId, state);
    this.store.saveTrace(detail);
    this.queueTrace(trace);
    this.queueSpan(agentSpan);
    this.addEvent(state, 'trace.started', {
      spanId: agentSpanId,
      timestamp: startTime,
      source: 'chat-adapter',
      payload: {
        kind: info.kind,
        inputPreview: promptStored ? previewText(info.content, 200) : '[omitted]',
        imageCount: info.imageCount,
        lateStart,
      },
    });
    this.addEvent(state, 'agent.started', {
      spanId: agentSpanId,
      timestamp: startTime,
      payload: { cwd: info.cwd || null },
    });
    return detail;
  }

  // ── Event mapping ────────────────────────────────────────────────────

  private handleEvent(
    state: ActiveTraceState,
    info: SessionEventInfo,
    settings: ObservabilitySettings,
    type: string,
    event: Record<string, unknown>,
  ): void {
    switch (type) {
      case 'agent_start': {
        const agentSpan = this.findSpan(state, state.agentSpanId);
        if (agentSpan && agentSpan.status !== 'running') {
          agentSpan.status = 'running';
          agentSpan.endTime = undefined;
          agentSpan.duration = undefined;
          state.spanMono.set(agentSpan.spanId, performance.now());
          this.queueSpan(agentSpan);
        }
        return;
      }
      case 'turn_start': {
        this.ensureTurn(state, info.timestamp, true);
        return;
      }
      case 'message_start': {
        this.onMessageStart(state, info, settings, event);
        return;
      }
      case 'message_update': {
        this.onMessageUpdate(state, info, settings, event);
        return;
      }
      case 'message_end': {
        this.onMessageEnd(state, info, settings, event);
        return;
      }
      case 'tool_execution_start': {
        this.onToolStart(state, info, settings, event);
        return;
      }
      case 'tool_execution_update': {
        this.onToolUpdate(state, info, event);
        return;
      }
      case 'tool_execution_end': {
        this.onToolEnd(state, info, settings, event);
        return;
      }
      case 'turn_end': {
        this.onTurnEnd(state, info, event);
        return;
      }
      case 'auto_retry_start': {
        this.onRetryStart(state, info, settings, event);
        return;
      }
      case 'auto_retry_end': {
        this.onRetryEnd(state, info, settings, event);
        return;
      }
      case 'compaction_start': {
        this.onCompactionStart(state, info, event);
        return;
      }
      case 'compaction_end': {
        this.onCompactionEnd(state, info, settings, event);
        return;
      }
      case 'thinking_level_changed': {
        this.addEvent(state, 'context.changed', {
          parentSpanId: state.currentTurn?.spanId,
          payload: { change: 'thinking_level', level: event.level ?? null },
        });
        return;
      }
      case 'session_info_changed': {
        if (typeof event.name === 'string' && event.name.trim()) {
          state.detail.trace.metadata = {
            ...(state.detail.trace.metadata ?? {}),
            sessionName: event.name.trim(),
          };
          this.queueTrace(state.detail.trace);
        }
        return;
      }
      case 'agent_settled': {
        const aborted = event.aborted === true;
        const status: TraceStatus = aborted
          ? 'cancelled'
          : state.lastLlmStatus === 'failed'
            ? 'failed'
            : 'completed';
        this.finalizeTrace(state, status, 'agent-settled');
        return;
      }
      default:
        return;
    }
  }

  private ensureTurn(
    state: ActiveTraceState,
    timestamp: number,
    fromTurnStart = false,
  ): NonNullable<ActiveTraceState['currentTurn']> {
    if (state.currentTurn) {
      if (!fromTurnStart) return state.currentTurn;
      // A second turn_start without a turn_end: close the previous one safely.
      this.endSpan(state, state.currentTurn.spanId, {
        status: 'completed',
        endTime: timestamp,
        metadata: { closedBy: 'next-turn-start' },
      });
    }
    state.turnCount += 1;
    const index = state.turnCount;
    const mono = performance.now();
    const span = this.startSpan(state, {
      type: 'turn',
      name: `Turn ${index}`,
      parentSpanId: state.agentSpanId,
      startTime: timestamp,
      monoStart: mono,
      metadata: { turnIndex: index },
    });
    state.currentTurn = { spanId: span.spanId, index, startMono: mono, startedAt: timestamp };
    this.addEvent(state, 'turn.started', {
      spanId: span.spanId,
      parentSpanId: state.agentSpanId,
      timestamp,
      payload: { turn: index },
    });
    return state.currentTurn;
  }

  private onMessageStart(
    state: ActiveTraceState,
    info: SessionEventInfo,
    settings: ObservabilitySettings,
    event: Record<string, unknown>,
  ): void {
    const message = (event.message ?? {}) as Record<string, unknown>;
    const role = String(message.role ?? '');
    if (role !== 'assistant') return;
    // Guard against a repeated message_start (e.g. an aborted partial):
    // close the previous LLM span so spans never overlap indefinitely.
    if (state.currentLlm) {
      this.finishLlmSpan(state, {
        status: 'failed',
        error: { type: 'Superseded', message: 'A new assistant message started before the previous one ended.' },
        timestamp: info.timestamp,
        llm: state.currentLlm,
      });
    }
    const turn = this.ensureTurn(state, info.timestamp);
    const provider = typeof message.provider === 'string' ? message.provider : undefined;
    const model = typeof message.model === 'string' ? message.model : undefined;
    if (provider) state.lastProvider = provider;
    if (model) state.lastModel = model;
    const mono = performance.now();
    const span = this.startSpan(state, {
      type: 'llm',
      name: model ? `${provider ? `${provider}/` : ''}${model}` : 'LLM Request',
      parentSpanId: turn.spanId,
      startTime: typeof message.timestamp === 'number' ? message.timestamp : info.timestamp,
      monoStart: mono,
      metadata: {
        provider,
        model,
        api: typeof message.api === 'string' ? message.api : undefined,
        thinkingLevel:
          typeof message.thinkingLevel === 'string' ? message.thinkingLevel : info.snapshot?.thinkingLevel,
        streaming: true,
        turnIndex: turn.index,
      },
    });
    state.currentLlm = {
      spanId: span.spanId,
      startMono: mono,
      turnSpanId: turn.spanId,
      turnStartMono: turn.startMono,
      requestStartTime:
        typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)
          ? message.timestamp
          : info.timestamp,
      blocks: [],
      textChars: 0,
      thinkingChars: 0,
      toolCallChars: 0,
      toolCalls: 0,
      streamingEventEmitted: false,
      lastPushAt: 0,
    };
    const pendingRequest = state.pendingModelRequests.shift();
    if (pendingRequest) {
      state.currentLlm.httpRequestId = pendingRequest.requestId;
      span.metadata = { ...(span.metadata ?? {}), httpRequestId: pendingRequest.requestId };
      const earlyCapture = state.httpCaptures.get(pendingRequest.requestId);
      if (earlyCapture) this.attachHttpCapture(state, span, earlyCapture);
    }
    let snapshotId: string | undefined;
    if (info.snapshot) {
      snapshotId = this.captureSnapshot(state, info, info.snapshot, span.spanId, settings);
      state.currentLlm.contextSnapshotId = snapshotId;
    }
    this.addEvent(state, 'llm.started', {
      spanId: span.spanId,
      parentSpanId: turn.spanId,
      timestamp: info.timestamp,
      payload: {
        provider: provider ?? null,
        model: model ?? null,
        api: typeof message.api === 'string' ? message.api : null,
        thinkingLevel: info.snapshot?.thinkingLevel ?? null,
        contextSnapshotId: snapshotId ?? null,
      },
    });
  }

  private captureSnapshot(
    state: ActiveTraceState,
    info: SessionEventInfo,
    raw: CapturedContextSnapshot,
    llmSpanId: string,
    settings: ObservabilitySettings,
  ): string {
    const snapshotId = randomUUID();
    const payloadAllowed = settings.savePromptPayloads;
    const sanitizeOpts = {
      redactSecrets: settings.redactSecrets,
      maxStringLength: 40_000,
      maxArrayLength: 400,
      maxDepth: 18,
    };
    const messages = payloadAllowed
      ? ((sanitizeValue(raw.messages, sanitizeOpts) as unknown[]) ?? [])
      : [];
    const activeToolNames = Array.isArray(raw.requestParameters?.activeTools)
      ? new Set(
          (raw.requestParameters.activeTools as unknown[]).filter(
            (name): name is string => typeof name === 'string',
          ),
        )
      : undefined;
    const rawTools = activeToolNames
      ? (raw.tools ?? []).filter((tool) => {
          if (!tool || typeof tool !== 'object') return false;
          const name = (tool as Record<string, unknown>).name;
          return typeof name === 'string' && activeToolNames.has(name);
        })
      : (raw.tools ?? []);
    const tools = payloadAllowed
      ? ((sanitizeValue(rawTools, sanitizeOpts) as unknown[]) ?? [])
      : [];
    const systemPrompt = payloadAllowed
      ? String(sanitizeValue(raw.systemPrompt ?? '', sanitizeOpts) ?? '')
      : '';
    const requestParameters = sanitizeValue(raw.requestParameters ?? {}, {
      redactSecrets: settings.redactSecrets,
    }) as Record<string, unknown>;
    const timestamp = info.timestamp;
    const contextSpan = this.startSpan(state, {
      type: 'context',
      name: 'Context Snapshot',
      parentSpanId: llmSpanId,
      startTime: timestamp,
      status: 'completed',
      endTime: timestamp,
      duration: 0,
      metadata: {
        snapshotId,
        captureLevel: 'pre-request',
        source: 'pi-session',
        messageCount: raw.messages.length,
        toolCount: rawTools.length,
        estimatedTokenCount: raw.estimatedTokenCount,
        payloadOmitted: !payloadAllowed,
      },
    });
    const metadata: Record<string, unknown> = {
      api: raw.api,
      thinkingLevel: raw.thinkingLevel,
      contextUsage: raw.contextUsage,
      modelCost: raw.modelCost,
      sessionFile: raw.sessionFile,
      payloadOmitted: !payloadAllowed,
      messageCount: raw.messages.length,
      toolCount: rawTools.length,
      captureSource: 'session.buildSessionContext()',
    };
    const snapshot: ContextSnapshot = {
      snapshotId,
      traceId: state.detail.trace.traceId,
      spanId: contextSpan.spanId,
      sessionId: state.detail.trace.sessionId,
      timestamp,
      provider: raw.provider,
      model: raw.model,
      systemPrompt,
      messages,
      tools,
      requestParameters,
      tokenUsage: undefined,
      estimatedTokenCount: raw.estimatedTokenCount,
      captureLevel: 'pre-request',
      source: 'pi-session',
      metadata,
    };
    state.detail.contextSnapshots.push(snapshot);
    // Context captured right before the provider request: this is the
    // "Runtime Context" node in the trajectory.
    const previous = state.detail.contextSnapshots.at(-2);
    if (previous) {
      const changed =
        previous.systemPrompt !== snapshot.systemPrompt ||
        previous.messages.length !== snapshot.messages.length ||
        previous.tools.length !== snapshot.tools.length;
      if (changed) {
        this.addEvent(state, 'context.changed', {
          spanId: contextSpan.spanId,
          parentSpanId: llmSpanId,
          timestamp,
          payload: {
            change: 'context_evolved',
            messageCountFrom: previous.messages.length,
            messageCountTo: snapshot.messages.length,
            toolCountFrom: previous.tools.length,
            toolCountTo: snapshot.tools.length,
            systemPromptChanged: previous.systemPrompt !== snapshot.systemPrompt,
          },
        });
      }
    }
    this.addEvent(state, 'context.captured', {
      spanId: contextSpan.spanId,
      parentSpanId: llmSpanId,
      timestamp,
      payload: {
        snapshotId,
        captureLevel: 'pre-request',
        provider: raw.provider ?? null,
        model: raw.model ?? null,
        messageCount: raw.messages.length,
        toolCount: rawTools.length,
        estimatedTokenCount: raw.estimatedTokenCount ?? null,
        payloadOmitted: !payloadAllowed,
      },
    });
    return snapshotId;
  }

  private onMessageUpdate(
    state: ActiveTraceState,
    info: SessionEventInfo,
    settings: ObservabilitySettings,
    event: Record<string, unknown>,
  ): void {
    const llm = state.currentLlm;
    if (!llm) return;
    const update = (event.assistantMessageEvent ?? {}) as Record<string, unknown>;
    const updateType = String(update.type ?? '');
    const now = performance.now();
    const nowWall = info.timestamp;
    const deltaText = typeof update.delta === 'string' ? update.delta : '';
    // First token (TTFT) is the first NON-EMPTY token delta — not the
    // `*_start` block event, which arrives before any content exists.
    const isTokenDelta =
      (updateType === 'text_delta' || updateType === 'thinking_delta' || updateType === 'toolcall_delta') &&
      deltaText.length > 0;
    if (isTokenDelta && llm.firstTokenTime === undefined) {
      llm.firstTokenTime = nowWall;
    }
    const contentIndex = typeof update.contentIndex === 'number' ? update.contentIndex : 0;
    const blockType = updateType.startsWith('thinking')
      ? 'thinking'
      : updateType.startsWith('toolcall')
        ? 'tool_call'
        : updateType.startsWith('text')
          ? 'text'
          : null;
    if (blockType) {
      let block = llm.blocks.find((item) => item.index === contentIndex && item.type === blockType);
      if (updateType.endsWith('_start')) {
        if (!block) {
          block = { type: blockType, index: contentIndex, startAt: nowWall, chars: 0 };
          llm.blocks.push(block);
        }
        if (blockType === 'tool_call') llm.toolCalls += 1;
      } else if (updateType.endsWith('_delta')) {
        if (!block) {
          block = { type: blockType, index: contentIndex, startAt: nowWall, chars: 0 };
          llm.blocks.push(block);
        }
        block.chars += deltaText.length;
        if (blockType === 'text') llm.textChars += deltaText.length;
        else if (blockType === 'thinking') llm.thinkingChars += deltaText.length;
        else llm.toolCallChars += deltaText.length;
      } else if (updateType.endsWith('_end')) {
        if (!block) {
          block = { type: blockType, index: contentIndex, startAt: nowWall, chars: 0 };
          llm.blocks.push(block);
        }
        block.endAt = nowWall;
        if (typeof update.content === 'string') {
          const already = block.chars;
          const total = update.content.length;
          if (total > already) {
            if (blockType === 'text') llm.textChars += total - already;
            else if (blockType === 'thinking') llm.thinkingChars += total - already;
          }
        }
        if (blockType === 'tool_call') {
          const call = update.toolCall as Record<string, unknown> | undefined;
          if (call && typeof call.name === 'string') block.toolName = call.name;
        }
      }
    }
    const ttftMs = this.ttftOfLlm(llm);
    if (llm.firstTokenTime !== undefined && !llm.streamingEventEmitted) {
      llm.streamingEventEmitted = true;
      this.addEvent(state, 'llm.streaming', {
        spanId: llm.spanId,
        parentSpanId: llm.turnSpanId,
        timestamp: nowWall,
        payload: {
          ttftMs: ttftMs ?? null,
          blockType: blockType ?? updateType,
        },
      });
    }
    const span = this.findSpan(state, llm.spanId);
    if (span) {
      span.metadata = {
        ...(span.metadata ?? {}),
        streaming: {
          elapsedMs: Math.max(0, now - llm.startMono),
          ttftMs: ttftMs ?? null,
          textChars: llm.textChars,
          thinkingChars: llm.thinkingChars,
          toolCallChars: llm.toolCallChars,
          toolCalls: llm.toolCalls,
          blocks: llm.blocks.map((block) => ({ ...block })),
          phase: updateType || 'streaming',
        },
      };
      if (now - llm.lastPushAt >= STREAM_PUSH_INTERVAL_MS) {
        llm.lastPushAt = now;
        this.queueSpan(span);
        this.store.saveTrace(state.detail);
      }
    }
    // Keep the setting referenced: streaming deltas are never persisted, only
    // the derived char counts/blocks (which contain no payload text).
    void settings;
  }

  private onMessageEnd(
    state: ActiveTraceState,
    info: SessionEventInfo,
    settings: ObservabilitySettings,
    event: Record<string, unknown>,
  ): void {
    const message = (event.message ?? {}) as Record<string, unknown>;
    const role = String(message.role ?? '');
    if (role === 'assistant') {
      const llm =
        state.currentLlm ??
        this.createFallbackLlmState(state, info, message);
      this.finishLlmSpan(state, {
        status: this.llmStatusForStopReason(message.stopReason),
        message,
        timestamp: info.timestamp,
        llm,
        settings,
      });
      return;
    }
    if (role === 'user') {
      const summary = messageContentSummary(message);
      const payload = settings.savePromptPayloads
        ? {
            change: 'user_message',
            role: 'user',
            preview: previewText(contentText(message.content), 240),
            chars: summary.chars,
            imageCount: Array.isArray(message.content)
              ? message.content.filter((block: any) => block?.type === 'image').length
              : 0,
          }
        : { change: 'user_message', role: 'user', preview: '[omitted]' };
      this.addEvent(state, 'context.changed', {
        parentSpanId: state.currentTurn?.spanId,
        timestamp: typeof message.timestamp === 'number' ? message.timestamp : info.timestamp,
        payload,
      });
      if (
        settings.savePromptPayloads &&
        state.detail.trace.metadata?.lateStart === true &&
        (state.detail.trace.input === null || state.detail.trace.input === undefined || state.detail.trace.input === '')
      ) {
        const content = sanitizeValue(contentText(message.content), {
          redactSecrets: settings.redactSecrets,
        });
        state.detail.trace.input = content;
        const preview = previewText(contentText(message.content), 80);
        if (preview) state.detail.trace.title = preview;
        this.queueTrace(state.detail.trace);
      }
      this.store.saveTrace(state.detail);
      return;
    }
    if (role === 'toolResult') {
      // The tool span is normally finalized by tool_execution_end; this keeps
      // the recorded output in sync when the SDK only persists it here.
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId : '';
      if (callId) {
        const execution = state.detail.toolExecutions.find(
          (item) => item.metadata?.toolCallId === callId,
        );
        if (execution && execution.output === undefined && settings.saveToolPayloads) {
          execution.output = sanitizeValue(message.content, {
            redactSecrets: settings.redactSecrets,
          });
          const span = this.findSpan(state, execution.spanId);
          if (span) {
            span.output = execution.output;
            this.queueSpan(span);
          }
          this.store.saveTrace(state.detail);
        }
      }
      return;
    }
  }

  private ttftOfLlm(llm: LlmState): number | undefined {
    if (llm.firstTokenTime === undefined) return undefined;
    const start = llm.requestStartTime ?? llm.firstTokenTime;
    return Math.max(0, llm.firstTokenTime - start);
  }

  private createFallbackLlmState(
    state: ActiveTraceState,
    info: SessionEventInfo,
    message: Record<string, unknown>,
  ): LlmState {
    const turn = this.ensureTurn(state, typeof message.timestamp === 'number' ? message.timestamp : info.timestamp);
    const mono = performance.now();
    const span = this.startSpan(state, {
      type: 'llm',
      name: 'LLM Request',
      parentSpanId: turn.spanId,
      startTime: typeof message.timestamp === 'number' ? message.timestamp : info.timestamp,
      monoStart: mono,
      metadata: { streaming: false, turnIndex: turn.index, recoveredSpan: true },
    });
    const llm: LlmState = {
      spanId: span.spanId,
      startMono: mono,
      turnSpanId: turn.spanId,
      turnStartMono: turn.startMono,
      blocks: [],
      textChars: 0,
      thinkingChars: 0,
      toolCallChars: 0,
      toolCalls: 0,
      streamingEventEmitted: true,
      lastPushAt: 0,
    };
    state.currentLlm = llm;
    this.addEvent(state, 'llm.started', {
      spanId: span.spanId,
      parentSpanId: turn.spanId,
      timestamp: info.timestamp,
      payload: { recoveredSpan: true },
    });
    return llm;
  }

  private llmStatusForStopReason(stopReason: unknown): SpanStatus {
    if (stopReason === 'error') return 'failed';
    if (stopReason === 'aborted') return 'cancelled';
    return 'completed';
  }

  private finishLlmSpan(
    state: ActiveTraceState,
    input: {
      status: SpanStatus;
      message?: Record<string, unknown>;
      error?: ObservabilitySpan['error'];
      timestamp: number;
      llm: LlmState;
      settings?: ObservabilitySettings;
    },
  ): void {
    const { llm, status, message, timestamp } = input;
    if (state.currentLlm === llm) state.currentLlm = undefined;
    const span = this.findSpan(state, llm.spanId);
    if (!span) return;
    const settings = input.settings ?? this.store.getSettings();
    const monoEnd = performance.now();
    const providerReportedDuration =
      typeof message?.durationMs === 'number' && Number.isFinite(message.durationMs)
        ? message.durationMs
        : undefined;
    const duration =
      providerReportedDuration ?? Math.max(0, monoEnd - llm.startMono);
    if (message && typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)) {
      span.startTime = message.timestamp;
    }
    span.endTime = span.startTime + duration;
    // Prefer the observed wall end time when the provider duration is absent.
    if (providerReportedDuration === undefined) span.endTime = Math.max(span.startTime, timestamp);
    span.status = status;
    span.duration = Math.max(0, span.endTime - span.startTime);
    const ttftMs = this.ttftOfLlm(llm);
    const decodeMs = ttftMs !== undefined ? Math.max(0, span.duration - ttftMs) : undefined;
    const normalizedUsage = message ? normalizeUsage(message.usage) : undefined;
    const content = message?.content;
    const outputAllowed = settings.savePromptPayloads;
    const output = message
      ? outputAllowed
        ? sanitizeValue(content, {
            redactSecrets: settings.redactSecrets,
            maxStringLength: 40_000,
          })
        : {
            omitted: true,
            chars: contentChars(content),
            toolCalls: Array.isArray(content)
              ? content.filter((block: any) => block?.type === 'toolCall' || block?.type === 'tool_call').length
              : 0,
          }
      : undefined;
    const stopReason = typeof message?.stopReason === 'string' ? message.stopReason : undefined;
    const rawErrorMessage =
      typeof message?.errorMessage === 'string'
        ? message.errorMessage
        : status === 'failed'
          ? (input.error?.message ?? 'Model request failed')
          : status === 'cancelled'
            ? (input.error?.message ?? 'Aborted')
            : undefined;
    const errorMessage =
      rawErrorMessage === undefined
        ? undefined
        : String(
            sanitizeValue(rawErrorMessage, {
              redactSecrets: settings.redactSecrets,
              maxStringLength: 2_000,
            }) ?? rawErrorMessage,
          );
    const error =
      status === 'failed' || (status === 'cancelled' && errorMessage)
        ? { type: status === 'failed' ? 'ModelError' : 'Aborted', message: errorMessage ?? 'Aborted' }
        : undefined;
    const provider = typeof message?.provider === 'string' ? message.provider : String(span.metadata?.provider ?? '');
    const model = typeof message?.model === 'string' ? message.model : String(span.metadata?.model ?? '');
    span.output = output;
    span.error = error;
    span.metadata = {
      ...(span.metadata ?? {}),
      provider: provider || undefined,
      model: model || undefined,
      api: typeof message?.api === 'string' ? message.api : span.metadata?.api,
      responseId: typeof message?.responseId === 'string' ? message.responseId : undefined,
      stopReason,
      rawStopReason: typeof message?.rawStopReason === 'string' ? message.rawStopReason : undefined,
      errorMessage: errorMessage ?? undefined,
      diagnostics: Array.isArray(message?.diagnostics)
        ? sanitizeValue(message.diagnostics, { redactSecrets: settings.redactSecrets })
        : undefined,
      thinkingLevel:
        typeof message?.thinkingLevel === 'string' ? message.thinkingLevel : span.metadata?.thinkingLevel,
      durationMs: duration,
      ttftMs: ttftMs ?? null,
      decodeMs: decodeMs ?? null,
      textChars: llm.textChars,
      thinkingChars: llm.thinkingChars,
      toolCalls: llm.toolCalls,
      blocks: llm.blocks.map((block) => ({ ...block })),
      streaming: false,
      usage: normalizedUsage,
      contextSnapshotId: llm.contextSnapshotId,
      turnIndex: state.currentTurn?.index,
    };
    if (status === 'failed') {
      state.lastLlmStatus = 'failed';
      state.detail.trace.errorCount += 1;
    } else {
      state.lastLlmStatus = status;
    }
    state.lastLlmSpanId = span.spanId;
    state.lastAssistantOutput = output;
    state.lastModel = model || state.lastModel;
    state.lastProvider = provider || state.lastProvider;
    const trace = state.detail.trace;
    if (provider) trace.provider = provider;
    if (model) trace.model = model;
    trace.llmCalls += 1;
    if (normalizedUsage) {
      this.addUsage(state, llm.spanId, provider || undefined, model || undefined, normalizedUsage);
      const snapshot = llm.contextSnapshotId
        ? state.detail.contextSnapshots.find((item) => item.snapshotId === llm.contextSnapshotId)
        : undefined;
      if (snapshot) {
        snapshot.tokenUsage = normalizedUsage;
        snapshot.actualTokenCount =
          normalizedUsage.inputTokens +
          normalizedUsage.cacheReadTokens +
          normalizedUsage.cacheWriteTokens;
      }
    }
    this.queueSpan(span);
    this.queueTrace(trace);
    this.addEvent(state, status === 'failed' ? 'llm.failed' : 'llm.completed', {
      spanId: span.spanId,
      parentSpanId: llm.turnSpanId,
      timestamp: span.endTime,
      payload: {
        provider: provider || null,
        model: model || null,
        stopReason: stopReason ?? null,
        durationMs: span.duration,
        ttftMs: ttftMs ?? null,
        errorMessage: errorMessage ?? null,
        usage: normalizedUsage ?? null,
        contextSnapshotId: llm.contextSnapshotId ?? null,
      },
    });
    if (status === 'failed') {
      this.addEvent(state, 'error.occurred', {
        spanId: span.spanId,
        parentSpanId: llm.turnSpanId,
        timestamp: span.endTime,
        payload: {
          type: 'llm_error',
          message: errorMessage ?? 'Model request failed',
          stopReason: stopReason ?? null,
          provider: provider || null,
          model: model || null,
        },
      });
    }
    this.store.saveTrace(state.detail);
  }

  private onToolStart(
    state: ActiveTraceState,
    info: SessionEventInfo,
    settings: ObservabilitySettings,
    event: Record<string, unknown>,
  ): void {
    const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : randomUUID();
    const toolName = typeof event.toolName === 'string' ? event.toolName : 'unknown';
    const parentToolCallId =
      typeof event.parentToolCallId === 'string' ? event.parentToolCallId : undefined;
    const turn = this.ensureTurn(state, info.timestamp);
    const parentSpanId = parentToolCallId
      ? (state.toolSpanByCallId.get(parentToolCallId) ?? turn.spanId)
      : turn.spanId;
    const args = event.args;
    const input = settings.saveToolPayloads
      ? sanitizeValue(args, {
          redactSecrets: settings.redactSecrets,
          maxStringLength: 30_000,
        })
      : {
          omitted: true,
          bytes: (() => {
            try {
              return JSON.stringify(args ?? null).length;
            } catch {
              return 0;
            }
          })(),
        };
    const argsPreview = settings.saveToolPayloads ? previewText(input, 160) : '[omitted]';
    const mono = performance.now();
    const span = this.startSpan(state, {
      type: 'tool',
      name: toolName,
      parentSpanId,
      startTime: info.timestamp,
      monoStart: mono,
      input,
      metadata: {
        toolCallId,
        parentToolCallId,
        argsPreview,
      },
    });
    const execution: ToolExecution = {
      toolExecutionId: randomUUID(),
      traceId: state.detail.trace.traceId,
      spanId: span.spanId,
      sessionId: state.detail.trace.sessionId,
      toolName,
      input,
      status: 'running',
      startTime: info.timestamp,
      metadata: { toolCallId, parentToolCallId },
    };
    state.detail.toolExecutions.push(execution);
    state.activeTools.set(toolCallId, {
      spanId: span.spanId,
      executionId: execution.toolExecutionId,
      toolName,
      startMono: mono,
      startedAt: info.timestamp,
      parentToolCallId,
    });
    state.toolSpanByCallId.set(toolCallId, span.spanId);
    state.detail.trace.toolCalls += 1;
    this.addEvent(state, 'tool.started', {
      spanId: span.spanId,
      parentSpanId,
      timestamp: info.timestamp,
      payload: {
        toolCallId,
        toolName,
        parentToolCallId: parentToolCallId ?? null,
        argsPreview: settings.saveToolPayloads ? previewText(input, 200) : '[omitted]',
      },
    });
    this.queueTrace(state.detail.trace);
    this.store.saveTrace(state.detail);
  }

  private onToolUpdate(
    state: ActiveTraceState,
    info: SessionEventInfo,
    event: Record<string, unknown>,
  ): void {
    const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
    const active = state.activeTools.get(toolCallId);
    if (!active) return;
    const span = this.findSpan(state, active.spanId);
    if (!span) return;
    const partial = event.partialResult;
    span.metadata = {
      ...(span.metadata ?? {}),
      streaming: {
        elapsedMs: Math.max(0, performance.now() - active.startMono),
        outputChars: contentChars((partial as Record<string, unknown> | undefined)?.content),
      },
    };
    this.queueSpan(span);
    void info;
  }

  private onToolEnd(
    state: ActiveTraceState,
    info: SessionEventInfo,
    settings: ObservabilitySettings,
    event: Record<string, unknown>,
  ): void {
    const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
    const toolName = typeof event.toolName === 'string' ? event.toolName : 'unknown';
    let active = state.activeTools.get(toolCallId);
    if (!active) {
      // Result without a recorded start (truncated/failed call batch). Keep
      // the evidence instead of dropping it, with inferred timing only when
      // the SDK reported a duration.
      const turn = this.ensureTurn(state, info.timestamp);
      const parent = state.toolSpanByCallId.get(toolCallId) ?? turn.spanId;
      const reported =
        typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
          ? event.durationMs
          : undefined;
      const startTime = reported !== undefined ? info.timestamp - reported : info.timestamp;
      const mono = performance.now();
      const span = this.startSpan(state, {
        type: 'tool',
        name: toolName,
        parentSpanId: parent,
        startTime,
        monoStart: mono,
        metadata: { toolCallId, recoveredSpan: true, timing: reported !== undefined ? 'exact' : 'unknown' },
      });
      const execution: ToolExecution = {
        toolExecutionId: randomUUID(),
        traceId: state.detail.trace.traceId,
        spanId: span.spanId,
        sessionId: state.detail.trace.sessionId,
        toolName,
        status: 'running',
        startTime,
        metadata: { toolCallId, recoveredSpan: true },
      };
      state.detail.toolExecutions.push(execution);
      active = {
        spanId: span.spanId,
        executionId: execution.toolExecutionId,
        toolName,
        startMono: mono,
        startedAt: startTime,
      };
      state.activeTools.set(toolCallId, active);
      state.toolSpanByCallId.set(toolCallId, span.spanId);
      state.detail.trace.toolCalls += 1;
    }
    state.activeTools.delete(toolCallId);
    const span = this.findSpan(state, active.spanId);
    const execution = state.detail.toolExecutions.find(
      (item) => item.toolExecutionId === active!.executionId,
    );
    const isError = event.isError === true;
    const result = event.result;
    const resultContent =
      result && typeof result === 'object' && 'content' in (result as Record<string, unknown>)
        ? (result as Record<string, unknown>).content
        : result;
    const resultDetails =
      result && typeof result === 'object' && 'details' in (result as Record<string, unknown>)
        ? (result as Record<string, unknown>).details
        : undefined;
    const telemetry = extractToolTelemetry(resultDetails);
    const outputStats = estimateContentOutput(resultContent);
    const output = settings.saveToolPayloads
      ? sanitizeValue(resultContent, {
          redactSecrets: settings.redactSecrets,
          maxStringLength: 40_000,
        })
      : {
          omitted: true,
          chars: contentChars(resultContent),
        };
    const errorText = isError
      ? settings.saveToolPayloads
        ? previewText(output, 1_000) || 'Tool execution failed'
        : 'Tool execution failed (tool output payload saving is disabled)'
      : undefined;
    const reportedDuration =
      typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
        ? event.durationMs
        : undefined;
    const duration =
      reportedDuration ?? Math.max(0, performance.now() - active.startMono);
    const status: SpanStatus = isError ? 'failed' : 'completed';
    const endTime = Math.max(active.startedAt, active.startedAt + duration);
    if (span) {
      span.status = status;
      span.endTime = endTime;
      span.duration = duration;
      span.output = output;
      span.error = errorText ? { type: 'ToolError', message: errorText } : undefined;
      span.metadata = {
        ...(span.metadata ?? {}),
        toolCallId,
        timing: reportedDuration !== undefined ? 'exact' : 'measured',
        outputChars: contentChars(resultContent),
        outputTokensEst: outputStats.tokensEst,
        ...(outputStats.images > 0 ? { outputImages: outputStats.images } : {}),
        ...(telemetry.truncated !== undefined ? { truncated: telemetry.truncated } : {}),
        ...(telemetry.imagesDropped ? { imagesDropped: telemetry.imagesDropped } : {}),
        ...(telemetry.browser ? { browser: telemetry.browser } : {}),
        isError,
        durationMs: duration,
        streaming: false,
      };
      this.queueSpan(span);
    }
    if (execution) {
      execution.status = isError ? 'failed' : 'completed';
      execution.endTime = endTime;
      execution.duration = duration;
      execution.output = output;
      execution.error = errorText ? { type: 'ToolError', message: errorText } : undefined;
      execution.metadata = {
        ...(execution.metadata ?? {}),
        timing: reportedDuration !== undefined ? 'exact' : 'measured',
        outputChars: contentChars(resultContent),
        outputTokensEst: outputStats.tokensEst,
        ...(outputStats.images > 0 ? { outputImages: outputStats.images } : {}),
        ...(telemetry.truncated !== undefined ? { truncated: telemetry.truncated } : {}),
        ...(telemetry.imagesDropped ? { imagesDropped: telemetry.imagesDropped } : {}),
        ...(telemetry.browser ? { browser: telemetry.browser } : {}),
      };
    }
    // Sub-steps the plugin reported (navigate → load / snapshot / inject …)
    // become child spans under this tool span: the trace graph and the tool
    // detail panel read them without a new event type.
    if (span && telemetry.ops.length > 0) {
      this.recordToolOps(state, {
        toolSpanId: span.spanId,
        toolCallId,
        toolName,
        startTime: active.startedAt,
        endTime,
        ops: telemetry.ops,
      });
    }
    this.recomputeToolOutputEstimate(state);
    if (isError) state.detail.trace.errorCount += 1;
    this.addEvent(state, isError ? 'tool.failed' : 'tool.completed', {
      spanId: active.spanId,
      parentSpanId: span?.parentSpanId,
      timestamp: endTime,
      payload: {
        toolCallId,
        toolName,
        durationMs: duration,
        isError,
        timing: reportedDuration !== undefined ? 'exact' : 'measured',
        outputPreview: settings.saveToolPayloads ? previewText(output, 200) : '[omitted]',
        error: errorText ?? null,
      },
    });
    if (isError) {
      this.addEvent(state, 'error.occurred', {
        spanId: active.spanId,
        parentSpanId: span?.parentSpanId,
        timestamp: endTime,
        payload: {
          type: 'tool_error',
          toolName,
          message: errorText ?? 'Tool execution failed',
          toolCallId,
        },
      });
    }
    this.queueTrace(state.detail.trace);
    this.store.saveTrace(state.detail);
  }

  private onTurnEnd(
    state: ActiveTraceState,
    info: SessionEventInfo,
    event: Record<string, unknown>,
  ): void {
    if (state.currentLlm) {
      const message = (event.message ?? {}) as Record<string, unknown>;
      this.finishLlmSpan(state, {
        status: this.llmStatusForStopReason(message.stopReason),
        message,
        timestamp: info.timestamp,
        llm: state.currentLlm,
      });
    }
    const turn = state.currentTurn;
    if (!turn) return;
    const message = (event.message ?? {}) as Record<string, unknown>;
    const stopReason = typeof message.stopReason === 'string' ? message.stopReason : undefined;
    const status =
      stopReason === 'error' ? 'failed' : stopReason === 'aborted' ? 'cancelled' : 'completed';
    const span = this.endSpan(state, turn.spanId, {
      status,
      endTime: info.timestamp,
      metadata: { turnIndex: turn.index, stopReason: stopReason ?? null },
    });
    state.currentTurn = undefined;
    this.addEvent(state, 'turn.completed', {
      spanId: turn.spanId,
      parentSpanId: state.agentSpanId,
      timestamp: info.timestamp,
      payload: {
        turn: turn.index,
        stopReason: stopReason ?? null,
        durationMs: span?.duration ?? null,
        status,
      },
    });
  }

  private onRetryStart(
    state: ActiveTraceState,
    info: SessionEventInfo,
    settings: ObservabilitySettings,
    event: Record<string, unknown>,
  ): void {
    const attempt = typeof event.attempt === 'number' ? event.attempt : 1;
    const maxAttempts = typeof event.maxAttempts === 'number' ? event.maxAttempts : undefined;
    const delayMs = typeof event.delayMs === 'number' ? event.delayMs : undefined;
    const errorMessage =
      typeof event.errorMessage === 'string'
        ? String(sanitizeValue(event.errorMessage, { redactSecrets: settings.redactSecrets }))
        : undefined;
    const mono = performance.now();
    const span = this.startSpan(state, {
      type: 'retry',
      name: `Retry ${attempt}${maxAttempts ? `/${maxAttempts}` : ''}`,
      parentSpanId: state.currentTurn?.spanId ?? state.agentSpanId,
      startTime: info.timestamp,
      monoStart: mono,
      metadata: {
        attempt,
        maxAttempts,
        delayMs,
        errorMessage,
        provider: state.lastProvider,
        model: state.lastModel,
      },
    });
    state.retry = { spanId: span.spanId, startMono: mono, attempt };
    this.addEvent(state, 'retry.started', {
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      timestamp: info.timestamp,
      payload: { attempt, maxAttempts: maxAttempts ?? null, delayMs: delayMs ?? null, errorMessage: errorMessage ?? null },
    });
  }

  private onRetryEnd(
    state: ActiveTraceState,
    info: SessionEventInfo,
    settings: ObservabilitySettings,
    event: Record<string, unknown>,
  ): void {
    const retry = state.retry;
    if (!retry) return;
    state.retry = undefined;
    const success = event.success === true;
    const finalError =
      typeof event.finalError === 'string'
        ? String(sanitizeValue(event.finalError, { redactSecrets: settings.redactSecrets }))
        : undefined;
    const span = this.endSpan(state, retry.spanId, {
      status: success ? 'completed' : 'failed',
      endTime: info.timestamp,
      metadata: {
        success,
        attempt: retry.attempt,
        finalError,
      },
    });
    this.addEvent(state, 'retry.completed', {
      spanId: retry.spanId,
      parentSpanId: span?.parentSpanId,
      timestamp: info.timestamp,
      payload: { attempt: retry.attempt, success, finalError: finalError ?? null },
    });
    if (!success) {
      state.detail.trace.errorCount += 1;
      this.addEvent(state, 'error.occurred', {
        spanId: retry.spanId,
        parentSpanId: span?.parentSpanId,
        timestamp: info.timestamp,
        payload: { type: 'retry_failed', message: finalError ?? 'Retry failed', attempt: retry.attempt },
      });
      this.queueTrace(state.detail.trace);
    }
    this.store.saveTrace(state.detail);
  }

  private onCompactionStart(
    state: ActiveTraceState,
    info: SessionEventInfo,
    event: Record<string, unknown>,
  ): void {
    const reason = typeof event.reason === 'string' ? event.reason : undefined;
    const mono = performance.now();
    const span = this.startSpan(state, {
      type: 'compaction',
      name: `Compaction${reason ? ` (${reason})` : ''}`,
      parentSpanId: state.currentTurn?.spanId ?? state.agentSpanId,
      startTime: info.timestamp,
      monoStart: mono,
      metadata: { reason },
    });
    state.compaction = { spanId: span.spanId, startMono: mono, reason };
    this.addEvent(state, 'compaction.started', {
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      timestamp: info.timestamp,
      payload: { reason: reason ?? null },
    });
  }

  private onCompactionEnd(
    state: ActiveTraceState,
    info: SessionEventInfo,
    settings: ObservabilitySettings,
    event: Record<string, unknown>,
  ): void {
    const compaction = state.compaction;
    if (!compaction) return;
    state.compaction = undefined;
    const aborted = event.aborted === true;
    const errorMessage =
      typeof event.errorMessage === 'string'
        ? String(sanitizeValue(event.errorMessage, { redactSecrets: settings.redactSecrets }))
        : undefined;
    const status: SpanStatus = aborted ? 'cancelled' : errorMessage ? 'failed' : 'completed';
    const result =
      event.result && typeof event.result === 'object'
        ? (event.result as Record<string, unknown>)
        : undefined;
    const tokensBefore = typeof result?.tokensBefore === 'number' ? result.tokensBefore : undefined;
    const output = result
      ? settings.savePromptPayloads
        ? sanitizeValue(
            {
              summary: result.summary,
              tokensBefore: result.tokensBefore,
              firstKeptEntryId: result.firstKeptEntryId,
            },
            { redactSecrets: settings.redactSecrets, maxStringLength: 30_000 },
          )
        : { omitted: true, tokensBefore: result.tokensBefore ?? null }
      : undefined;
    const span = this.endSpan(state, compaction.spanId, {
      status,
      endTime: info.timestamp,
      output,
      error: errorMessage ? { type: 'CompactionError', message: errorMessage } : undefined,
      metadata: {
        reason: compaction.reason,
        aborted,
        errorMessage,
        tokensBefore,
      },
    });
    this.addEvent(state, 'compaction.completed', {
      spanId: compaction.spanId,
      parentSpanId: span?.parentSpanId,
      timestamp: info.timestamp,
      payload: {
        reason: compaction.reason ?? null,
        status,
        aborted,
        errorMessage: errorMessage ?? null,
        tokensBefore: tokensBefore ?? null,
        durationMs: span?.duration ?? null,
      },
    });
    this.addEvent(state, 'context.changed', {
      spanId: compaction.spanId,
      parentSpanId: span?.parentSpanId,
      timestamp: info.timestamp,
      payload: {
        change: 'compaction',
        reason: compaction.reason ?? null,
        tokensBefore: tokensBefore ?? null,
        status,
      },
    });
    if (status === 'failed') {
      state.detail.trace.errorCount += 1;
      this.addEvent(state, 'error.occurred', {
        spanId: compaction.spanId,
        parentSpanId: span?.parentSpanId,
        timestamp: info.timestamp,
        payload: { type: 'compaction_error', message: errorMessage ?? 'Compaction failed' },
      });
      this.queueTrace(state.detail.trace);
    }
    this.store.saveTrace(state.detail);
  }

  // ── Span / event / usage helpers ─────────────────────────────────────

  private findSpan(state: ActiveTraceState, spanId: string): ObservabilitySpan | undefined {
    return state.detail.spans.find((span) => span.spanId === spanId);
  }

  private startSpan(state: ActiveTraceState, options: StartSpanOptions): ObservabilitySpan {
    if (state.detail.spans.length >= MAX_ACTIVE_SPANS) {
      throw new Error('observability span limit reached');
    }
    const spanId = randomUUID();
    const startTime = options.startTime ?? Date.now();
    const status = options.status ?? 'running';
    const endTime = options.endTime ?? (status === 'running' ? undefined : startTime + (options.duration ?? 0));
    const duration =
      options.duration ?? (endTime !== undefined ? Math.max(0, endTime - startTime) : undefined);
    const span: ObservabilitySpan = {
      spanId,
      traceId: state.detail.trace.traceId,
      parentSpanId: options.parentSpanId,
      sessionId: state.detail.trace.sessionId,
      type: options.type,
      name: options.name,
      status,
      startTime,
      endTime,
      duration,
      input: options.input,
      output: options.output,
      error: options.error,
      metadata: options.metadata,
    };
    state.detail.spans.push(span);
    if (status === 'running') {
      state.spanMono.set(spanId, options.monoStart ?? performance.now());
    }
    this.store.saveTrace(state.detail);
    this.queueSpan(span);
    return span;
  }

  private endSpan(
    state: ActiveTraceState,
    spanId: string,
    update: {
      status: SpanStatus;
      endTime?: number;
      durationMs?: number;
      output?: unknown;
      error?: ObservabilitySpan['error'];
      metadata?: Record<string, unknown>;
    },
  ): ObservabilitySpan | undefined {
    const span = this.findSpan(state, spanId);
    if (!span) return undefined;
    const monoStart = state.spanMono.get(spanId);
    const endTime = update.endTime ?? Date.now();
    const measured =
      monoStart !== undefined ? Math.max(0, performance.now() - monoStart) : undefined;
    span.status = update.status;
    span.endTime = endTime;
    span.duration = update.durationMs ?? measured ?? Math.max(0, endTime - span.startTime);
    if (update.output !== undefined) span.output = update.output;
    if (update.error !== undefined) span.error = update.error;
    if (update.metadata) span.metadata = { ...(span.metadata ?? {}), ...update.metadata };
    state.spanMono.delete(spanId);
    this.store.saveTrace(state.detail);
    this.queueSpan(span);
    return span;
  }

  private addEvent(
    state: ActiveTraceState,
    eventType: ObservabilityEventType,
    options: {
      spanId?: string;
      parentSpanId?: string;
      timestamp?: number;
      payload?: unknown;
      source?: ObservabilityEvent['source'];
      metadata?: Record<string, unknown>;
    } = {},
  ): ObservabilityEvent {
    const settings = this.store.getSettings();
    const sequence = ++state.sequence;
    const event: ObservabilityEvent = {
      eventId: randomUUID(),
      traceId: state.detail.trace.traceId,
      spanId: options.spanId,
      parentSpanId: options.parentSpanId,
      sessionId: state.detail.trace.sessionId,
      sequence,
      eventType,
      timestamp: options.timestamp ?? Date.now(),
      payload:
        options.payload === undefined
          ? undefined
          : sanitizeValue(options.payload, {
              redactSecrets: settings.redactSecrets,
              maxStringLength: 4_000,
              maxArrayLength: 50,
            }),
      source: options.source ?? 'observability',
      metadata: options.metadata,
    };
    state.detail.events.push(event);
    if (state.detail.events.length > MAX_EVENTS_PER_TRACE) {
      // Keep the original start events and the newest tail.
      state.detail.events.splice(2, state.detail.events.length - MAX_EVENTS_PER_TRACE);
    }
    this.store.saveTrace(state.detail);
    this.queueEvent(event);
    return event;
  }

  private addUsage(
    state: ActiveTraceState,
    spanId: string,
    provider: string | undefined,
    model: string | undefined,
    usage: ObservabilityUsage,
  ): void {
    const record: UsageRecord = {
      ...usage,
      usageId: randomUUID(),
      traceId: state.detail.trace.traceId,
      spanId,
      sessionId: state.detail.trace.sessionId,
      provider,
      model,
      timestamp: Date.now(),
    };
    state.detail.usage.push(record);
    this.recomputeTraceTotals(state);
    this.queueUsage(state);
  }

  /**
   * Turn a plugin's reported sub-steps into child spans of the tool span.
   *
   * Offsets are relative to the tool call start (`at`), or laid out
   * sequentially when the plugin only reports durations. Bounds are clamped
   * to the tool span so the integrity check's parent/child time rules hold.
   */
  private recordToolOps(
    state: ActiveTraceState,
    input: {
      toolSpanId: string;
      toolCallId: string;
      toolName: string;
      startTime: number;
      endTime: number;
      ops: Array<{ name: string; ms?: number; at?: number; meta?: string }>;
    },
  ): void {
    let cursor = input.startTime;
    for (const op of input.ops) {
      if (state.detail.spans.length >= MAX_ACTIVE_SPANS) break;
      const rel =
        op.at !== undefined
          ? Math.max(0, op.at)
          : Math.max(0, cursor - input.startTime);
      const start = Math.min(input.endTime, input.startTime + rel);
      const duration = Math.min(
        Math.max(0, op.ms ?? 0),
        Math.max(0, input.endTime - start),
      );
      try {
        this.startSpan(state, {
          type: 'custom',
          name: op.name,
          parentSpanId: input.toolSpanId,
          startTime: start,
          endTime: start + duration,
          duration,
          status: 'completed',
          metadata: {
            kind: 'tool-op',
            toolCallId: input.toolCallId,
            toolName: input.toolName,
            ...(op.meta ? { detail: op.meta } : {}),
          },
        });
      } catch {
        // Span caps must never break tool recording.
        break;
      }
      cursor = start + duration;
    }
  }

  /** Sum tool output token estimates onto the trace (derived, not provider-reported). */
  private recomputeToolOutputEstimate(state: ActiveTraceState): void {
    let sum = 0;
    for (const tool of state.detail.toolExecutions) {
      const value = tool.metadata?.outputTokensEst;
      if (typeof value === 'number' && Number.isFinite(value)) sum += value;
    }
    state.detail.trace.toolOutputTokensEst = sum;
  }

  private recomputeTraceTotals(state: ActiveTraceState): void {
    this.recomputeToolOutputEstimate(state);
    const trace = state.detail.trace;
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let total = 0;
    let cost = 0;
    let hasCost = false;
    const sources = new Set<ObservabilityUsage['usageSource']>();
    for (const usage of state.detail.usage) {
      input += usage.inputTokens;
      output += usage.outputTokens;
      cacheRead += usage.cacheReadTokens;
      cacheWrite += usage.cacheWriteTokens;
      total += usage.totalTokens;
      const value = usage.actualCost ?? usage.estimatedCost;
      if (typeof value === 'number') {
        cost += value;
        hasCost = true;
      }
      sources.add(usage.usageSource);
    }
    trace.totalInputTokens = input;
    trace.totalOutputTokens = output;
    trace.totalCacheReadTokens = cacheRead;
    trace.totalCacheWriteTokens = cacheWrite;
    trace.totalTokens = total;
    trace.totalCost = hasCost ? cost : undefined;
    if (sources.size === 0) trace.costSource = 'unavailable';
    else if (sources.size === 1) {
      const only = [...sources][0];
      trace.costSource =
        only === 'provider-reported'
          ? 'provider-reported'
          : only === 'catalog-estimate'
            ? 'catalog-estimate'
            : 'unavailable';
    } else trace.costSource = 'mixed';
  }

  private finalizeTrace(state: ActiveTraceState, status: TraceStatus, endedBy: string): void {
    const trace = state.detail.trace;
    const endWall = Date.now();
    if (state.currentLlm) {
      const finishStatus: SpanStatus =
        status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'failed';
      this.finishLlmSpan(state, {
        status: finishStatus,
        timestamp: endWall,
        llm: state.currentLlm,
        error: { type: 'Interrupted', message: `Trace ended (${endedBy})` },
      });
    }
    for (const [callId, active] of [...state.activeTools]) {
      state.activeTools.delete(callId);
      const span = this.endSpan(state, active.spanId, {
        status: status === 'cancelled' ? 'cancelled' : 'failed',
        endTime: endWall,
        error: { type: 'Interrupted', message: `Tool did not finish before trace ended (${endedBy})` },
      });
      const execution = state.detail.toolExecutions.find(
        (item) => item.toolExecutionId === active.executionId,
      );
      if (execution) {
        execution.status = status === 'cancelled' ? 'cancelled' : 'failed';
        execution.endTime = endWall;
        execution.duration = span?.duration;
        execution.error = { type: 'Interrupted', message: 'Tool did not finish before trace ended' };
      }
    }
    if (state.retry) {
      this.endSpan(state, state.retry.spanId, {
        status: status === 'cancelled' ? 'cancelled' : 'failed',
        endTime: endWall,
      });
      state.retry = undefined;
    }
    if (state.compaction) {
      this.endSpan(state, state.compaction.spanId, {
        status: status === 'cancelled' ? 'cancelled' : 'failed',
        endTime: endWall,
      });
      state.compaction = undefined;
    }
    if (state.currentTurn) {
      this.endSpan(state, state.currentTurn.spanId, {
        status: status === 'failed' ? 'failed' : status === 'cancelled' ? 'cancelled' : 'completed',
        endTime: endWall,
        metadata: { closedBy: 'trace-finalize' },
      });
      state.currentTurn = undefined;
    }
    trace.status = status;
    trace.endTime = endWall;
    trace.duration = Math.max(0, performance.now() - state.traceStartMono);
    trace.metadata = {
      ...(trace.metadata ?? {}),
      endedBy,
    };
    const outputAllowed = this.store.getSettings().savePromptPayloads;
    if (outputAllowed && state.lastAssistantOutput !== undefined) {
      trace.output = state.lastAssistantOutput;
    } else if (!outputAllowed) {
      trace.output = null;
    }
    const agentSpan = this.findSpan(state, state.agentSpanId);
    if (agentSpan) {
      agentSpan.status = status === 'failed' ? 'failed' : status === 'cancelled' ? 'cancelled' : 'completed';
      agentSpan.endTime = endWall;
      agentSpan.duration = trace.duration;
      state.spanMono.delete(agentSpan.spanId);
      this.queueSpan(agentSpan);
    }
    this.addEvent(state, 'agent.completed', {
      spanId: state.agentSpanId,
      timestamp: endWall,
      payload: {
        status,
        errorCount: trace.errorCount,
        llmCalls: trace.llmCalls,
        toolCalls: trace.toolCalls,
        durationMs: trace.duration,
      },
    });
    const terminalType: ObservabilityEventType =
      status === 'failed' ? 'trace.failed' : 'trace.completed';
    this.addEvent(state, terminalType, {
      spanId: state.agentSpanId,
      timestamp: endWall,
      payload: {
        status,
        durationMs: trace.duration,
        totalTokens: trace.totalTokens,
        totalCost: trace.totalCost ?? null,
        errorCount: trace.errorCount,
      },
    });
    trace.integrity = checkTraceIntegrity(state.detail);
    this.queueTrace(trace);
    this.active.delete(trace.sessionId === 'default' ? 'default' : trace.sessionId);
    // Some traces can be keyed by a different session key than trace.sessionId
    // (they are equal today, but keep removal robust).
    for (const [key, value] of this.active) {
      if (value === state) this.active.delete(key);
    }
    this.store.saveTrace(state.detail, true);
    this.flushPush();
    void this.store.prune().catch(() => undefined);
  }

  // ── Push batching ────────────────────────────────────────────────────

  private queueTrace(trace: ObservabilityTrace): void {
    this.pendingTrace = { ...trace };
    this.schedulePush();
  }

  private queueSpan(span: ObservabilitySpan): void {
    this.pendingSpans.set(span.spanId, { ...span });
    this.schedulePush();
  }

  private queueEvent(event: ObservabilityEvent): void {
    this.pendingEvents.push(event);
    this.schedulePush();
  }

  private queueUsage(state: ActiveTraceState): void {
    const trace = state.detail.trace;
    this.pendingUsage.set(trace.traceId, {
      traceId: trace.traceId,
      sessionId: trace.sessionId,
      totals: {
        inputTokens: trace.totalInputTokens,
        outputTokens: trace.totalOutputTokens,
        cacheReadTokens: trace.totalCacheReadTokens,
        cacheWriteTokens: trace.totalCacheWriteTokens,
        totalTokens: trace.totalTokens,
        cost: trace.totalCost,
        costSource: trace.costSource,
      },
    });
    this.schedulePush();
  }

  private schedulePush(): void {
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      this.flushPush();
    }, PUSH_FLUSH_MS);
    this.pushTimer.unref?.();
  }

  private warn(where: string, error: unknown): void {
    console.warn(
      `[observability] ${where} failed:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Normalize pi-ai's Usage shape. Provider-reported billed cost and catalog
 * estimates are kept distinct; neither is invented when absent.
 */
function isHttpCaptureFinal(capture: ObservabilityHttpCapture): boolean {
  if (capture.error) return true;
  if (capture.attempts.length === 0) return true;
  return capture.attempts.every(
    (attempt) =>
      attempt.response?.completedAt !== undefined ||
      attempt.response?.error !== undefined ||
      attempt.response?.status === undefined,
  );
}

function httpMetadataPatch(
  existing: Record<string, unknown> | undefined,
  capture: ObservabilityHttpCapture,
): Record<string, unknown> {
  const last = capture.attempts[capture.attempts.length - 1];
  return {
    ...(existing ?? {}),
    httpRequestId: capture.requestId,
    httpStatus: last?.response?.status ?? capture.response?.status,
    httpAttempts: capture.attempts.length,
    httpCapturedVia: capture.capturedVia,
    httpUrl: last?.request.url,
    httpDurationMs: last?.response?.durationMs,
  };
}

/**
 * Apply user privacy settings and redaction to a raw HTTP capture before it
 * is stored or sent to the renderer. Headers/query secrets are already masked
 * by the capture helper; body text follows savePromptPayloads/redactSecrets.
 */
export function sanitizeHttpCapture(
  capture: ObservabilityHttpCapture,
  settings: ObservabilitySettings,
): ObservabilityHttpCapture {
  const saveBodies = settings.savePromptPayloads;
  const redact = settings.redactSecrets;
  const bodyText = (text: string | null | undefined): string | null | undefined => {
    if (text === undefined || text === null) return text;
    return redact ? redactText(text) : text;
  };
  const attempts: ObservabilityHttpAttempt[] = capture.attempts.map((attempt) => {
    const request: ObservabilityHttpRequest = {
      ...attempt.request,
      headers: { ...attempt.request.headers },
      body: saveBodies ? bodyText(attempt.request.body) : attempt.request.body === undefined ? undefined : null,
      bodyOmitted: saveBodies ? attempt.request.bodyOmitted : attempt.request.body !== undefined ? true : attempt.request.bodyOmitted,
    };
    const response: ObservabilityHttpResponse | undefined = attempt.response
      ? {
          ...attempt.response,
          headers: { ...attempt.response.headers },
          body: saveBodies ? bodyText(attempt.response.body) : attempt.response.body === undefined ? undefined : null,
          bodyOmitted: saveBodies ? attempt.response.bodyOmitted : attempt.response.body !== undefined ? true : attempt.response.bodyOmitted,
        }
      : undefined;
    return { request, response };
  });
  return {
    ...capture,
    attempts,
    requestPayload:
      saveBodies && capture.requestPayload !== undefined
        ? redact
          ? redactText(capture.requestPayload)
          : capture.requestPayload
        : undefined,
    requestPayloadOmitted: saveBodies ? capture.requestPayloadOmitted : capture.requestPayload !== undefined ? true : capture.requestPayloadOmitted,
    response: capture.response ? { ...capture.response, headers: { ...capture.response.headers } } : undefined,
  };
}

export function normalizeUsage(raw: unknown): ObservabilityUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const usage = raw as Record<string, unknown>;
  const n = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
  const inputTokens = n(usage.input ?? usage.inputTokens);
  const outputTokens = n(usage.output ?? usage.outputTokens);
  const cacheReadTokens = n(usage.cacheRead ?? usage.cacheReadTokens);
  const cacheWriteTokens = n(usage.cacheWrite ?? usage.cacheWriteTokens);
  const totalTokens =
    typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
      ? Math.max(0, usage.totalTokens)
      : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const cost = usage.cost;
  let costTotal: number | undefined;
  let fromProvider = false;
  if (typeof cost === 'number' && Number.isFinite(cost)) {
    costTotal = cost;
  } else if (cost && typeof cost === 'object') {
    const obj = cost as Record<string, unknown>;
    if (typeof obj.total === 'number' && Number.isFinite(obj.total)) costTotal = obj.total;
    fromProvider = obj.totalFromProvider === true;
  }
  const usageSource: ObservabilityUsage['usageSource'] =
    costTotal !== undefined
      ? fromProvider
        ? 'provider-reported'
        : 'catalog-estimate'
      : 'unavailable';
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    estimatedCost: costTotal !== undefined && !fromProvider ? costTotal : undefined,
    actualCost: costTotal !== undefined && fromProvider ? costTotal : undefined,
    currency: 'USD',
    usageSource,
  };
}
