import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, RefreshCw, Search } from 'lucide-react';
import type { ObservabilityLlmQueryResult } from '@pi/types';
import { cn } from '@/lib/utils';
import { observabilityApi } from './api';
import { useDevtoolsFilterStore } from './store';
import {
  STATUS_CLASS,
  STATUS_LABEL,
  fmtCost,
  fmtDateTime,
  fmtMs,
  fmtNum,
  fmtPct,
} from './format';

export function LlmInspectorView({
  refreshToken,
  activeSessionId,
  onOpenInTrajectory,
}: {
  refreshToken: number;
  activeSessionId?: string | null;
  /** Open the selected model call in the Trajectory tab (focused on its span). */
  onOpenInTrajectory?: (traceId: string, spanId: string) => void;
}) {
  const { scope, search } = useDevtoolsFilterStore((state) => state.model);
  const patchModel = useDevtoolsFilterStore((state) => state.patchModel);
  const setScope = (value: 'all' | 'session') => patchModel({ scope: value });
  const setSearch = (value: string) => patchModel({ search: value });
  const [data, setData] = useState<ObservabilityLlmQueryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (scope === 'session' && !activeSessionId) setScope('all');
  }, [scope, activeSessionId]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(
        await observabilityApi.getLlmQuery({
          search: search.trim() || undefined,
          sessionId: scope === 'session' ? (activeSessionId ?? undefined) : undefined,
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [search, scope, activeSessionId]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-2 py-1.5 text-[10px]">
        <div className="flex rounded border border-border p-0.5">
          <button
            type="button"
            title="只看当前打开的会话"
            disabled={!activeSessionId}
            onClick={() => setScope('session')}
            className={cn(
              'rounded px-1.5 py-0.5 disabled:opacity-40',
              scope === 'session' ? 'bg-accent font-medium' : 'text-muted-foreground',
            )}
          >
            当前会话
          </button>
          <button
            type="button"
            title="查看本机记录的全部会话"
            onClick={() => setScope('all')}
            className={cn(
              'rounded px-1.5 py-0.5',
              scope === 'all' ? 'bg-accent font-medium' : 'text-muted-foreground',
            )}
          >
            全部会话
          </button>
        </div>
        <div className="relative">
          <Search className="pointer-events-none absolute left-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="按 provider / model 搜索…"
            className="h-6 w-40 rounded border border-border bg-background pl-6 pr-1.5 text-[10px] outline-none focus:border-primary"
          />
        </div>
        <span className="text-muted-foreground">共 {data?.total ?? 0} 次模型调用</span>
        <button
          type="button"
          title="刷新模型调用统计"
          onClick={() => void load()}
          className="ml-auto inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 hover:bg-accent"
        >
          <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} /> 刷新
        </button>
      </div>
      {error && <div className="px-2 py-1 text-[11px] text-red-600 dark:text-red-400">{error}</div>}
      {!data ? (
        <div className="flex flex-1 items-center justify-center text-[11px] text-muted-foreground">正在加载…</div>
      ) : data.total === 0 ? (
        <div className="flex flex-1 items-center justify-center text-[11px] text-muted-foreground">
          还没有模型调用记录
        </div>
      ) : (
        <div className="min-h-0 flex-1 space-y-2 overflow-auto p-2">
          <div className="rounded-md border border-border bg-card p-2">
            <div className="mb-1 text-[11px] font-medium">模型统计</div>
            <div className="overflow-auto">
              <table className="w-full min-w-[560px] text-left text-[10px]">
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="py-0.5 pr-2 font-medium">Provider / Model</th>
                    <th className="py-0.5 pr-2 font-medium">调用</th>
                    <th className="py-0.5 pr-2 font-medium">输入</th>
                    <th className="py-0.5 pr-2 font-medium">输出</th>
                    <th className="py-0.5 pr-2 font-medium">缓存读</th>
                    <th className="py-0.5 pr-2 font-medium">成本</th>
                    <th className="py-0.5 pr-2 font-medium">平均延迟</th>
                    <th className="py-0.5 pr-2 font-medium">平均 TTFT</th>
                    <th className="py-0.5 pr-2 font-medium">错误</th>
                    <th className="py-0.5 font-medium">重试</th>
                  </tr>
                </thead>
                <tbody>
                  {data.stats.map((stat) => (
                    <tr key={`${stat.provider}::${stat.model}`} className="border-t border-border/50">
                      <td className="max-w-[180px] truncate py-0.5 pr-2 font-mono">
                        {stat.provider}/{stat.model}
                      </td>
                      <td className="py-0.5 pr-2 font-mono">{stat.calls}</td>
                      <td className="py-0.5 pr-2 font-mono">{fmtNum(stat.inputTokens)}</td>
                      <td className="py-0.5 pr-2 font-mono">{fmtNum(stat.outputTokens)}</td>
                      <td className="py-0.5 pr-2 font-mono">{fmtNum(stat.cacheReadTokens)}</td>
                      <td
                        className="py-0.5 pr-2 font-mono"
                        title={stat.cost === 0 ? '目录无定价或 Provider 未上报收费' : '按 Provider 上报或目录估算累计'}
                      >
                        {fmtCost(stat.cost)}
                      </td>
                      <td className="py-0.5 pr-2 font-mono">{fmtMs(stat.avgLatencyMs)}</td>
                      <td className="py-0.5 pr-2 font-mono">{fmtMs(stat.avgTtftMs)}</td>
                      <td className={cn('py-0.5 pr-2 font-mono', stat.errors > 0 && 'text-red-600 dark:text-red-400')}>
                        {stat.errors}
                      </td>
                      <td className="py-0.5 font-mono">{stat.retries}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-md border border-border bg-card p-2">
            <div className="mb-1 flex items-center justify-between">
              <span className="text-[11px] font-medium">最近的模型调用</span>
              <span className="text-[9px] text-muted-foreground">点击一行跳转到轨迹中的对应记录</span>
            </div>
            <div className="overflow-auto">
              <table className="w-full min-w-[700px] text-left text-[10px]">
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="py-0.5 pr-2 font-medium">时间</th>
                    <th className="py-0.5 pr-2 font-medium">状态</th>
                    <th className="py-0.5 pr-2 font-medium">Provider / Model</th>
                    <th className="py-0.5 pr-2 font-medium" title="总耗时 / 首 Token 耗时">耗时 / TTFT</th>
                    <th className="py-0.5 pr-2 font-medium" title="未缓存输入 / 输出；悬停可看缓存">Tokens</th>
                    <th className="py-0.5 pr-2 font-medium" title="输出字符数 / 工具调用数">输出</th>
                    <th className="py-0.5 pr-2 font-medium">停止原因</th>
                    <th className="py-0.5 pr-2 font-medium">来源</th>
                    <th className="py-0.5 font-medium" />
                  </tr>
                </thead>
                <tbody>
                  {data.recent.map((item) => {
                    const promptTokens =
                      (item.usage?.inputTokens ?? 0) +
                      (item.usage?.cacheReadTokens ?? 0) +
                      (item.usage?.cacheWriteTokens ?? 0);
                    const cacheHit =
                      item.usage && promptTokens > 0
                        ? item.usage.cacheReadTokens / promptTokens
                        : undefined;
                    const open = () => onOpenInTrajectory?.(item.traceId, item.spanId);
                    return (
                      <tr
                        key={item.spanId}
                        data-llm-call={item.spanId}
                        tabIndex={0}
                        role="button"
                        title={
                          (item.errorMessage ??
                            `${item.outputPreview ?? `${item.provider ?? ''}/${item.model ?? ''}`}`) +
                          `\nTrace ${item.traceId}\n点击在轨迹中打开`
                        }
                        className="cursor-pointer border-t border-border/50 hover:bg-accent/50 focus:bg-accent/50 focus:outline-none"
                        onClick={open}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter' && event.key !== ' ') return;
                          event.preventDefault();
                          open();
                        }}
                      >
                        <td className="whitespace-nowrap py-0.5 pr-2 font-mono text-muted-foreground">
                          {fmtDateTime(item.startTime)}
                        </td>
                        <td className="whitespace-nowrap py-0.5 pr-2">
                          <span className={cn('rounded px-1 py-0.5 text-[9px]', STATUS_CLASS[item.status])}>
                            {STATUS_LABEL[item.status]}
                          </span>
                        </td>
                        <td className="max-w-[170px] truncate py-0.5 pr-2 font-mono">
                          {item.provider}/{item.model}
                          {item.api && (
                            <div className="text-[9px] text-muted-foreground">{item.api}</div>
                          )}
                          {(item.httpStatus !== undefined || item.httpCapturedVia) && (
                            <div
                              className="text-[9px] text-muted-foreground"
                              title={item.httpUrl ? `HTTP ${item.httpStatus ?? '—'} · ${item.httpUrl}` : undefined}
                            >
                              HTTP {item.httpStatus ?? '—'}
                              {item.httpAttempts && item.httpAttempts > 1
                                ? ` · ${item.httpAttempts} 次尝试`
                                : ''}
                              {item.httpCapturedVia === 'payload' ? ' · 无 fetch 体' : ''}
                            </div>
                          )}
                        </td>
                        <td className="whitespace-nowrap py-0.5 pr-2 font-mono">
                          {fmtMs(item.duration)}
                          <span className="text-muted-foreground"> / {fmtMs(item.ttftMs)}</span>
                        </td>
                        <td
                          className="whitespace-nowrap py-0.5 pr-2 font-mono"
                          title={
                            item.usage
                              ? `输入 ${item.usage.inputTokens.toLocaleString()} · 输出 ${item.usage.outputTokens.toLocaleString()}\n缓存读 ${item.usage.cacheReadTokens.toLocaleString()} · 缓存写 ${item.usage.cacheWriteTokens.toLocaleString()} · 命中 ${fmtPct(cacheHit)}\n成本 ${fmtCost(item.usage.actualCost ?? item.usage.estimatedCost)}（${item.usage.usageSource}）`
                              : '没有用量数据'
                          }
                        >
                          {item.usage
                            ? `${fmtNum(item.usage.inputTokens)}/${fmtNum(item.usage.outputTokens)}`
                            : '—'}
                          {item.usage && (
                            <div className="text-[9px] text-muted-foreground">
                              缓存 {fmtNum(item.usage.cacheReadTokens)}
                            </div>
                          )}
                        </td>
                        <td className="whitespace-nowrap py-0.5 pr-2 font-mono text-muted-foreground">
                          {fmtNum((item.textChars ?? 0) + (item.thinkingChars ?? 0))} 字
                          {item.toolCalls ? ` · 工具 ${item.toolCalls}` : ''}
                        </td>
                        <td
                          className={cn(
                            'whitespace-nowrap py-0.5 pr-2 font-mono',
                            (item.stopReason === 'error' || item.status === 'failed') &&
                              'text-red-600 dark:text-red-400',
                          )}
                        >
                          {item.stopReason ?? '—'}
                        </td>
                        <td className="max-w-[160px] py-0.5 font-mono text-muted-foreground">
                          <div className="truncate">{item.traceTitle ?? '（无标题）'}</div>
                          <div className="truncate text-[9px]">
                            {item.traceId.slice(0, 8)}
                            {item.traceStatus
                              ? ` · ${STATUS_LABEL[item.traceStatus] ?? item.traceStatus}`
                              : ''}
                          </div>
                        </td>
                        <td className="py-0.5 pl-1 pr-1 text-muted-foreground">
                          <ExternalLink className="h-3 w-3" aria-hidden />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
