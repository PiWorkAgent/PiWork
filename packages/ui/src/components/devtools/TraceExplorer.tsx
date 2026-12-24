import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, RotateCcw, Search } from 'lucide-react';
import type { ObservabilityTrace, ObservabilityTraceQuery } from '@pi/types';
import { cn } from '@/lib/utils';
import { observabilityApi } from './api';
import { DatePicker } from './DatePicker';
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

function shortSessionId(sessionId: string): string {
  if (sessionId === 'default') return 'default';
  const name = sessionId.split(/[\\/]/).pop() ?? sessionId;
  return name.replace(/\.jsonl$/, '').slice(0, 14);
}

function costLabel(trace: ObservabilityTrace): string {
  if (trace.totalCost === undefined) return '—';
  const base = fmtCost(trace.totalCost);
  if (trace.costSource === 'catalog-estimate' && trace.totalCost === 0) {
    return `${base}（目录无定价）`;
  }
  return base;
}

function costTitle(trace: ObservabilityTrace): string {
  const source = trace.costSource ?? 'unavailable';
  if (source === 'provider-reported') return 'Provider 上报的实际计费金额';
  if (source === 'mixed') return '部分调用为 Provider 实际计费，部分为模型目录估算';
  if (source === 'catalog-estimate') {
    return trace.totalCost === 0
      ? 'Provider 未上报实际收费，且模型目录中没有该模型价格，估算为 0'
      : 'Provider 未上报实际收费，金额来自模型目录价格估算';
  }
  return '没有可用的计费数据';
}

export function TraceExplorer({
  onOpenTrace,
  activeSessionId,
}: {
  onOpenTrace: (traceId: string) => void;
  activeSessionId?: string | null;
}) {
  const history = useDevtoolsFilterStore((state) => state.history);
  const { scope, search, status, sort, fromDate, toDate, offset } = history;
  const patchHistory = useDevtoolsFilterStore((state) => state.patchHistory);
  const changeFilter = (patch: Partial<typeof history>) => patchHistory({ ...patch, offset: 0 });
  const setScope = (value: 'all' | 'session') => changeFilter({ scope: value });
  const setSearch = (value: string) => changeFilter({ search: value });
  const setStatus = (value: '' | NonNullable<ObservabilityTraceQuery['status']>) =>
    changeFilter({ status: value });
  const setSort = (value: NonNullable<ObservabilityTraceQuery['sort']>) =>
    changeFilter({ sort: value });
  // Keep the range ordered: picking a start after the end (or an end before
  // the start) drops the opposite bound instead of returning an empty list.
  const setFromDate = (value: string) => {
    if (value && toDate && value > toDate) changeFilter({ fromDate: value, toDate: '' });
    else changeFilter({ fromDate: value });
  };
  const setToDate = (value: string) => {
    if (value && fromDate && value < fromDate) changeFilter({ toDate: value, fromDate: '' });
    else changeFilter({ toDate: value });
  };
  const setOffset = (value: number) => patchHistory({ offset: value });
  const [traces, setTraces] = useState<ObservabilityTrace[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const limit = 25;

  // If the active conversation disappears, fall back to the all-sessions scope.
  useEffect(() => {
    if (scope === 'session' && !activeSessionId) setScope('all');
  }, [scope, activeSessionId]);

  const filtersActive = Boolean(
    search.trim() || status || fromDate || toDate || scope === 'session' || sort !== 'newest',
  );

  const resetFilters = () => {
    patchHistory({
      search: '',
      status: '',
      sort: 'newest',
      fromDate: '',
      toDate: '',
      scope: 'all',
      offset: 0,
    });
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const from = fromDate ? new Date(`${fromDate}T00:00:00`).getTime() : undefined;
      const to = toDate ? new Date(`${toDate}T23:59:59.999`).getTime() : undefined;
      const result = await observabilityApi.getTraces({
        sessionId: scope === 'session' ? (activeSessionId ?? undefined) : undefined,
        search: search.trim() || undefined,
        status: status || undefined,
        sort,
        from: Number.isFinite(from) ? from : undefined,
        to: Number.isFinite(to) ? to : undefined,
        limit,
        offset,
      });
      setTraces(result.traces);
      setTotal(result.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [scope, activeSessionId, search, status, sort, fromDate, toDate, offset]);

  useEffect(() => {
    void load();
  }, [load, offset]);

  const pageSummary = useMemo(() => {
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let tokens = 0;
    let cost = 0;
    let llm = 0;
    let tools = 0;
    let errors = 0;
    let durationSum = 0;
    let durationCount = 0;
    let anyCost = false;
    for (const trace of traces) {
      input += trace.totalInputTokens;
      output += trace.totalOutputTokens;
      cacheRead += trace.totalCacheReadTokens;
      cacheWrite += trace.totalCacheWriteTokens;
      tokens += trace.totalTokens;
      if (trace.totalCost !== undefined) {
        cost += trace.totalCost;
        anyCost = true;
      }
      llm += trace.llmCalls;
      tools += trace.toolCalls;
      errors += trace.errorCount;
      if (typeof trace.duration === 'number') {
        durationSum += trace.duration;
        durationCount += 1;
      }
    }
    const promptTokens = input + cacheRead + cacheWrite;
    return {
      input,
      output,
      cacheRead,
      cacheWrite,
      promptTokens,
      tokens,
      cost: anyCost ? cost : undefined,
      llm,
      tools,
      errors,
      avgDuration: durationCount > 0 ? durationSum / durationCount : undefined,
      cacheHit: promptTokens > 0 ? cacheRead / promptTokens : undefined,
    };
  }, [traces]);

  const page = Math.floor(offset / limit) + 1;
  const pages = Math.max(1, Math.ceil(total / limit));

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
            placeholder="搜索标题 / 模型 / 会话…"
            className="h-6 w-36 rounded border border-border bg-background pl-6 pr-1.5 text-[10px] outline-none focus:border-primary"
          />
        </div>
        <select
          value={status}
          title="按最终状态筛选"
          onChange={(event) => setStatus(event.target.value as typeof status)}
          className="h-6 rounded border border-border bg-background px-1 text-[10px]"
        >
          <option value="">全部状态</option>
          <option value="running">运行中</option>
          <option value="completed">完成</option>
          <option value="failed">失败</option>
          <option value="cancelled">已取消</option>
        </select>
        <select
          value={sort}
          title="排序方式"
          onChange={(event) => setSort(event.target.value as typeof sort)}
          className="h-6 rounded border border-border bg-background px-1 text-[10px]"
        >
          <option value="newest">最新优先</option>
          <option value="oldest">最早优先</option>
          <option value="duration">按耗时</option>
          <option value="tokens">按 Tokens</option>
        </select>
        <div className="flex items-center gap-1 text-muted-foreground" title="开始日期（含当天）">
          从
          <DatePicker
            name="from"
            value={fromDate}
            onChange={setFromDate}
            placeholder="开始日期"
            title="选择开始日期（含当天）"
            rangeStart={fromDate}
            rangeEnd={toDate}
          />
        </div>
        <div className="flex items-center gap-1 text-muted-foreground" title="结束日期（含当天）">
          到
          <DatePicker
            name="to"
            value={toDate}
            onChange={setToDate}
            placeholder="结束日期"
            title="选择结束日期（含当天）"
            rangeStart={fromDate}
            rangeEnd={toDate}
          />
        </div>
        {filtersActive && (
          <button
            type="button"
            title="清除全部筛选条件"
            onClick={resetFilters}
            className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <RotateCcw className="h-3 w-3" /> 重置
          </button>
        )}
        <button
          type="button"
          title="刷新 Trace 列表"
          onClick={() => void load()}
          className="ml-auto inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 hover:bg-accent"
        >
          <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} /> 刷新
        </button>
      </div>

      {error && <div className="px-2 py-1 text-[11px] text-red-600 dark:text-red-400">{error}</div>}

      <div className="min-h-0 flex-1 overflow-auto">
        {traces.length === 0 && !loading ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-[11px] text-muted-foreground">
            <div>
              {filtersActive
                ? '没有匹配当前筛选条件的 Trace 记录。'
                : '暂无 Trace 记录。发起一次对话后会自动记录。'}
            </div>
            {filtersActive && (
              <button
                type="button"
                title="清除全部筛选条件"
                onClick={resetFilters}
                className="rounded border border-border px-2 py-0.5 hover:bg-accent"
              >
                重置筛选
              </button>
            )}
          </div>
        ) : (
          <table className="w-full min-w-[860px] text-left text-[10px]">
            <thead className="sticky top-0 z-10 bg-muted/80 text-muted-foreground backdrop-blur">
              <tr>
                <th className="px-2 py-1 font-medium" title="Trace 最终状态">状态</th>
                <th className="px-2 py-1 font-medium" title="确定性规则检查记录链路是否自洽">自检</th>
                <th className="px-2 py-1 font-medium">用户请求 / Trace</th>
                <th className="px-2 py-1 font-medium">模型</th>
                <th className="px-2 py-1 font-medium" title="LLM 请求次数 / 工具执行次数 / 记录到的错误数">调用</th>
                <th className="px-2 py-1 font-medium">耗时</th>
                <th className="px-2 py-1 font-medium" title="未缓存输入 / 输出；悬停可看缓存与总量">Tokens</th>
                <th className="px-2 py-1 font-medium">成本</th>
                <th className="px-2 py-1 font-medium" title="AI 评估分数与人工反馈">评估</th>
                <th className="px-2 py-1 font-medium">开始时间</th>
              </tr>
            </thead>
            <tbody>
              {traces.map((trace) => {
                const cacheHit =
                  trace.totalInputTokens + trace.totalCacheReadTokens + trace.totalCacheWriteTokens > 0
                    ? trace.totalCacheReadTokens /
                      (trace.totalInputTokens + trace.totalCacheReadTokens + trace.totalCacheWriteTokens)
                    : undefined;
                const method = trace.provider || trace.model
                  ? `${trace.provider ? `${trace.provider}/` : ''}${trace.model ?? '—'}`
                  : '—';
                const integrity = trace.integrity;
                const integrityIssueLines = (integrity?.issues ?? []).map(
                  (issue) => `[${issue.severity}] ${issue.message}`,
                );
                const aiEval = trace.evaluation?.ai;
                const human = trace.evaluation?.human;
                return (
                  <tr
                    key={trace.traceId}
                    data-trace-row={trace.traceId}
                    tabIndex={0}
                    role="button"
                    title={`${trace.title || '（无标题）'}\nTrace ${trace.traceId}\n会话 ${trace.sessionId}`}
                    className="cursor-pointer border-t border-border/50 hover:bg-accent/50 focus:bg-accent/50 focus:outline-none"
                    onClick={() => onOpenTrace(trace.traceId)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return;
                      event.preventDefault();
                      onOpenTrace(trace.traceId);
                    }}
                  >
                    <td className="whitespace-nowrap px-2 py-1 align-top">
                      <span
                        className={cn(
                          'rounded px-1.5 py-0.5 text-[9px]',
                          STATUS_CLASS[trace.status],
                        )}
                      >
                        {STATUS_LABEL[trace.status]}
                      </span>
                      {trace.errorCount > 0 && (
                        <span
                          title={`记录到 ${trace.errorCount} 次错误（可能包含重试后恢复的错误）`}
                          className="ml-1 rounded bg-red-500/15 px-1 py-0.5 text-[9px] text-red-600 dark:text-red-400"
                        >
                          {trace.errorCount} 错
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1 align-top">
                      {integrity ? (
                        <span
                          title={
                            integrityIssueLines.length
                              ? integrityIssueLines.join('\n')
                              : '链路自检通过'
                          }
                          className={cn(
                            'rounded px-1.5 py-0.5 text-[9px]',
                            integrity.ok
                              ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                              : integrity.errorCount > 0
                                ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                                : 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
                          )}
                        >
                          {integrity.ok
                            ? '通过'
                            : integrity.errorCount > 0
                              ? `${integrity.errorCount} 错${integrity.warningCount ? `/${integrity.warningCount} 警` : ''}`
                              : `${integrity.warningCount} 警告`}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="max-w-[230px] px-2 py-1 align-top">
                      <div className="truncate font-medium">{trace.title || '（无标题）'}</div>
                      <div className="truncate font-mono text-[9px] text-muted-foreground">
                        {trace.traceId.slice(0, 8)} · 会话 {shortSessionId(trace.sessionId)}
                      </div>
                    </td>
                    <td className="max-w-[150px] truncate px-2 py-1 align-top font-mono text-muted-foreground">
                      {method}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1 align-top font-mono">
                      <span title="LLM 请求次数">L {trace.llmCalls}</span>
                      <span className="mx-1 text-muted-foreground">/</span>
                      <span title="工具执行次数">T {trace.toolCalls}</span>
                    </td>
                    <td className="px-2 py-1 align-top font-mono">{fmtMs(trace.duration)}</td>
                    <td
                      className="px-2 py-1 align-top font-mono"
                      title={`未缓存输入 ${trace.totalInputTokens.toLocaleString()}\n输出 ${trace.totalOutputTokens.toLocaleString()}\n缓存读 ${trace.totalCacheReadTokens.toLocaleString()} · 缓存写 ${trace.totalCacheWriteTokens.toLocaleString()}\n总计 ${trace.totalTokens.toLocaleString()} · 缓存命中 ${fmtPct(cacheHit)}`}
                    >
                      <div>
                        {fmtNum(trace.totalInputTokens)} / {fmtNum(trace.totalOutputTokens)}
                      </div>
                      <div className="text-[9px] text-muted-foreground">
                        缓存读 {fmtNum(trace.totalCacheReadTokens)} · 命中 {fmtPct(cacheHit)}
                      </div>
                    </td>
                    <td
                      className="whitespace-nowrap px-2 py-1 align-top font-mono"
                      title={costTitle(trace)}
                    >
                      {costLabel(trace)}
                      {trace.costSource && trace.costSource !== 'unavailable' && (
                        <div className="text-[9px] text-muted-foreground">
                          {trace.costSource === 'catalog-estimate' && trace.totalCost === 0
                            ? 'catalog-estimate'
                            : trace.costSource}
                        </div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1 align-top">
                      {aiEval?.status === 'completed' && aiEval.overallScore !== undefined ? (
                        <span
                          title={aiEval.summary}
                          className={cn(
                            'rounded px-1.5 py-0.5 font-mono text-[9px]',
                            aiEval.overallScore >= 4
                              ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                              : aiEval.overallScore >= 3
                                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
                                : 'bg-red-500/15 text-red-600 dark:text-red-400',
                          )}
                        >
                          AI {aiEval.overallScore.toFixed(1)}
                        </span>
                      ) : null}
                      {human?.rating === 'up' && <span title={human.note || '人工：有帮助'}> 👍</span>}
                      {human?.rating === 'down' && <span title={human.note || '人工：没帮助'}> 👎</span>}
                      {human?.note && !human.rating && (
                        <span title={human.note} className="ml-1 text-[9px] text-muted-foreground">备注</span>
                      )}
                      {!aiEval && !human?.rating && !human?.note && (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td
                      className="whitespace-nowrap px-2 py-1 align-top font-mono text-muted-foreground"
                      title={new Date(trace.startTime).toLocaleString()}
                    >
                      {fmtDateTime(trace.startTime)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1 border-t border-border px-2 py-1 text-[10px] text-muted-foreground">
        <span
          title="当前页记录的汇总"
          className="min-w-0 truncate"
        >
          本页 {traces.length} 条 · LLM {pageSummary.llm} · 工具 {pageSummary.tools} · Tokens{' '}
          {fmtNum(pageSummary.tokens)} · 成本 {pageSummary.cost === undefined ? '—' : fmtCost(pageSummary.cost)} · 平均耗时{' '}
          {fmtMs(pageSummary.avgDuration)}
          {pageSummary.errors > 0 ? ` · 错误 ${pageSummary.errors}` : ''}
        </span>
        <div className="flex items-center gap-1">
          <span>
            共 {total} 条 · 第 {page}/{pages} 页
          </span>
          <button
            type="button"
            title="加载上一页 Trace"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - limit))}
            className="rounded border border-border px-1.5 py-0.5 disabled:opacity-40"
          >
            上一页
          </button>
          <button
            type="button"
            title="加载下一页 Trace"
            disabled={offset + limit >= total}
            onClick={() => setOffset(offset + limit)}
            className="rounded border border-border px-1.5 py-0.5 disabled:opacity-40"
          >
            下一页
          </button>
        </div>
      </div>
    </div>
  );
}
