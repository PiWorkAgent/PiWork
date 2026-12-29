import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ObservabilityUsageStats } from '@pi/types';
import { cn } from '@/lib/utils';
import { observabilityApi } from './api';
import { fmtCost, fmtMs, fmtNum, fmtPct } from './format';

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-md border border-border bg-card px-2 py-1.5">
      <div className="text-[9px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="text-[14px] font-semibold">{value}</div>
      {sub && <div className="text-[9px] text-muted-foreground">{sub}</div>}
    </div>
  );
}

export function OverviewView() {
  const [stats, setStats] = useState<ObservabilityUsageStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setStats(await observabilityApi.getUsageStats({}));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  if (error) {
    return <div className="p-3 text-[11px] text-red-600 dark:text-red-400">{error}</div>;
  }
  if (!stats) {
    return (
      <div className="flex h-full items-center justify-center text-[11px] text-muted-foreground">
        正在加载统计…
      </div>
    );
  }
  const { quality, totals, buckets, byModel, byTool } = stats;
  if (totals.traces === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-[11px] text-muted-foreground">
        <div>还没有可统计的真实运行数据。</div>
        <button
          type="button"
          title="刷新运行统计"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 hover:bg-accent"
        >
          <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} /> 刷新
        </button>
      </div>
    );
  }
  const maxBucketTraces = Math.max(1, ...buckets.map((bucket) => bucket.traces));

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-auto p-2">
      <div className="flex items-center justify-between">
        <div className="text-[11px] font-medium">运行概览（全部会话）</div>
        <button
          type="button"
          title="刷新运行统计"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] hover:bg-accent"
        >
          <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} /> 刷新
        </button>
      </div>

      <div className="grid grid-cols-3 gap-1.5">
        <StatCard label="Trace 总数" value={String(totals.traces)} sub={`完成 ${totals.completed} · 失败 ${totals.failed} · 运行中 ${totals.running} · 取消 ${totals.cancelled}`} />
        <StatCard label="LLM 调用" value={String(totals.llmCalls)} />
        <StatCard label="工具调用" value={String(totals.toolCalls)} />
        <StatCard
          label="总 Tokens"
          value={fmtNum(totals.totalTokens)}
          sub={`入 ${fmtNum(totals.inputTokens)} · 出 ${fmtNum(totals.outputTokens)} · 缓存读 ${fmtNum(totals.cacheReadTokens)}${
            (totals.toolOutputTokensEst ?? 0) > 0
              ? ` · 工具返回估算 ~${fmtNum(totals.toolOutputTokensEst)}`
              : ''
          }`}
        />
        <StatCard label="总成本" value={fmtCost(totals.cost)} />
        <StatCard label="平均耗时 / 错误率" value={`${fmtMs(totals.avgDurationMs)} · ${fmtPct(totals.errorRate)}`} />
        <StatCard
          label="链路自检"
          value={`${quality.integrityPassed} 通过`}
          sub={`${quality.integrityWarnings} 警告 · ${quality.integrityErrors} 错误`}
        />
        <StatCard
          label="AI 评估平均分"
          value={quality.avgAiScore === undefined ? '—' : `${quality.avgAiScore.toFixed(1)}/5`}
          sub={`${quality.aiEvaluated} 条已评估`}
        />
        <StatCard
          label="人工反馈"
          value={`👍 ${quality.humanUp} · 👎 ${quality.humanDown}`}
        />
      </div>

      <div className="rounded-md border border-border bg-card p-2">
        <div className="mb-1 text-[11px] font-medium">Trace 趋势（按日期）</div>
        <div className="flex items-end gap-1" style={{ height: 90 }}>
          {buckets.map((bucket) => (
            <div key={bucket.date} className="flex min-w-0 flex-1 flex-col items-center gap-0.5" title={`${bucket.date}: ${bucket.traces} traces · ${fmtNum(bucket.tokens)} tokens · ${fmtCost(bucket.cost)}`}>
              <div
                className={cn(
                  'w-full max-w-[28px] rounded-t',
                  bucket.errors > 0 ? 'bg-red-500/70' : 'bg-primary/70',
                )}
                style={{ height: Math.max(2, (bucket.traces / maxBucketTraces) * 70) }}
              />
              <span className="w-full truncate text-center text-[8px] text-muted-foreground">
                {bucket.date.slice(5)}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-md border border-border bg-card p-2">
        <div className="mb-1 text-[11px] font-medium">模型调用分布</div>
        <table className="w-full text-left text-[10px]">
          <thead className="text-muted-foreground">
            <tr>
              <th className="py-0.5 font-medium">Provider / Model</th>
              <th className="py-0.5 font-medium">调用</th>
              <th className="py-0.5 font-medium">Tokens</th>
              <th className="py-0.5 font-medium">成本</th>
              <th className="py-0.5 font-medium">平均延迟</th>
              <th className="py-0.5 font-medium">错误</th>
            </tr>
          </thead>
          <tbody>
            {byModel.map((model) => (
              <tr key={`${model.provider}::${model.model}`} className="border-t border-border/50">
                <td className="max-w-[180px] truncate py-0.5 font-mono">
                  {model.provider}/{model.model}
                </td>
                <td className="py-0.5 font-mono">{model.calls}</td>
                <td className="py-0.5 font-mono">{fmtNum(model.totalTokens)}</td>
                <td className="py-0.5 font-mono">{fmtCost(model.cost)}</td>
                <td className="py-0.5 font-mono">{fmtMs(model.avgLatencyMs)}</td>
                <td className={cn('py-0.5 font-mono', model.errors > 0 && 'text-red-600 dark:text-red-400')}>
                  {model.errors}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="rounded-md border border-border bg-card p-2">
        <div className="mb-1 text-[11px] font-medium">工具调用分布</div>
        {byTool.length === 0 ? (
          <div className="text-[10px] text-muted-foreground">暂无工具调用</div>
        ) : (
          <table className="w-full text-left text-[10px]">
            <thead className="text-muted-foreground">
              <tr>
                <th className="py-0.5 font-medium">工具</th>
                <th className="py-0.5 font-medium">调用</th>
                <th className="py-0.5 font-medium">错误</th>
                <th className="py-0.5 font-medium">平均</th>
                <th className="py-0.5 font-medium">最大</th>
                <th className="py-0.5 font-medium" title="工具返回内容的估算 token 合计（文本）">输出估算</th>
              </tr>
            </thead>
            <tbody>
              {byTool.map((tool) => (
                <tr key={tool.toolName} className="border-t border-border/50">
                  <td className="py-0.5 font-mono">{tool.toolName}</td>
                  <td className="py-0.5 font-mono">{tool.calls}</td>
                  <td className={cn('py-0.5 font-mono', tool.errors > 0 && 'text-red-600 dark:text-red-400')}>
                    {tool.errors}
                  </td>
                  <td className="py-0.5 font-mono">{fmtMs(tool.avgDurationMs)}</td>
                  <td className="py-0.5 font-mono">{fmtMs(tool.maxDurationMs)}</td>
                  <td className="py-0.5 font-mono text-muted-foreground">
                    {tool.totalOutputTokensEst ? `~${fmtNum(tool.totalOutputTokensEst)}` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
