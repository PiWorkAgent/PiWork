/**
 * ObservabilityService — the composition facade used by main-process wiring
 * and IPC. Owns the store + TraceManager and exposes the narrow, validated
 * operations the renderer (and tests) call.
 */

import type {
  ContextSnapshot,
  ObservabilityAiEvaluation,
  ObservabilityContextDiff,
  ObservabilityContextDiffQuery,
  ObservabilityEvaluation,
  ObservabilityHumanFeedback,
  ObservabilityContextSnapshotSummary,
  ObservabilityEventQuery,
  ObservabilityEventQueryResult,
  ObservabilityHttpCapture,
  ObservabilityLlmQueryResult,
  ObservabilitySessionTrajectory,
  ObservabilitySettings,
  ObservabilitySpan,
  ObservabilityToolQueryResult,
  ObservabilityTrace,
  ObservabilityTraceDetail,
  ObservabilityTraceListResult,
  ObservabilityTraceQuery,
  ObservabilityUsageStats,
  ToolExecution,
} from '@pi/types';
import type {
  ModelRequestStartInfo,
  PromptSubmittedInfo,
  RunSettledInfo,
  SessionEventInfo,
} from '@pi/sdk-wrapper/adapters';
import { ObservabilityStore } from './store.js';
import { TraceManager, type ObservabilityPushMessage } from './trace-manager.js';
import {
  EVALUATION_PROMPT_VERSION,
  EVALUATION_SYSTEM_PROMPT,
  buildEvaluationPrompt,
  extractTraceInputText,
  extractTraceOutputText,
  parseEvaluationResponse,
} from './evaluation.js';

/** Minimal evaluator surface (TextModelClient satisfies it). */
export interface TraceEvaluatorClient {
  complete(input: {
    prompt: string;
    system?: string;
    maxTokens?: number;
    temperature?: number;
    timeoutMs?: number;
  }): Promise<{ text: string; model?: string; usage?: { inputTokens: number; outputTokens: number } | null }>;
}

export type ObservabilityStatsQuery = { sessionId?: string; from?: number; to?: number };

export class ObservabilityService {
  readonly store: ObservabilityStore;
  readonly manager: TraceManager;

  private readonly evaluating = new Set<string>();

  constructor(
    rootDir: string,
    private readonly evaluator?: TraceEvaluatorClient,
  ) {
    this.store = new ObservabilityStore(rootDir);
    this.manager = new TraceManager(this.store);
  }

  async init(): Promise<void> {
    await this.store.init();
  }

  onPush(listener: (message: ObservabilityPushMessage) => void): () => void {
    return this.manager.onPush(listener);
  }

  // Runtime hooks (called by the composition root / chat adapter).
  promptSubmitted(info: PromptSubmittedInfo): void {
    this.manager.handlePromptSubmitted(info);
  }

  sessionEvent(info: SessionEventInfo): void {
    this.manager.handleSessionEvent(info);
  }

  modelRequestStart(info: ModelRequestStartInfo): void {
    this.manager.handleModelRequestStart(info);
  }

  modelHttpCapture(info: ObservabilityHttpCapture): void {
    this.manager.handleModelHttpCapture(info);
  }

  runSettled(info: RunSettledInfo): void {
    this.manager.handleRunSettled(info);
  }

  async dispose(): Promise<void> {
    this.manager.finalizeAll('app-quit');
    await this.store.flushAll();
  }

  // Queries.
  listTraces(query: ObservabilityTraceQuery = {}): ObservabilityTraceListResult {
    return this.store.listTraces(query);
  }

  getTraceDetail(traceId: string): ObservabilityTraceDetail | null {
    return this.store.getTraceDetail(traceId) ?? null;
  }

  getTraceSpans(traceId: string): ObservabilitySpan[] {
    return this.store.getTraceSpans(traceId);
  }

  getTraceEvents(traceId: string): ObservabilityTraceDetail['events'] {
    return this.store.getTraceEvents(traceId);
  }

  getSessionTraces(sessionId: string, limit = 100): ObservabilityTrace[] {
    return this.store.listTraces({ sessionId, limit }).traces;
  }

  getSessionTrajectory(sessionId: string, limit = 100): ObservabilitySessionTrajectory | null {
    return this.store.getSessionTrajectory(sessionId, limit) ?? null;
  }

  getContextSnapshots(traceId: string): ObservabilityContextSnapshotSummary[] {
    return this.store.getContextSnapshots(traceId);
  }

  getContextSnapshotDetail(snapshotId: string): ContextSnapshot | null {
    return this.store.getContextSnapshotDetail(snapshotId) ?? null;
  }

  getContextDiff(input: ObservabilityContextDiffQuery): ObservabilityContextDiff | null {
    return this.store.getContextDiff(input) ?? null;
  }

  getToolExecutionDetail(toolExecutionId: string): ToolExecution | null {
    return this.store.getToolExecutionDetail(toolExecutionId) ?? null;
  }

  getUsageStats(query: ObservabilityStatsQuery = {}): ObservabilityUsageStats {
    return this.store.getUsageStats(query);
  }

  getToolQuery(
    query: ObservabilityStatsQuery & { search?: string; limit?: number; onlyBrowser?: boolean } = {},
  ): ObservabilityToolQueryResult {
    return this.store.getToolQuery(query);
  }

  getLlmQuery(
    query: ObservabilityStatsQuery & { search?: string; limit?: number } = {},
  ): ObservabilityLlmQueryResult {
    return this.store.getLlmQuery(query);
  }

  searchEvents(query: ObservabilityEventQuery = {}): ObservabilityEventQueryResult {
    return this.store.searchEvents(query);
  }

  exportTrace(traceId: string): string | null {
    return this.store.exportTrace(traceId) ?? null;
  }

  async evaluateTrace(traceId: string): Promise<{
    trace: ObservabilityTrace;
    evaluation: ObservabilityEvaluation;
  }> {
    const detail = this.store.getTraceDetail(traceId);
    if (!detail) throw new Error('Trace 不存在');
    if (this.evaluating.has(traceId)) throw new Error('该 Trace 正在评估中，请稍候');
    if (!this.evaluator) {
      throw new Error('未配置可用的 AI 模型，请先在设置中配置模型');
    }
    const inputText = extractTraceInputText(detail).trim();
    const outputText = extractTraceOutputText(detail).trim();
    // Allow evaluations when at least one side has content: failed/aborted runs
    // legitimately have no final answer, and image-only prompts are represented
    // by a synthesized input description in buildEvaluationPrompt.
    if (!inputText && !outputText) {
      throw new Error('未保存 Prompt 或回答内容，无法进行 AI 评估（请在设置中开启保存 Prompt / Message 载荷）');
    }
    this.evaluating.add(traceId);
    const startedAt = Date.now();
    try {
      const result = await this.evaluator.complete({
        system: EVALUATION_SYSTEM_PROMPT,
        prompt: buildEvaluationPrompt(detail),
        maxTokens: 2048,
        temperature: 0.1,
        timeoutMs: 60_000,
      });
      const parsed = parseEvaluationResponse(result.text);
      const ai: ObservabilityAiEvaluation = {
        status: 'completed',
        model: result.model,
        overallScore: parsed.overallScore,
        summary: parsed.summary,
        dimensions: parsed.dimensions,
        ...(parsed.issues ? { issues: parsed.issues } : {}),
        promptVersion: EVALUATION_PROMPT_VERSION,
        createdAt: Date.now(),
        durationMs: Date.now() - startedAt,
      };
      const evaluation: ObservabilityEvaluation = {
        ...(detail.trace.evaluation ?? {}),
        ai,
      };
      const updated = this.store.updateTraceEvaluation(traceId, evaluation);
      if (updated) this.manager.notifyTraceUpdated(updated);
      return { trace: updated?.trace ?? detail.trace, evaluation };
    } catch (error) {
      throw new Error(`AI 评估失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.evaluating.delete(traceId);
    }
  }

  async setTraceFeedback(
    traceId: string,
    patch: { rating?: 'up' | 'down' | null; note?: string },
  ): Promise<{ trace: ObservabilityTrace; evaluation: ObservabilityEvaluation }> {
    const detail = this.store.getTraceDetail(traceId);
    if (!detail) throw new Error('Trace 不存在');
    const previous: ObservabilityHumanFeedback = detail.trace.evaluation?.human ?? {
      rating: null,
      note: '',
    };
    const human: ObservabilityHumanFeedback = {
      ...previous,
      ...(Object.prototype.hasOwnProperty.call(patch, 'rating')
        ? { rating: patch.rating ?? null }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(patch, 'note')
        ? { note: String(patch.note ?? '').trim().slice(0, 2_000) }
        : {}),
      updatedAt: Date.now(),
    };
    const evaluation: ObservabilityEvaluation = {
      ...(detail.trace.evaluation ?? {}),
      human,
    };
    const updated = this.store.updateTraceEvaluation(traceId, evaluation);
    if (updated) this.manager.notifyTraceUpdated(updated);
    return { trace: updated?.trace ?? detail.trace, evaluation };
  }

  async clearTraceData(): Promise<{ cleared: number }> {
    this.manager.finalizeAll('cleared');
    const cleared = await this.store.clearAll();
    return { cleared };
  }

  getSettings(): ObservabilitySettings {
    return this.store.getSettings();
  }

  async updateSettings(patch: Partial<ObservabilitySettings>): Promise<ObservabilitySettings> {
    const next = await this.store.updateSettings(patch);
    await this.store.prune();
    return next;
  }
}

