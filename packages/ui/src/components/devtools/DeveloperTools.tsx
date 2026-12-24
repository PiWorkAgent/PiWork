import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Clock,
  Download,
  History,
  ListTree,
  Settings,
  Wrench,
  Cpu,
} from 'lucide-react';
import type {
  ObservabilitySpan,
  ObservabilityTrace,
  ObservabilityTraceDetail,
} from '@pi/types';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/ui-store';
import { isObservabilityAvailable, observabilityApi } from './api';
import { EventTimelineView } from './EventTimelineView';
import { LlmInspectorView } from './LlmInspectorView';
import { OverviewView } from './OverviewView';
import { SettingsView } from './SettingsView';
import { ToolInspectorView } from './ToolInspectorView';
import { TraceExplorer } from './TraceExplorer';
import { TrajectoryView } from './TrajectoryView';
import type { DevtoolsSelection } from './SpanDetail';
import {
  STATUS_CLASS,
  STATUS_LABEL,
  buildSessionTraceSummary,
  fmtDateTime,
  fmtMs,
} from './format';

type DevtoolsTab =
  | 'trajectory'
  | 'explorer'
  | 'overview'
  | 'events'
  | 'tools'
  | 'llm'
  | 'settings';

const ALL_TRACES = '__all__';

const TABS: Array<{
  id: DevtoolsTab;
  label: string;
  icon: typeof Activity;
  tip: string;
}> = [
  { id: 'trajectory', label: '轨迹', icon: ListTree, tip: 'Agent 执行轨迹：时间轴、事件列表与图谱' },
  { id: 'explorer', label: '历史', icon: History, tip: '查询历史 Trace 记录' },
  { id: 'overview', label: '概览', icon: BarChart3, tip: 'Token、成本与耗时的整体统计' },
  { id: 'events', label: '事件', icon: Clock, tip: '查看全部原始标准化事件日志' },
  { id: 'tools', label: '工具', icon: Wrench, tip: '工具调用统计与输入输出详情' },
  { id: 'llm', label: '模型', icon: Cpu, tip: '模型调用统计、延迟、TTFT 与重试' },
  { id: 'settings', label: '设置', icon: Settings, tip: '采集开关、隐私与数据清理' },
];

function shortSession(sessionId: string | undefined): string {
  if (!sessionId) return '无活动会话';
  if (sessionId === 'default') return 'default';
  const name = sessionId.split(/[\\/]/).pop() ?? sessionId;
  return name.replace(/\.jsonl$/, '').slice(0, 18);
}

function traceElapsed(trace: ObservabilityTrace | null, now: number): number | undefined {
  if (!trace) return undefined;
  if (trace.status === 'running') {
    return trace.duration ?? Math.max(0, now - trace.startTime);
  }
  return trace.duration;
}

/** Live total duration of a session's traces (finished + currently running). */
function sessionDuration(traces: readonly ObservabilityTrace[], now: number): number {
  return traces.reduce(
    (sum, trace) =>
      sum +
      (trace.duration ??
        (trace.status === 'running' ? Math.max(0, now - trace.startTime) : 0)),
    0,
  );
}

export function DeveloperTools() {
  const available = isObservabilityAvailable();
  const activeSessionId = useUIStore((state) => state.activeSessionId);
  const [tab, setTab] = useState<DevtoolsTab>('trajectory');
  const [sessionTraces, setSessionTraces] = useState<ObservabilityTrace[]>([]);
  const [sessionTruncated, setSessionTruncated] = useState(false);
  /**
   * null = 「全部（当前会话）」— the session-wide merged trajectory (default).
   * A traceId = focus on one individual run (e.g. from the 历史 tab).
   */
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [followLatest, setFollowLatest] = useState(true);
  const [detail, setDetail] = useState<ObservabilityTraceDetail | null>(null);
  const [selection, setSelection] = useState<DevtoolsSelection | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const detailRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedTraceRef = useRef<string | null>(null);
  selectedTraceRef.current = selectedTraceId;
  const activeSessionRef = useRef<string | null | undefined>(activeSessionId);
  activeSessionRef.current = activeSessionId;
  const sessionTracesRef = useRef<ObservabilityTrace[]>([]);
  sessionTracesRef.current = sessionTraces;
  const viewKeyRef = useRef<string | null>(null);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      setRefreshToken((value) => value + 1);
    }, 1000);
  }, []);

  const scheduleDetailReload = useCallback(() => {
    if (detailRefreshTimer.current) clearTimeout(detailRefreshTimer.current);
    detailRefreshTimer.current = setTimeout(() => {
      detailRefreshTimer.current = null;
      void reloadDetailRef.current();
    }, 180);
  }, []);

  // Reload whatever the view is currently showing (session-all or one trace).
  const reloadDetail = useCallback(async () => {
    const selected = selectedTraceRef.current;
    const active = activeSessionRef.current;
    const key = selected ?? (active ? `session:${active}` : null);
    if (!key) return;
    try {
      let loaded: ObservabilityTraceDetail | null;
      if (selected) {
        loaded = await observabilityApi.getTraceDetail(selected);
      } else if (active) {
        const trajectory = await observabilityApi.getSessionTrajectory(active, 100);
        loaded = trajectory?.detail ?? null;
        const currentKey = selectedTraceRef.current ?? (activeSessionRef.current ? `session:${activeSessionRef.current}` : null);
        if (currentKey !== key) return;
        setSessionTruncated(trajectory?.truncated === true);
      } else {
        loaded = null;
      }
      const currentKey = selectedTraceRef.current ?? (activeSessionRef.current ? `session:${activeSessionRef.current}` : null);
      if (currentKey !== key) return;
      setDetail(loaded);
    } catch {
      /* detail reload is best-effort */
    }
  }, []);
  const reloadDetailRef = useRef(reloadDetail);
  reloadDetailRef.current = reloadDetail;

  // Active session changes: reset to the session-wide view and reload its trace list.
  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    setSelection(null);
    setSelectedTraceId(null);
    setFollowLatest(true);
    setError(null);
    setSessionTruncated(false);
    sessionTracesRef.current = [];
    setSessionTraces([]);
    setDetail(null);
    if (!activeSessionId) {
      sessionTracesRef.current = [];
      setSessionTraces([]);
      setDetail(null);
      return;
    }
    void observabilityApi
      .getSessionTraces(activeSessionId, 100)
      .then((traces) => {
        if (cancelled) return;
        sessionTracesRef.current = traces;
        setSessionTraces(traces);
        if (traces.length === 0) setDetail(null);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, available]);

  // Load the current view: all traces of the active session, or one trace.
  useEffect(() => {
    if (!available) return;
    const key = selectedTraceId ?? (activeSessionId ? `session:${activeSessionId}` : null);
    viewKeyRef.current = key;
    if (!key) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetail((prev) => {
      if (!prev) return null;
      if (selectedTraceId) return prev.trace.traceId === selectedTraceId ? prev : null;
      return prev.trace.sessionId === activeSessionId && prev.trace.metadata?.sessionWide === true
        ? prev
        : null;
    });
    void (async () => {
      try {
        let loaded: ObservabilityTraceDetail | null;
        if (selectedTraceId) {
          loaded = await observabilityApi.getTraceDetail(selectedTraceId);
        } else if (activeSessionId) {
          const trajectory = await observabilityApi.getSessionTrajectory(activeSessionId, 100);
          loaded = trajectory?.detail ?? null;
          if (!cancelled && viewKeyRef.current === key) {
            setSessionTruncated(trajectory?.truncated === true);
          }
        } else {
          loaded = null;
        }
        if (cancelled || viewKeyRef.current !== key) return;
        setDetail(loaded);
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, selectedTraceId, available]);

  // Live push updates from main (batched/coalesced there).
  useEffect(() => {
    if (!available) return;
    const off = observabilityApi.subscribe({
      onTraceUpdated: (trace) => {
        const active = activeSessionRef.current;
        const selected = selectedTraceRef.current;
        if (active && trace.sessionId === active) {
          // Never mix summaries from a previous session during a fast switch.
          const prev = sessionTracesRef.current.filter((item) => item.sessionId === active);
          const isNew = !prev.some((item) => item.traceId === trace.traceId);
          const next = (
            isNew
              ? [trace, ...prev]
              : prev.map((item) => (item.traceId === trace.traceId ? trace : item))
          ).sort((a, b) => b.startTime - a.startTime);
          sessionTracesRef.current = next;
          setSessionTraces(next);
          // Session-wide view: make sure a newly started trace's spans/events
          // and a settled trace's final state are reconciled from storage.
          if (selected === null && (isNew || trace.status !== 'running')) {
            scheduleDetailReload();
          }
        }
        if (selected !== null && trace.traceId === selected) {
          setDetail((prev) => (prev ? { ...prev, trace } : prev));
          if (trace.status !== 'running') scheduleDetailReload();
        }
        scheduleRefresh();
      },
      onSpanUpdated: (span: ObservabilitySpan) => {
        const active = activeSessionRef.current;
        const selected = selectedTraceRef.current;
        const relevant = selected
          ? span.traceId === selected
          : Boolean(active) && span.sessionId === active;
        if (!relevant) return;
        setDetail((prev) => {
          if (!prev) return prev;
          const exists = prev.spans.some((item) => item.spanId === span.spanId);
          const spans = exists
            ? prev.spans.map((item) => (item.spanId === span.spanId ? span : item))
            : [...prev.spans, span];
          return { ...prev, spans };
        });
        scheduleRefresh();
      },
      onEvent: (event) => {
        const active = activeSessionRef.current;
        const selected = selectedTraceRef.current;
        const relevant = selected
          ? event.traceId === selected
          : Boolean(active) && event.sessionId === active;
        if (!relevant) return;
        setDetail((prev) => {
          if (!prev) return prev;
          if (prev.events.some((item) => item.eventId === event.eventId)) return prev;
          const events = [...prev.events, event].sort(
            (a, b) => a.timestamp - b.timestamp || a.sequence - b.sequence,
          );
          return { ...prev, events };
        });
        scheduleRefresh();
      },
      onUsageUpdated: (payload) => {
        const active = activeSessionRef.current;
        const selected = selectedTraceRef.current;
        if (active && payload.sessionId === active) {
          const next = sessionTracesRef.current.map((trace) =>
            trace.traceId === payload.traceId
              ? {
                  ...trace,
                  totalInputTokens: payload.totals.inputTokens,
                  totalOutputTokens: payload.totals.outputTokens,
                  totalCacheReadTokens: payload.totals.cacheReadTokens,
                  totalCacheWriteTokens: payload.totals.cacheWriteTokens,
                  totalTokens: payload.totals.totalTokens,
                  totalCost: payload.totals.cost,
                  costSource: payload.totals.costSource,
                }
              : trace,
          );
          sessionTracesRef.current = next;
          setSessionTraces(next);
        }
        if (selected !== null && payload.traceId === selected) {
          setDetail((prev) => {
            if (!prev || prev.trace.traceId !== payload.traceId) return prev;
            return {
              ...prev,
              trace: {
                ...prev.trace,
                totalInputTokens: payload.totals.inputTokens,
                totalOutputTokens: payload.totals.outputTokens,
                totalCacheReadTokens: payload.totals.cacheReadTokens,
                totalCacheWriteTokens: payload.totals.cacheWriteTokens,
                totalTokens: payload.totals.totalTokens,
                totalCost: payload.totals.cost,
                costSource: payload.totals.costSource,
              },
            };
          });
        }
        scheduleRefresh();
      },
    });
    return () => {
      off();
      if (refreshTimer.current) {
        clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
      if (detailRefreshTimer.current) {
        clearTimeout(detailRefreshTimer.current);
        detailRefreshTimer.current = null;
      }
    };
  }, [available, activeSessionId, scheduleDetailReload, scheduleRefresh]);

  // Running duration ticker.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const sessionMode = selectedTraceId === null;

  const sessionSummary = useMemo(
    () =>
      sessionMode && sessionTraces.length > 0
        ? buildSessionTraceSummary(sessionTraces, detail?.trace)
        : null,
    [sessionMode, sessionTraces, detail?.trace],
  );

  const viewDetail = useMemo<ObservabilityTraceDetail | null>(() => {
    if (!detail) return null;
    if (sessionMode && sessionSummary) {
      return { ...detail, trace: sessionSummary };
    }
    return detail;
  }, [detail, sessionMode, sessionSummary]);

  const selectedTraceSummary = useMemo(() => {
    if (sessionMode) return sessionSummary ?? (detail?.trace.metadata?.sessionWide ? detail.trace : null);
    return sessionTraces.find((item) => item.traceId === selectedTraceId) ?? detail?.trace ?? null;
  }, [sessionMode, sessionTraces, selectedTraceId, sessionSummary, detail?.trace]);

  // A trace opened from 历史 may belong to another conversation; keep it in
  // the selector so the dropdown still shows the trace on screen.
  const traceOptions = useMemo(() => {
    if (!selectedTraceSummary || sessionMode) return sessionTraces;
    if (sessionTraces.some((item) => item.traceId === selectedTraceSummary.traceId)) {
      return sessionTraces;
    }
    return [selectedTraceSummary, ...sessionTraces];
  }, [sessionTraces, selectedTraceSummary, sessionMode]);

  const exportCurrent = () => {
    if (!viewDetail) return;
    try {
      const json = JSON.stringify(viewDetail, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = sessionMode
        ? `session-${shortSession(activeSessionId ?? undefined)}.json`
        : `trace-${(selectedTraceId ?? '').slice(0, 8)}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const openInTrajectory = (traceId: string, spanId?: string | null) => {
    setFollowLatest(false);
    setSelectedTraceId(traceId);
    setSelection(spanId ? { kind: 'span', spanId } : null);
    setTab('trajectory');
  };

  if (!available) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-[11px] text-muted-foreground">
        开发者工具需要桌面端应用。
      </div>
    );
  }

  const headerSessionId = sessionMode
    ? activeSessionId ?? undefined
    : (detail?.trace.sessionId ?? selectedTraceSummary?.sessionId ?? activeSessionId ?? undefined);

  const elapsed = sessionMode && sessionTraces.length > 0
    ? sessionDuration(sessionTraces, now)
    : traceElapsed(selectedTraceSummary, now);

  const hasTracesInSession = sessionTraces.length > 0;
  const showSelector = Boolean(selectedTraceId) || hasTracesInSession || traceOptions.length > 0;
  const showEmpty =
    sessionMode && (!activeSessionId || !hasTracesInSession);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-2 py-1.5">
        <div className="flex items-center gap-1.5">
          <Activity className="h-4 w-4 text-primary" />
          <span className="text-[12px] font-semibold">开发者工具</span>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[10px]">
            <span className="truncate text-muted-foreground" title={headerSessionId}>
              会话 {shortSession(headerSessionId)}
            </span>
            {selectedTraceSummary && (
              <>
                <span className="text-muted-foreground">·</span>
                {sessionMode ? (
                  <span
                    className="rounded bg-muted px-1.5 py-0.5 text-[9px] text-foreground"
                    title={sessionTruncated ? '仅包含最近 100 次运行' : undefined}
                  >
                    全部 · {sessionTraces.length} 次运行{sessionTruncated ? '（仅最近）' : ''}
                  </span>
                ) : (
                  <span className="font-mono text-muted-foreground">
                    {selectedTraceSummary.traceId.slice(0, 8)}
                  </span>
                )}
                <span
                  className={cn(
                    'rounded px-1.5 py-0.5 text-[9px]',
                    STATUS_CLASS[selectedTraceSummary.status],
                  )}
                >
                  {STATUS_LABEL[selectedTraceSummary.status]}
                </span>
                {selectedTraceSummary.model ? (
                  <span className="max-w-[160px] truncate font-mono text-muted-foreground">
                    {selectedTraceSummary.provider ? `${selectedTraceSummary.provider}/` : ''}
                    {selectedTraceSummary.model}
                  </span>
                ) : sessionMode && sessionTraces.some((trace) => trace.model) ? (
                  <span className="text-muted-foreground">多模型</span>
                ) : null}
                <span className="font-mono text-muted-foreground">{fmtMs(elapsed)}</span>
              </>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1">
          {showSelector && (
            <>
              <select
                value={selectedTraceId ?? ALL_TRACES}
                onChange={(event) => {
                  const value = event.target.value;
                  setSelection(null);
                  if (value === ALL_TRACES) {
                    setSelectedTraceId(null);
                    setFollowLatest(true);
                  } else {
                    setSelectedTraceId(value);
                    setFollowLatest(false);
                  }
                }}
                className="h-6 max-w-[190px] rounded border border-border bg-background px-1 text-[10px]"
                title="查看当前会话全部运行，或聚焦其中某一条 Trace"
              >
                <option value={ALL_TRACES}>
                  全部（当前会话{hasTracesInSession ? ` · ${sessionTraces.length} 次运行` : ''}
                  {sessionTruncated ? '，仅最近' : ''}）
                </option>
                {traceOptions.map((item) => (
                  <option key={item.traceId} value={item.traceId}>
                    {fmtDateTime(item.startTime)} · {item.title.slice(0, 24)}
                    {item.sessionId !== activeSessionId ? ' · 其他会话' : ''}
                  </option>
                ))}
              </select>
              {hasTracesInSession && (
                <button
                  type="button"
                  aria-pressed={sessionMode && followLatest}
                  onClick={() => {
                    if (!sessionMode) {
                      setSelectedTraceId(null);
                      setFollowLatest(true);
                      return;
                    }
                    // Real toggle in the session view: turning it off visibly
                    // pauses tail-following; turning it on jumps to the latest
                    // record and resumes following.
                    setFollowLatest((prev) => !prev);
                  }}
                  className={cn(
                    'rounded border px-1.5 py-0.5 text-[10px]',
                    followLatest && sessionMode
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-border text-muted-foreground hover:bg-accent',
                  )}
                  title={
                    !sessionMode
                      ? '回到当前会话全部运行并跟随最新记录'
                      : followLatest
                        ? '事件列表正在自动跟随最新记录；点击暂停跟随（向上滚动也会暂停）'
                        : '已暂停跟随；点击滚动到最新记录并恢复自动跟随'
                  }
                >
                  {!sessionMode ? '回到全部' : followLatest ? '跟随最新' : '回到最新'}
                </button>
              )}
            </>
          )}
          {viewDetail && (
            <button
              type="button"
              onClick={exportCurrent}
              className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] hover:bg-accent"
              title={sessionMode ? '导出当前会话全部 Trace JSON' : '导出当前 Trace JSON'}
            >
              <Download className="h-3 w-3" /> 导出
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center gap-0.5 border-b border-border px-1.5">
        {TABS.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              title={item.tip}
              onClick={() => setTab(item.id)}
              className={cn(
                'inline-flex items-center gap-1 border-b-2 px-1.5 py-1 text-[10px]',
                tab === item.id
                  ? 'border-primary font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              <Icon className="h-3 w-3" />
              {item.label}
            </button>
          );
        })}
      </div>

      {error && (
        <div className="border-b border-red-500/30 bg-red-500/5 px-2 py-1 text-[10px] text-red-600 dark:text-red-400">
          {error}
        </div>
      )}

      {tab === 'trajectory' && (
        <div className="flex min-h-0 flex-1 flex-col">
          {showEmpty ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-[11px] text-muted-foreground">
              <div>当前会话还没有 Trace 记录。</div>
              <div>发送一条消息后，这里会出现完整的执行轨迹。</div>
            </div>
          ) : !viewDetail ? (
            <div className="flex flex-1 items-center justify-center text-[11px] text-muted-foreground">
              正在加载 {sessionMode ? '会话轨迹' : 'Trace 详情'}…
            </div>
          ) : (
            <TrajectoryView
              detail={viewDetail}
              selection={selection}
              onSelect={setSelection}
              liveNow={now}
              sessionTraces={sessionMode ? sessionTraces : undefined}
              followOutput={sessionMode && followLatest}
              onFollowChange={(following) => {
                if (sessionMode) setFollowLatest(following);
              }}
            />
          )}
        </div>
      )}
      {tab === 'explorer' && (
        <TraceExplorer
          activeSessionId={activeSessionId}
          onOpenTrace={(traceId) => {
            setFollowLatest(false);
            setSelectedTraceId(traceId);
            setSelection(null);
            setTab('trajectory');
          }}
        />
      )}
      {tab === 'overview' && <OverviewView />}
      {tab === 'events' && (
        <EventTimelineView refreshToken={refreshToken} onOpenInTrajectory={openInTrajectory} />
      )}
      {tab === 'tools' && (
        <ToolInspectorView refreshToken={refreshToken} onOpenInTrajectory={openInTrajectory} />
      )}
      {tab === 'llm' && (
        <LlmInspectorView
          refreshToken={refreshToken}
          activeSessionId={activeSessionId}
          onOpenInTrajectory={openInTrajectory}
        />
      )}
      {tab === 'settings' && (
        <SettingsView
          onCleared={() => {
            setSessionTraces([]);
            sessionTracesRef.current = [];
            setSessionTruncated(false);
            setSelectedTraceId(null);
            setFollowLatest(true);
            setDetail(null);
            setSelection(null);
            setRefreshToken((value) => value + 1);
          }}
        />
      )}
    </div>
  );
}
