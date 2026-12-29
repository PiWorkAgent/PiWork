/**
 * Electron IPC surface for the Developer Tools (observability) module.
 *
 * Only main-process queries: no arbitrary SQL, no filesystem paths, no writes
 * to the agent runtime. Every handler validates its sender (the shell renderer
 * of a known window) and whitelists/normalizes its parameters.
 */

import { ipcMain } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  ObservabilityEventQuery,
  ObservabilitySettings,
  ObservabilityTraceQuery,
  TraceStatus,
} from '@pi/types';
import { windows } from '@main/windows';
import { hostWindowOf } from '@main/ipc/guard';
import type { ObservabilityService, ObservabilityStatsQuery } from './service.js';
import type { ObservabilityPushMessage } from './trace-manager.js';

const PUSH_CHANNELS: Record<ObservabilityPushMessage['channel'], string> = {
  event: 'pi:observability:event',
  'trace-updated': 'pi:observability:trace-updated',
  'span-updated': 'pi:observability:span-updated',
  'usage-updated': 'pi:observability:usage-updated',
};

function optString(value: unknown, max = 512): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function parseTraceQuery(raw: unknown): ObservabilityTraceQuery {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const status = optString(input.status) as TraceStatus | undefined;
  const sortRaw = optString(input.sort);
  const sort =
    sortRaw === 'oldest' || sortRaw === 'duration' || sortRaw === 'tokens'
      ? sortRaw
      : sortRaw === 'newest'
        ? 'newest'
        : undefined;
  return {
    sessionId: optString(input.sessionId, 2048),
    status: status === 'running' || status === 'completed' || status === 'failed' || status === 'cancelled' ? status : undefined,
    search: optString(input.search, 200),
    from: optNumber(input.from),
    to: optNumber(input.to),
    limit: clampInt(input.limit, 50, 1, 500),
    offset: clampInt(input.offset, 0, 0, 10_000_000),
    sort,
  };
}

function parseEventQuery(raw: unknown): ObservabilityEventQuery {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    traceId: optString(input.traceId, 256),
    sessionId: optString(input.sessionId, 2048),
    eventType: optString(input.eventType, 100) as ObservabilityEventQuery['eventType'],
    search: optString(input.search, 200),
    from: optNumber(input.from),
    to: optNumber(input.to),
    limit: clampInt(input.limit, 200, 1, 1000),
    offset: clampInt(input.offset, 0, 0, 10_000_000),
  };
}

function parseStatsQuery(raw: unknown): ObservabilityStatsQuery {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    sessionId: optString(input.sessionId, 2048),
    from: optNumber(input.from),
    to: optNumber(input.to),
  };
}

function parseListQuery(
  raw: unknown,
): ObservabilityStatsQuery & { search?: string; limit?: number; onlyBrowser?: boolean } {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    ...parseStatsQuery(input),
    search: optString(input.search, 200),
    limit: clampInt(input.limit, 30, 1, 100),
    onlyBrowser: optBool(input.onlyBrowser),
  };
}

function parseSettingsPatch(raw: unknown): Partial<ObservabilitySettings> {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const patch: Partial<ObservabilitySettings> = {};
  const enabled = optBool(input.enabled);
  if (enabled !== undefined) patch.enabled = enabled;
  const savePromptPayloads = optBool(input.savePromptPayloads);
  if (savePromptPayloads !== undefined) patch.savePromptPayloads = savePromptPayloads;
  const saveToolPayloads = optBool(input.saveToolPayloads);
  if (saveToolPayloads !== undefined) patch.saveToolPayloads = saveToolPayloads;
  const redactSecrets = optBool(input.redactSecrets);
  if (redactSecrets !== undefined) patch.redactSecrets = redactSecrets;
  const retentionDays = optNumber(input.retentionDays);
  if (retentionDays !== undefined) patch.retentionDays = retentionDays;
  const maxTraces = optNumber(input.maxTraces);
  if (maxTraces !== undefined) patch.maxTraces = maxTraces;
  return patch;
}

function requireString(value: unknown, field: string): string {
  const text = optString(value, 4096);
  if (!text) throw new Error(`observability: missing ${field}`);
  return text;
}

export function registerObservabilityIpc(service: ObservabilityService): () => void {
  const handle = (
    channel: string,
    handler: (payload: unknown, event: IpcMainInvokeEvent) => unknown,
  ): void => {
    ipcMain.handle(channel, (event, payload) => {
      if (!hostWindowOf(event)) throw new Error('untrusted IPC sender');
      return handler(payload, event);
    });
  };

  handle('pi:observability:get-traces', (payload) => service.listTraces(parseTraceQuery(payload)));

  handle('pi:observability:get-trace-detail', (payload) => {
    const input = payload as { traceId?: unknown } | undefined;
    return service.getTraceDetail(requireString(input?.traceId, 'traceId'));
  });

  handle('pi:observability:get-trace-spans', (payload) => {
    const input = payload as { traceId?: unknown } | undefined;
    return service.getTraceSpans(requireString(input?.traceId, 'traceId'));
  });

  handle('pi:observability:get-trace-events', (payload) => {
    const input = payload as { traceId?: unknown } | undefined;
    return service.getTraceEvents(requireString(input?.traceId, 'traceId'));
  });

  handle('pi:observability:get-context-snapshots', (payload) => {
    const input = payload as { traceId?: unknown } | undefined;
    return service.getContextSnapshots(requireString(input?.traceId, 'traceId'));
  });

  handle('pi:observability:get-context-snapshot-detail', (payload) => {
    const input = payload as { snapshotId?: unknown } | undefined;
    return service.getContextSnapshotDetail(requireString(input?.snapshotId, 'snapshotId'));
  });

  handle('pi:observability:get-context-diff', (payload) => {
    const input = payload as
      | {
          traceId?: unknown;
          fromSnapshotId?: unknown;
          toSnapshotId?: unknown;
          sessionWide?: unknown;
        }
      | undefined;
    return service.getContextDiff({
      traceId: optString(input?.traceId, 256),
      fromSnapshotId: optString(input?.fromSnapshotId, 256),
      toSnapshotId: requireString(input?.toSnapshotId, 'toSnapshotId'),
      sessionWide: optBool(input?.sessionWide) === true,
    });
  });

  handle('pi:observability:get-tool-execution-detail', (payload) => {
    const input = payload as { toolExecutionId?: unknown } | undefined;
    return service.getToolExecutionDetail(requireString(input?.toolExecutionId, 'toolExecutionId'));
  });

  handle('pi:observability:get-usage-stats', (payload) => service.getUsageStats(parseStatsQuery(payload)));

  handle('pi:observability:get-session-traces', (payload) => {
    const input = payload as { sessionId?: unknown; limit?: unknown } | undefined;
    const sessionId = requireString(input?.sessionId, 'sessionId');
    return service.getSessionTraces(sessionId, clampInt(input?.limit, 100, 1, 500));
  });

  handle('pi:observability:get-session-trajectory', (payload) => {
    const input = payload as { sessionId?: unknown; limit?: unknown } | undefined;
    const sessionId = requireString(input?.sessionId, 'sessionId');
    return service.getSessionTrajectory(sessionId, clampInt(input?.limit, 100, 1, 500));
  });

  handle('pi:observability:search-events', (payload) => service.searchEvents(parseEventQuery(payload)));

  handle('pi:observability:export-trace', (payload) => {
    const input = payload as { traceId?: unknown } | undefined;
    const traceId = requireString(input?.traceId, 'traceId');
    return { traceId, json: service.exportTrace(traceId) };
  });

  handle('pi:observability:evaluate-trace', (payload) => {
    const input = payload as { traceId?: unknown } | undefined;
    return service.evaluateTrace(requireString(input?.traceId, 'traceId'));
  });

  handle('pi:observability:set-trace-feedback', (payload) => {
    const input = payload as
      | { traceId?: unknown; rating?: unknown; note?: unknown }
      | undefined;
    const traceId = requireString(input?.traceId, 'traceId');
    const patch: { rating?: 'up' | 'down' | null; note?: string } = {};
    if (input && Object.prototype.hasOwnProperty.call(input, 'rating')) {
      const rating = input.rating;
      if (rating === 'up' || rating === 'down' || rating === null) patch.rating = rating;
      else throw new Error('observability: invalid rating');
    }
    if (input && Object.prototype.hasOwnProperty.call(input, 'note')) {
      if (typeof input.note !== 'string') throw new Error('observability: invalid note');
      patch.note = input.note;
    }
    return service.setTraceFeedback(traceId, patch);
  });

  handle('pi:observability:clear-trace-data', () => service.clearTraceData());

  handle('pi:observability:get-settings', () => service.getSettings());

  handle('pi:observability:update-settings', (payload) =>
    service.updateSettings(parseSettingsPatch(payload)),
  );

  handle('pi:observability:get-tool-query', (payload) => service.getToolQuery(parseListQuery(payload)));

  handle('pi:observability:get-llm-query', (payload) => service.getLlmQuery(parseListQuery(payload)));

  // Push: TraceManager batches/throttles; IPC broadcasts the coalesced items.
  const unsubscribe = service.onPush((message) => {
    const channel = PUSH_CHANNELS[message.channel];
    if (!channel) return;
    try {
      windows.broadcast(channel, message.payload);
    } catch {
      /* windows may be tearing down; pushes are best-effort */
    }
  });

  return () => {
    unsubscribe();
    for (const channel of [
      'pi:observability:get-traces',
      'pi:observability:get-trace-detail',
      'pi:observability:get-trace-spans',
      'pi:observability:get-trace-events',
      'pi:observability:get-context-snapshots',
      'pi:observability:get-context-snapshot-detail',
      'pi:observability:get-context-diff',
      'pi:observability:get-tool-execution-detail',
      'pi:observability:get-usage-stats',
      'pi:observability:get-session-traces',
      'pi:observability:get-session-trajectory',
      'pi:observability:search-events',
      'pi:observability:export-trace',
      'pi:observability:clear-trace-data',
      'pi:observability:evaluate-trace',
      'pi:observability:set-trace-feedback',
      'pi:observability:get-settings',
      'pi:observability:update-settings',
      'pi:observability:get-tool-query',
      'pi:observability:get-llm-query',
    ]) {
      ipcMain.removeHandler(channel);
    }
  };
}
