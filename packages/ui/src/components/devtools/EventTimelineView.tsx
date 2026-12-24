import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, RefreshCw, Search, X } from 'lucide-react';
import type {
  ObservabilityEvent,
  ObservabilityEventType,
  ObservabilityTrace,
} from '@pi/types';
import { cn } from '@/lib/utils';
import { observabilityApi } from './api';
import { useDevtoolsFilterStore } from './store';
import { JsonView, ShortId } from './JsonView';
import { EVENT_LABEL, fmtDateTime, fmtMs, eventSummary } from './format';

const EVENT_TYPES: ObservabilityEventType[] = [
  'trace.started',
  'trace.completed',
  'trace.failed',
  'agent.started',
  'agent.completed',
  'turn.started',
  'turn.completed',
  'llm.started',
  'llm.streaming',
  'llm.completed',
  'llm.failed',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'context.captured',
  'context.changed',
  'compaction.started',
  'compaction.completed',
  'retry.started',
  'retry.completed',
  'error.occurred',
];

export function EventTimelineView({
  refreshToken,
  onOpenInTrajectory,
}: {
  refreshToken: number;
  /** Open the event's span (or trace when no span id) in the Trajectory tab. */
  onOpenInTrajectory?: (traceId: string, spanId?: string) => void;
}) {
  const { eventType, traceId, search } = useDevtoolsFilterStore((state) => state.events);
  const patchEvents = useDevtoolsFilterStore((state) => state.patchEvents);
  const setEventType = (value: ObservabilityEventType | '') => patchEvents({ eventType: value });
  const setTraceId = (value: string) => patchEvents({ traceId: value });
  const setSearch = (value: string) => patchEvents({ search: value });
  const [events, setEvents] = useState<ObservabilityEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [traces, setTraces] = useState<ObservabilityTrace[]>([]);
  const [selected, setSelected] = useState<ObservabilityEvent | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void observabilityApi
      .getTraces({ limit: 200, sort: 'newest' })
      .then((result) => setTraces(result.traces))
      .catch(() => undefined);
  }, [refreshToken]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await observabilityApi.searchEvents({
        eventType: eventType || undefined,
        traceId: traceId || undefined,
        search: search.trim() || undefined,
        limit: 500,
      });
      setEvents(result.events);
      setTotal(result.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [eventType, traceId, search]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-2 py-1.5 text-[10px]">
        <select
          value={traceId}
          onChange={(event) => setTraceId(event.target.value)}
          className="h-6 max-w-[180px] rounded border border-border bg-background px-1 text-[10px]"
        >
          <option value="">全部 Trace</option>
          {traces.map((trace) => (
            <option key={trace.traceId} value={trace.traceId}>
              {trace.traceId.slice(0, 8)} · {trace.title.slice(0, 30)}
            </option>
          ))}
        </select>
        <select
          value={eventType}
          onChange={(event) => setEventType(event.target.value as typeof eventType)}
          className="h-6 rounded border border-border bg-background px-1 text-[10px]"
        >
          <option value="">全部事件</option>
          {EVENT_TYPES.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
        <div className="relative">
          <Search className="pointer-events-none absolute left-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜索事件内容…"
            className="h-6 w-36 rounded border border-border bg-background pl-6 pr-1.5 text-[10px] outline-none focus:border-primary"
          />
        </div>
        <span className="text-muted-foreground">
          {events.length < total
            ? `显示前 ${events.length} 条 / 共 ${total} 条`
            : `共 ${total} 条`}
        </span>
        <button
          type="button"
          title="刷新事件列表"
          onClick={() => void load()}
          className="ml-auto inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 hover:bg-accent"
        >
          <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} /> 刷新
        </button>
      </div>
      {error && <div className="px-2 py-1 text-[11px] text-red-600 dark:text-red-400">{error}</div>}
      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 flex-1 overflow-auto">
          {events.length === 0 && !loading ? (
            <div className="flex h-full items-center justify-center text-[11px] text-muted-foreground">
              没有匹配的事件
            </div>
          ) : (
            <table className="w-full text-left text-[10px]">
              <thead className="sticky top-0 z-10 bg-muted/80 text-muted-foreground backdrop-blur">
                <tr>
                  <th className="px-2 py-1 font-medium">#</th>
                  <th className="px-2 py-1 font-medium">时间</th>
                  <th className="px-2 py-1 font-medium">事件</th>
                  <th className="px-2 py-1 font-medium">摘要</th>
                  <th className="px-2 py-1 font-medium">Trace</th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr
                    key={event.eventId}
                    className={cn(
                      'cursor-pointer border-t border-border/50 hover:bg-accent/50',
                      selected?.eventId === event.eventId && 'bg-accent',
                    )}
                    onClick={() => setSelected(event)}
                  >
                    <td className="px-2 py-0.5 font-mono text-muted-foreground">{event.sequence}</td>
                    <td className="whitespace-nowrap px-2 py-0.5 font-mono text-muted-foreground">
                      {fmtDateTime(event.timestamp)}
                    </td>
                    <td className="whitespace-nowrap px-2 py-0.5 font-mono">
                      {EVENT_LABEL[event.eventType] ?? event.eventType}
                    </td>
                    <td className="max-w-[260px] truncate px-2 py-0.5 text-muted-foreground">
                      {eventSummary(event)}
                    </td>
                    <td className="px-2 py-0.5 font-mono text-muted-foreground">
                      {event.traceId.slice(0, 8)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        {selected && (
          <div className="w-[300px] shrink-0 overflow-auto border-l border-border p-2">
            <div className="space-y-2">
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="text-[12px] font-semibold">
                    {EVENT_LABEL[selected.eventType] ?? selected.eventType}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {onOpenInTrajectory && (
                      <button
                        type="button"
                        title={
                          selected.spanId || selected.parentSpanId
                            ? '在轨迹中定位对应记录'
                            : '在轨迹中打开该 Trace'
                        }
                        onClick={() =>
                          onOpenInTrajectory(
                            selected.traceId,
                            selected.spanId ?? selected.parentSpanId ?? undefined,
                          )
                        }
                        className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] hover:bg-accent"
                      >
                        <ExternalLink className="h-3 w-3" /> 在轨迹中定位
                      </button>
                    )}
                    <button
                      type="button"
                      title="关闭详情面板"
                      aria-label="关闭详情"
                      onClick={() => setSelected(null)}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                  <span>seq #{selected.sequence}</span>
                  <ShortId value={selected.eventId} />
                </div>
                <div className="text-[10px] text-muted-foreground">
                  {fmtDateTime(selected.timestamp)} · {selected.source}
                  {selected.spanId ? ` · span ${selected.spanId.slice(0, 8)}` : ''}
                </div>
              </div>
              {selected.eventType === 'llm.completed' || selected.eventType === 'llm.failed' ? (
                <div className="text-[10px] text-muted-foreground">
                  {fmtMs(
                    Number(
                      (selected.payload as Record<string, unknown> | undefined)?.durationMs ?? NaN,
                    ),
                  )}
                </div>
              ) : null}
              <div className="mb-1 text-[11px] font-medium">Payload</div>
              <JsonView value={selected.payload ?? {}} maxHeight={520} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
