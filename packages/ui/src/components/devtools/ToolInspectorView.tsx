import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, RefreshCw, Search } from 'lucide-react';
import type { ObservabilityToolQueryResult, ToolExecution } from '@pi/types';
import { cn } from '@/lib/utils';
import { observabilityApi } from './api';
import { useDevtoolsFilterStore } from './store';
import { STATUS_CLASS, STATUS_LABEL, fmtDateTime, fmtMs, fmtNum } from './format';

/** Browser context recorded on a tool call's metadata (see trace-manager). */
function browserMeta(tool: ToolExecution): {
  site?: string;
  tokens?: number;
  truncated: boolean;
} {
  const meta = tool.metadata ?? {};
  const browser =
    meta.browser && typeof meta.browser === 'object'
      ? (meta.browser as Record<string, unknown>)
      : undefined;
  return {
    site: browser && typeof browser.site === 'string' ? browser.site : undefined,
    tokens:
      typeof meta.outputTokensEst === 'number' && Number.isFinite(meta.outputTokensEst)
        ? meta.outputTokensEst
        : undefined,
    truncated: meta.truncated === true,
  };
}

export function ToolInspectorView({
  refreshToken,
  onOpenInTrajectory,
}: {
  refreshToken: number;
  /** Open the tool call's span in the Trajectory tab. */
  onOpenInTrajectory?: (traceId: string, spanId: string) => void;
}) {
  const { search } = useDevtoolsFilterStore((state) => state.tools);
  const patchTools = useDevtoolsFilterStore((state) => state.patchTools);
  const setSearch = (value: string) => patchTools({ search: value });
  const [data, setData] = useState<ObservabilityToolQueryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [onlyBrowser, setOnlyBrowser] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(
        await observabilityApi.getToolQuery({
          search: search.trim() || undefined,
          onlyBrowser: onlyBrowser || undefined,
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [search, onlyBrowser]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  const open = (tool: ToolExecution) => {
    onOpenInTrajectory?.(tool.traceId, tool.spanId);
  };

  const renderCallRow = (tool: ToolExecution) => {
    const info = browserMeta(tool);
    return (
      <tr
        key={tool.toolExecutionId}
        data-tool-call={tool.spanId}
        tabIndex={0}
        role="button"
        title={`${tool.toolName} · ${fmtMs(tool.duration)}\nTrace ${tool.traceId}\n点击跳转到轨迹中的对应工具调用`}
        className="cursor-pointer border-t border-border/50 hover:bg-accent/50 focus:bg-accent/50 focus:outline-none"
        onClick={() => open(tool)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          open(tool);
        }}
      >
        <td className="px-2 py-0.5 font-mono font-medium">{tool.toolName}</td>
        <td className="px-2 py-0.5 font-mono text-muted-foreground">{info.site ?? '—'}</td>
        <td className="px-2 py-0.5">
          <span className={cn('rounded px-1 py-0.5 text-[9px]', STATUS_CLASS[tool.status])}>
            {STATUS_LABEL[tool.status as keyof typeof STATUS_LABEL] ?? tool.status}
          </span>
        </td>
        <td className="px-2 py-0.5 font-mono">{fmtMs(tool.duration)}</td>
        <td className="px-2 py-0.5 font-mono text-muted-foreground">
          {info.tokens !== undefined ? `~${fmtNum(info.tokens)}` : '—'}
        </td>
        <td className="px-2 py-0.5 font-mono">{info.truncated ? '是' : '—'}</td>
        <td className="px-2 py-0.5 font-mono text-muted-foreground">
          {tool.traceId.slice(0, 8)}
        </td>
        <td className="px-2 py-0.5 font-mono text-muted-foreground">
          {fmtDateTime(tool.startTime)}
        </td>
        <td className="px-2 py-0.5 text-right text-muted-foreground">
          <ExternalLink className="h-3 w-3" aria-hidden />
        </td>
      </tr>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-2 py-1.5 text-[10px]">
        <div className="relative">
          <Search className="pointer-events-none absolute left-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="按工具名搜索…"
            className="h-6 w-40 rounded border border-border bg-background pl-6 pr-1.5 text-[10px] outline-none focus:border-primary"
          />
        </div>
        <span className="text-muted-foreground">共 {data?.total ?? 0} 次调用</span>
        <button
          type="button"
          aria-pressed={onlyBrowser}
          title="只显示浏览器插件（browser_*）的工具调用"
          onClick={() => setOnlyBrowser((value) => !value)}
          className={cn(
            'rounded border px-1.5 py-0.5',
            onlyBrowser
              ? 'border-primary bg-primary/10 text-primary'
              : 'border-border hover:bg-accent',
          )}
        >
          只看浏览器
        </button>
        <span className="ml-auto text-[9px] text-muted-foreground">
          点击一行跳转到轨迹中的对应工具调用
        </span>
        <button
          type="button"
          title="刷新工具调用统计"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 hover:bg-accent"
        >
          <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} /> 刷新
        </button>
      </div>
      {error && <div className="px-2 py-1 text-[11px] text-red-600 dark:text-red-400">{error}</div>}
      {!data ? (
        <div className="flex flex-1 items-center justify-center text-[11px] text-muted-foreground">正在加载…</div>
      ) : data.total === 0 ? (
        <div className="flex flex-1 items-center justify-center text-[11px] text-muted-foreground">
          还没有工具调用记录
        </div>
      ) : (
        <div className="min-h-0 flex-1 space-y-2 overflow-auto p-2">
          <div className="rounded-md border border-border bg-card p-2">
            <div className="mb-1 text-[11px] font-medium">工具统计</div>
            <div className="overflow-auto">
              <table className="w-full min-w-[680px] text-left text-[10px]">
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="py-0.5 pr-2 font-medium">工具</th>
                    <th className="py-0.5 pr-2 font-medium">调用</th>
                    <th className="py-0.5 pr-2 font-medium">错误</th>
                    <th className="py-0.5 pr-2 font-medium">成功率</th>
                    <th className="py-0.5 pr-2 font-medium">平均</th>
                    <th className="py-0.5 pr-2 font-medium">最大</th>
                    <th className="py-0.5 pr-2 font-medium" title="工具返回内容的估算 token 合计（文本）">输出估算</th>
                    <th className="py-0.5 font-medium">截断</th>
                  </tr>
                </thead>
                <tbody>
                  {data.stats.map((tool) => (
                    <tr key={tool.toolName} className="border-t border-border/50">
                      <td className="py-0.5 pr-2 font-mono">{tool.toolName}</td>
                      <td className="py-0.5 pr-2 font-mono">{tool.calls}</td>
                      <td className={cn('py-0.5 pr-2 font-mono', tool.errors > 0 && 'text-red-600 dark:text-red-400')}>
                        {tool.errors}
                      </td>
                      <td className="py-0.5 pr-2 font-mono">
                        {tool.calls > 0 ? `${(((tool.calls - tool.errors) / tool.calls) * 100).toFixed(1)}%` : '—'}
                      </td>
                      <td className="py-0.5 pr-2 font-mono">{fmtMs(tool.avgDurationMs)}</td>
                      <td className="py-0.5 pr-2 font-mono">{fmtMs(tool.maxDurationMs)}</td>
                      <td className="py-0.5 pr-2 font-mono text-muted-foreground">
                        {tool.totalOutputTokensEst ? `~${fmtNum(tool.totalOutputTokensEst)}` : '—'}
                      </td>
                      <td className="py-0.5 font-mono text-muted-foreground">
                        {tool.truncatedCalls ? tool.truncatedCalls : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-md border border-border bg-card p-2">
            <div className="mb-1 text-[11px] font-medium">最慢的调用</div>
            <div className="overflow-auto">
              <table className="w-full min-w-[680px] text-left text-[10px]">
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="px-2 py-0.5 font-medium">工具</th>
                    <th className="px-2 py-0.5 font-medium">网站</th>
                    <th className="px-2 py-0.5 font-medium">状态</th>
                    <th className="px-2 py-0.5 font-medium">耗时</th>
                    <th className="px-2 py-0.5 font-medium" title="工具返回内容的估算 token（文本）">输出估算</th>
                    <th className="px-2 py-0.5 font-medium">截断</th>
                    <th className="px-2 py-0.5 font-medium">Trace</th>
                    <th className="px-2 py-0.5 font-medium">时间</th>
                    <th className="px-2 py-0.5 font-medium" />
                  </tr>
                </thead>
                <tbody>{data.slowest.map((tool) => renderCallRow(tool))}</tbody>
              </table>
            </div>
          </div>

          <div className="rounded-md border border-border bg-card p-2">
            <div className="mb-1 text-[11px] font-medium">最近的调用</div>
            <div className="overflow-auto">
              <table className="w-full min-w-[680px] text-left text-[10px]">
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="px-2 py-0.5 font-medium">工具</th>
                    <th className="px-2 py-0.5 font-medium">网站</th>
                    <th className="px-2 py-0.5 font-medium">状态</th>
                    <th className="px-2 py-0.5 font-medium">耗时</th>
                    <th className="px-2 py-0.5 font-medium" title="工具返回内容的估算 token（文本）">输出估算</th>
                    <th className="px-2 py-0.5 font-medium">截断</th>
                    <th className="px-2 py-0.5 font-medium">Trace</th>
                    <th className="px-2 py-0.5 font-medium">时间</th>
                    <th className="px-2 py-0.5 font-medium" />
                  </tr>
                </thead>
                <tbody>{data.recent.map((tool) => renderCallRow(tool))}</tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
