/**
 * Renderer-side access to the Agent Developer Tools observability bridge.
 *
 * The preload exposes a narrow `electronAPI.observability` namespace backed by
 * main-process IPC. In the web build (or before preload is ready) the bridge is
 * absent and the UI shows a clear empty state instead of crashing.
 */

import type {
  ContextSnapshot,
  ObservabilityContextDiff,
  ObservabilityContextSnapshotSummary,
  ObservabilityEvaluation,
  ObservabilityEvent,
  ObservabilityEventQuery,
  ObservabilityEventQueryResult,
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

export interface ObservabilityUsageUpdated {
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

interface ObservabilityBridge {
  getTraces(query?: ObservabilityTraceQuery): Promise<ObservabilityTraceListResult>;
  getTraceDetail(traceId: string): Promise<ObservabilityTraceDetail | null>;
  getTraceSpans(traceId: string): Promise<ObservabilitySpan[]>;
  getTraceEvents(traceId: string): Promise<ObservabilityEvent[]>;
  getContextSnapshots(traceId: string): Promise<ObservabilityContextSnapshotSummary[]>;
  getContextSnapshotDetail(snapshotId: string): Promise<ContextSnapshot | null>;
  getContextDiff(input: {
    traceId?: string;
    fromSnapshotId?: string;
    toSnapshotId: string;
    sessionWide?: boolean;
  }): Promise<ObservabilityContextDiff | null>;
  getToolExecutionDetail(toolExecutionId: string): Promise<ToolExecution | null>;
  getUsageStats(query?: { sessionId?: string; from?: number; to?: number }): Promise<ObservabilityUsageStats>;
  getSessionTraces(sessionId: string, limit?: number): Promise<ObservabilityTrace[]>;
  getSessionTrajectory: (
    sessionId: string,
    limit?: number,
  ) => Promise<ObservabilitySessionTrajectory | null>;
  searchEvents(query?: ObservabilityEventQuery): Promise<ObservabilityEventQueryResult>;
  exportTrace(traceId: string): Promise<{ traceId: string; json: string | null }>;
  clearTraceData(): Promise<{ cleared: number }>;
  evaluateTrace(traceId: string): Promise<{ trace: ObservabilityTrace; evaluation: ObservabilityEvaluation }>;
  setTraceFeedback(
    traceId: string,
    patch: { rating?: 'up' | 'down' | null; note?: string },
  ): Promise<{ trace: ObservabilityTrace; evaluation: ObservabilityEvaluation }>;
  getSettings(): Promise<ObservabilitySettings>;
  updateSettings(patch: Partial<ObservabilitySettings>): Promise<ObservabilitySettings>;
  getToolQuery(query?: {
    sessionId?: string;
    from?: number;
    to?: number;
    search?: string;
    limit?: number;
    onlyBrowser?: boolean;
  }): Promise<ObservabilityToolQueryResult>;
  getLlmQuery(query?: {
    sessionId?: string;
    from?: number;
    to?: number;
    search?: string;
    limit?: number;
  }): Promise<ObservabilityLlmQueryResult>;
  onEvent(callback: (event: ObservabilityEvent) => void): () => void;
  onTraceUpdated(callback: (trace: ObservabilityTrace) => void): () => void;
  onSpanUpdated(callback: (span: ObservabilitySpan) => void): () => void;
  onUsageUpdated(callback: (payload: ObservabilityUsageUpdated) => void): () => void;
}

function bridge(): ObservabilityBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  const api = (window as unknown as { electronAPI?: { observability?: ObservabilityBridge } })
    .electronAPI;
  return api?.observability;
}

export function isObservabilityAvailable(): boolean {
  return bridge() !== undefined;
}

function requireBridge(): ObservabilityBridge {
  const b = bridge();
  if (!b) throw new Error('Developer Tools requires the desktop application.');
  return b;
}

export const observabilityApi = {
  getTraces: (query?: ObservabilityTraceQuery) => requireBridge().getTraces(query),
  getTraceDetail: (traceId: string) => requireBridge().getTraceDetail(traceId),
  getTraceSpans: (traceId: string) => requireBridge().getTraceSpans(traceId),
  getTraceEvents: (traceId: string) => requireBridge().getTraceEvents(traceId),
  getContextSnapshots: (traceId: string) => requireBridge().getContextSnapshots(traceId),
  getContextSnapshotDetail: (snapshotId: string) =>
    requireBridge().getContextSnapshotDetail(snapshotId),
  getContextDiff: (input: {
    traceId?: string;
    fromSnapshotId?: string;
    toSnapshotId: string;
    sessionWide?: boolean;
  }) => requireBridge().getContextDiff(input),
  getToolExecutionDetail: (toolExecutionId: string) =>
    requireBridge().getToolExecutionDetail(toolExecutionId),
  getUsageStats: (query?: { sessionId?: string; from?: number; to?: number }) =>
    requireBridge().getUsageStats(query),
  getSessionTraces: (sessionId: string, limit?: number) =>
    requireBridge().getSessionTraces(sessionId, limit),
  getSessionTrajectory: (sessionId: string, limit?: number) =>
    requireBridge().getSessionTrajectory(sessionId, limit),
  searchEvents: (query?: ObservabilityEventQuery) => requireBridge().searchEvents(query),
  exportTrace: (traceId: string) => requireBridge().exportTrace(traceId),
  clearTraceData: () => requireBridge().clearTraceData(),
  evaluateTrace: (traceId: string) => requireBridge().evaluateTrace(traceId),
  setTraceFeedback: (traceId: string, patch: { rating?: 'up' | 'down' | null; note?: string }) =>
    requireBridge().setTraceFeedback(traceId, patch),
  getSettings: () => requireBridge().getSettings(),
  updateSettings: (patch: Partial<ObservabilitySettings>) =>
    requireBridge().updateSettings(patch),
  getToolQuery: (query?: {
    sessionId?: string;
    from?: number;
    to?: number;
    search?: string;
    limit?: number;
    onlyBrowser?: boolean;
  }) => requireBridge().getToolQuery(query),
  getLlmQuery: (query?: {
    sessionId?: string;
    from?: number;
    to?: number;
    search?: string;
    limit?: number;
  }) => requireBridge().getLlmQuery(query),
  subscribe(handlers: {
    onEvent?: (event: ObservabilityEvent) => void;
    onTraceUpdated?: (trace: ObservabilityTrace) => void;
    onSpanUpdated?: (span: ObservabilitySpan) => void;
    onUsageUpdated?: (payload: ObservabilityUsageUpdated) => void;
  }): () => void {
    const b = bridge();
    if (!b) return () => undefined;
    const offs: Array<() => void> = [];
    if (handlers.onEvent) offs.push(b.onEvent(handlers.onEvent));
    if (handlers.onTraceUpdated) offs.push(b.onTraceUpdated(handlers.onTraceUpdated));
    if (handlers.onSpanUpdated) offs.push(b.onSpanUpdated(handlers.onSpanUpdated));
    if (handlers.onUsageUpdated) offs.push(b.onUsageUpdated(handlers.onUsageUpdated));
    return () => {
      for (const off of offs) {
        try {
          off();
        } catch {
          /* best-effort */
        }
      }
    };
  },
};
