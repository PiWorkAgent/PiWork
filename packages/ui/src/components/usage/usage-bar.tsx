import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUp, ArrowDown, Database } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useSDK } from '@/hooks/use-sdk';
import { useUIStore } from '@/stores/ui-store';
import { useComposerStore } from '@/stores/composer-store';
import { useI18n } from '@/i18n';
import type { Message, AssistantMessage } from '@pi/types';

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return n.toLocaleString();
}

/**
 * Session totals over the transcript the reader is looking at (the active
 * branch). Messages come from the session reader, which is refreshed after
 * every run and merges a turn's model calls into one message — so live and
 * reloaded numbers agree, and abandoned branches never leak into the total.
 */
function computeStatsFromMessages(messages: Message[]): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
} {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let total = 0;

  for (const m of messages) {
    if (m.role === 'assistant') {
      const usage = (m as AssistantMessage).usage;
      if (usage) {
        input += usage.inputTokens;
        output += usage.outputTokens;
        total += usage.totalTokens;
        cacheRead += usage.cacheReadTokens ?? 0;
        cacheWrite += usage.cacheWriteTokens ?? 0;
      }
    }
  }

  return { input, output, cacheRead, cacheWrite, total };
}

export function UsageBar() {
  const { t } = useI18n();
  const sdk = useSDK();
  const activeSessionId = useUIStore((s) => s.activeSessionId);
  const liveStats = useComposerStore((s) => s.sessionStats);
  const liveContextUsage = useComposerStore((s) => s.contextUsage);

  const { data: session } = useQuery({
    queryKey: ['session', activeSessionId],
    queryFn: () => sdk.session.get(activeSessionId!),
    enabled: !!activeSessionId,
    staleTime: 0,
  });

  const storedMessages = session?.messages ?? [];
  const tokens = useMemo(() => computeStatsFromMessages(storedMessages), [storedMessages]);

  // Live chunk while a run just ended; otherwise the figure the session
  // reader computed from the file (reopened conversation).
  const ctx = liveStats?.contextUsage ?? liveContextUsage ?? session?.contextUsage ?? undefined;

  const totalInput = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const cacheShare = totalInput > 0 ? (tokens.cacheRead / totalInput) * 100 : 0;

  const hasData = tokens.total > 0 || (ctx?.percent != null);

  if (!hasData) {
    return (
      <div className="flex items-center px-4 py-1 border-t text-[0.6875rem] text-muted-foreground/40 shrink-0">
        No usage data yet
      </div>
    );
  }

  return (
    // A size container like the composer's tools row: the stats must not
    // wrap into two lines when a preview panel narrows the chat column. The
    // least important numbers step aside instead.
    <div className="@container flex min-w-0 items-center gap-3 overflow-hidden px-4 py-1 border-t text-[0.6875rem] text-muted-foreground/80 shrink-0 @max-[420px]:gap-2">
      {/* Input tokens. The API reports input without the cached part; the
          tooltip makes both that and the real total explicit. */}
      <span
        className="flex shrink-0 items-center gap-0.5 whitespace-nowrap"
        title={`${t('输入 tokens（未缓存）：{value}', { value: tokens.input.toLocaleString() })}\n${t('总输入（含缓存）：{value}', { value: totalInput.toLocaleString() })}`}
      >
        <ArrowUp className="h-3 w-3" />
        {formatTokens(tokens.input)}
      </span>
      {/* Output tokens */}
      <span
        className="flex shrink-0 items-center gap-0.5 whitespace-nowrap"
        title={t('输出 tokens：{value}', { value: tokens.output.toLocaleString() })}
      >
        <ArrowDown className="h-3 w-3" />
        {formatTokens(tokens.output)}
      </span>
      {/* Cache read */}
      {tokens.cacheRead > 0 && (
        <span
          className="flex shrink-0 items-center gap-0.5 whitespace-nowrap @max-[420px]:hidden"
          title={`${t('缓存读取：{value}（占输入 {percent}%）', { value: tokens.cacheRead.toLocaleString(), percent: cacheShare.toFixed(1) })}\n${t('缓存写入：{value}', { value: tokens.cacheWrite.toLocaleString() })}`}
        >
          <Database className="h-3 w-3" />
          {formatTokens(tokens.cacheRead)}
        </span>
      )}
      <div className="min-w-0 flex-1" />
      {/* Context window usage. The SDK reports `percent` on a 0–100 scale
          (getContextUsage), not 0–1 — thresholds, width and label all use it
          directly. */}
      {ctx && ctx.percent != null && (
        <span
          title={t('上下文占用：{tokens} / {window}（{percent}%）', {
            tokens: ctx.tokens?.toLocaleString() ?? '?',
            window: ctx.contextWindow.toLocaleString(),
            percent: ctx.percent.toFixed(1),
          })}
          className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
        >
          <div className="h-1.5 w-20 bg-muted rounded-full overflow-hidden">
            <div
              className={cn(
                'h-full rounded-full transition-all duration-500',
                ctx.percent > 80
                  ? 'bg-destructive/80'
                  : ctx.percent > 60
                    ? 'bg-amber-400/80'
                    : 'bg-foreground/40',
              )}
              style={{ width: `${Math.min(ctx.percent, 100)}%` }}
            />
          </div>
          <span className="text-[0.625rem]">{ctx.percent.toFixed(0)}%</span>
        </span>
      )}
    </div>
  );
}
