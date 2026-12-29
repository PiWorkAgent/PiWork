import { useEffect, useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import type {
  ContextSnapshot,
  ObservabilityContextDiff,
  ObservabilityEvent,
  ObservabilitySpan,
  ObservabilityTraceDetail,
} from '@pi/types';
import { cn } from '@/lib/utils';
import { observabilityApi } from './api';
import { ContentBlocks, ContextViewer } from './ContextViewer';
import { HttpCaptureSection } from './HttpCaptureView';
import { CopyButton, JsonView, ShortId } from './JsonView';
import {
  EVENT_LABEL,
  fmtOffset,
  SPAN_BADGE,
  SPAN_TEXT_COLOR,
  SPAN_TYPE_LABEL,
  STATUS_CLASS,
  STATUS_LABEL,
  fmtCost,
  fmtDateTime,
  fmtMs,
  fmtNum,
  eventSummary,
  spanSummary,
} from './format';

export type DevtoolsSelection =
  | { kind: 'span'; spanId: string }
  | { kind: 'event'; eventId: string };

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded border border-border bg-muted/20 px-2 py-1">
      <div className="text-[9px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="break-words text-[11px]">{children}</div>
    </div>
  );
}

function Section({
  title,
  children,
  defaultOpen = true,
}: {
  title: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
}) {
  return (
    <details open={defaultOpen} className="rounded border border-border bg-card">
      <summary className="cursor-pointer px-2 py-1 text-[11px] font-medium">{title}</summary>
      <div className="space-y-1.5 border-t border-border p-2">{children}</div>
    </details>
  );
}

function snapshotIdOfSpan(span: ObservabilitySpan): string | undefined {
  const meta = span.metadata ?? {};
  if (span.type === 'context' && typeof meta.snapshotId === 'string') return meta.snapshotId;
  if (span.type === 'llm' && typeof meta.contextSnapshotId === 'string') return meta.contextSnapshotId;
  return undefined;
}

function UsageGrid({ usage }: { usage: Record<string, unknown> }) {
  return (
    <div className="grid grid-cols-2 gap-1.5">
      <Field label="输入 tokens">{fmtNum(Number(usage.inputTokens ?? 0))}</Field>
      <Field label="输出 tokens">{fmtNum(Number(usage.outputTokens ?? 0))}</Field>
      <Field label="缓存读">{fmtNum(Number(usage.cacheReadTokens ?? 0))}</Field>
      <Field label="缓存写">{fmtNum(Number(usage.cacheWriteTokens ?? 0))}</Field>
      <Field label="总 tokens">{fmtNum(Number(usage.totalTokens ?? 0))}</Field>
      <Field label="成本（实际 / 估算）">
        {usage.actualCost != null ? fmtCost(Number(usage.actualCost)) : '—'} /{' '}
        {usage.estimatedCost != null ? fmtCost(Number(usage.estimatedCost)) : '—'}
      </Field>
      <Field label="数据来源">
        {String(usage.usageSource ?? 'unavailable')}
      </Field>
      <Field label="币种">{String(usage.currency ?? 'USD')}</Field>
    </div>
  );
}

function LlmDetail({
  span,
  snapshot,
  diff,
  snapshotLoading,
}: {
  span: ObservabilitySpan;
  snapshot: ContextSnapshot | null;
  diff: ObservabilityContextDiff | null;
  snapshotLoading?: boolean;
}) {
  const meta = span.metadata ?? {};
  const usage = meta.usage as Record<string, unknown> | undefined;
  const streaming = meta.streaming as Record<string, unknown> | undefined;
  const blocks = Array.isArray(meta.blocks)
    ? (meta.blocks as Array<Record<string, unknown>>)
    : [];
  const rawStopReason = typeof meta.rawStopReason === 'string' ? meta.rawStopReason : undefined;
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-1.5">
        <Field label="Provider">{String(meta.provider ?? '—')}</Field>
        <Field label="Model">{String(meta.model ?? '—')}</Field>
        <Field label="API">{String(meta.api ?? '—')}</Field>
        <Field label="Thinking">{String(meta.thinkingLevel ?? '—')}</Field>
        <Field label="停止原因">{String(meta.stopReason ?? '—')}</Field>
        <Field label="原始停止原因">{rawStopReason ?? '—'}</Field>
        <Field label="Response ID">{String(meta.responseId ?? '—')}</Field>
        <Field label="Turn">#{String(meta.turnIndex ?? '—')}</Field>
        <Field label="TTFT">{fmtMs(meta.ttftMs as number | null)}</Field>
        <Field label="解码耗时">{fmtMs(meta.decodeMs as number | null)}</Field>
        <Field label="文本 / 思考字符">
          {fmtNum(Number(meta.textChars ?? 0))} / {fmtNum(Number(meta.thinkingChars ?? 0))}
        </Field>
        <Field label="工具调用数">{Number(meta.toolCalls ?? 0)}</Field>
      </div>
      {blocks.length > 0 && (
        <Section title={`流式内容块（${blocks.length}）`} defaultOpen={false}>
          <div className="space-y-0.5">
            {blocks.map((block, index) => {
              const startAt = typeof block.startAt === 'number' ? block.startAt : undefined;
              const endAt = typeof block.endAt === 'number' ? block.endAt : undefined;
              return (
                <div
                  key={index}
                  className="flex items-center gap-2 rounded border border-border bg-muted/20 px-2 py-1 text-[10px]"
                >
                  <span className="rounded bg-muted px-1 py-0.5 font-mono">
                    {String(block.type ?? '?')}
                  </span>
                  <span className="font-mono text-muted-foreground">
                    #{String(block.index ?? index)}
                  </span>
                  {typeof block.toolName === 'string' && (
                    <span className="font-mono">{block.toolName}</span>
                  )}
                  <span className="ml-auto font-mono text-muted-foreground">
                    {startAt !== undefined ? fmtOffset(startAt, span.startTime) : '—'}
                    {startAt !== undefined && endAt !== undefined
                      ? ` · ${fmtMs(Math.max(0, endAt - startAt))}`
                      : ''}
                  </span>
                  <span className="font-mono">{fmtNum(Number(block.chars ?? 0))} 字符</span>
                </div>
              );
            })}
          </div>
        </Section>
      )}
      {streaming && (
        <div className="rounded border border-blue-500/30 bg-blue-500/5 px-2 py-1 text-[10px] text-blue-700 dark:text-blue-300">
          流式进行中：{fmtMs(Number(streaming.elapsedMs ?? 0))} · 文本 {Number(streaming.textChars ?? 0)} 字符 · 工具调用{' '}
          {Number(streaming.toolCalls ?? 0)}
        </div>
      )}
      {usage && <Section title="Token 用量与成本"><UsageGrid usage={usage} /></Section>}
      {span.error && (
        <Section title="错误">
          <div className="whitespace-pre-wrap text-[11px] text-red-600 dark:text-red-400">
            {span.error.type ? `[${span.error.type}] ` : ''}
            {span.error.message}
          </div>
        </Section>
      )}
      {Array.isArray(meta.diagnostics) && meta.diagnostics.length > 0 && (
        <Section title={`诊断（${meta.diagnostics.length}）`}>
          <JsonView value={meta.diagnostics} maxHeight={180} />
        </Section>
      )}
      {span.output !== undefined && (
        <Section title="模型输出">
          <ContentBlocks content={span.output} />
        </Section>
      )}
      {snapshot ? (
        <Section title="请求上下文快照（pre-request）">
          <ContextViewer snapshot={snapshot} diff={diff} />
        </Section>
      ) : snapshotLoading ? (
        <Section title="请求上下文快照（pre-request）">
          <div className="text-[11px] text-muted-foreground">正在加载上下文快照…</div>
        </Section>
      ) : null}
      {span.input !== undefined && (
        <Section title="输入" defaultOpen={false}>
          <JsonView value={span.input} maxHeight={220} />
        </Section>
      )}
      {span.http && <HttpCaptureSection capture={span.http} span={span} />}
    </div>
  );
}

function ToolDetail({
  span,
  detail,
  onSelectSpan,
}: {
  span: ObservabilitySpan;
  detail: ObservabilityTraceDetail;
  onSelectSpan?: (spanId: string) => void;
}) {
  const execution = detail.toolExecutions.find((item) => item.spanId === span.spanId);
  const meta = span.metadata ?? {};
  const browser =
    meta.browser && typeof meta.browser === 'object'
      ? (meta.browser as Record<string, unknown>)
      : undefined;
  const childOps = detail.spans.filter(
    (item) => item.parentSpanId === span.spanId && item.type === 'custom',
  );
  const notes =
    browser?.injectedNotes && typeof browser.injectedNotes === 'object'
      ? (browser.injectedNotes as Record<string, unknown>)
      : undefined;
  const observe =
    browser?.observe && typeof browser.observe === 'object'
      ? (browser.observe as Record<string, unknown>)
      : undefined;
  const authKind =
    browser?.authKind === 'login' ? '登录页' : browser?.authKind === 'captcha' ? '人机验证' : '—';
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-1.5">
        <Field label="工具">{span.name}</Field>
        <Field label="Tool Call ID">{String(meta.toolCallId ?? '—')}</Field>
        <Field label="耗时来源">{String(meta.timing ?? '—')}</Field>
        <Field label="结果字符数">{fmtNum(Number(meta.outputChars ?? 0))}</Field>
        <Field label="输出估算 tokens（文本）">
          {typeof meta.outputTokensEst === 'number' ? `~${fmtNum(meta.outputTokensEst)}` : '—'}
        </Field>
        <Field label="截断 / 图片">
          {meta.truncated === true ? '截断' : '否'}
          {typeof meta.outputImages === 'number' && meta.outputImages > 0
            ? ` · 返回 ${meta.outputImages} 张图`
            : ''}
          {typeof meta.imagesDropped === 'number' && meta.imagesDropped > 0
            ? ` · 丢图 ${meta.imagesDropped}`
            : ''}
        </Field>
        <Field label="状态">{STATUS_LABEL[span.status]}</Field>
        <Field label="嵌套于">{String(meta.parentToolCallId ?? '—')}</Field>
      </div>
      {browser && (
        <Section title="浏览器上下文">
          <div className="grid grid-cols-2 gap-1.5">
            <Field label="网站">{String(browser.site ?? '—')}</Field>
            <Field label="标签页">{String(browser.tabId ?? '—')}</Field>
            <Field label="页面类型">{authKind}</Field>
            <Field label="结果截断">{browser.truncated === true ? '是' : '否'}</Field>
            <Field label="注入记忆">
              {notes
                ? `${Number(notes.count ?? (Array.isArray(notes.ids) ? notes.ids.length : 0))} 条${
                    typeof notes.chars === 'number' ? ` · ${fmtNum(notes.chars)} 字` : ''
                  }`
                : '—'}
            </Field>
            <Field label="配方提示">
              {Array.isArray(browser.recipeHints) && browser.recipeHints.length > 0
                ? browser.recipeHints.map(String).join('、')
                : '—'}
            </Field>
            <Field label="回放配方">
              {typeof browser.recipe === 'string'
                ? `${browser.recipe}${browser.recipeReplay === true ? ' · 回放' : ''}`
                : '—'}
            </Field>
            <Field label="步数 / 失败步">
              {typeof browser.steps === 'number'
                ? `${browser.steps}${typeof browser.failedStep === 'number' && browser.failedStep > 0 ? ` / 第 ${browser.failedStep} 步` : ''}`
                : '—'}
            </Field>
            {observe && (
              <Field label="观察">
                {typeof observe.shown === 'number' ? `${fmtNum(observe.shown)} 个元素` : '—'}
                {typeof observe.total === 'number' && observe.total !== observe.shown
                  ? `（共 ${fmtNum(observe.total)}）`
                  : ''}
                {typeof observe.mode === 'string' ? ` · ${observe.mode}` : ''}
              </Field>
            )}
          </div>
          {notes && Array.isArray(notes.ids) && notes.ids.length > 0 && (
            <div className="truncate font-mono text-[10px] text-muted-foreground">
              记忆 ID：{notes.ids.map(String).join(', ')}
            </div>
          )}
        </Section>
      )}
      {childOps.length > 0 && (
        <Section title={`子步骤（${childOps.length}）`}>
          <div className="space-y-0.5">
            {childOps.map((op) => (
              <button
                key={op.spanId}
                type="button"
                title="查看此子步骤"
                onClick={() => onSelectSpan?.(op.spanId)}
                className="flex w-full items-center gap-2 rounded border border-border bg-muted/20 px-2 py-1 text-left text-[10px] hover:bg-accent"
              >
                <span className="font-mono">{op.name}</span>
                <span className="ml-auto font-mono text-muted-foreground">
                  {fmtOffset(op.startTime, span.startTime)} · {fmtMs(op.duration)}
                </span>
              </button>
            ))}
          </div>
        </Section>
      )}
      {span.error && (
        <Section title="错误">
          <div className="whitespace-pre-wrap text-[11px] text-red-600 dark:text-red-400">
            {span.error.message}
          </div>
        </Section>
      )}
      <Section title="输入参数">
        <JsonView value={execution?.input ?? span.input} maxHeight={260} />
      </Section>
      <Section title="输出结果">
        {execution?.output !== undefined || span.output !== undefined ? (
          <ContentBlocks content={execution?.output ?? span.output} />
        ) : (
          <span className="text-[11px] text-muted-foreground">（尚未产生输出或载荷未保存）</span>
        )}
      </Section>
    </div>
  );
}

export function SpanDetail({
  detail,
  selection,
  onClose,
  onSelectSpan,
  onOpenInTrajectory,
  sessionWideContext,
}: {
  detail: ObservabilityTraceDetail;
  selection: DevtoolsSelection | null;
  onClose?: () => void;
  onSelectSpan?: (spanId: string) => void;
  /** Shows an action button to jump to this record in the Trajectory tab. */
  onOpenInTrajectory?: () => void;
  /** Override whether context diff compares across the whole session. */
  sessionWideContext?: boolean;
}) {
  const [rawMode, setRawMode] = useState(false);
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [diff, setDiff] = useState<ObservabilityContextDiff | null>(null);
  const span =
    selection?.kind === 'span'
      ? detail.spans.find((item) => item.spanId === selection.spanId)
      : undefined;
  const event =
    selection?.kind === 'event'
      ? detail.events.find((item) => item.eventId === selection.eventId)
      : undefined;
  const snapshotId = span
    ? snapshotIdOfSpan(span)
    : event?.eventType === 'context.captured' && event.payload && typeof event.payload === 'object'
      ? (event.payload as Record<string, unknown>).snapshotId?.toString()
      : undefined;
  const sessionWide = sessionWideContext ?? detail.trace.metadata?.sessionWide === true;

  useEffect(() => {
    setRawMode(false);
    setSnapshot(null);
    setDiff(null);
    setSnapshotLoading(Boolean(snapshotId));
    if (!snapshotId) return;
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await observabilityApi.getContextSnapshotDetail(snapshotId);
        if (cancelled) return;
        setSnapshot(loaded);
        if (loaded) {
          const contextDiff = await observabilityApi.getContextDiff({
            traceId: loaded.traceId,
            toSnapshotId: loaded.snapshotId,
            sessionWide,
          });
          if (!cancelled) setDiff(contextDiff);
        }
      } catch {
        /* detail is best-effort; show what we already have */
      } finally {
        if (!cancelled) setSnapshotLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [snapshotId, sessionWide]);

  if (!span && !event) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-[11px] text-muted-foreground">
        选择一个事件或 Span 查看详情
      </div>
    );
  }

  const selected = span ?? event!;
  const meta = span?.metadata ?? {};
  const typeLabel = span ? SPAN_TYPE_LABEL[span.type] : 'Event';
  const displayName = span ? span.name : EVENT_LABEL[event!.eventType];
  const status = span ? span.status : 'completed';

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-start justify-between gap-2 border-b border-border px-2 py-1.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span
              className={cn(
                'rounded px-1.5 py-0.5 text-[10px] font-medium',
                span ? SPAN_BADGE[span.type] : 'bg-muted text-muted-foreground',
              )}
            >
              {typeLabel}
            </span>
            <span
              className={cn(
                'rounded px-1.5 py-0.5 text-[10px]',
                STATUS_CLASS[status] ?? 'bg-muted text-muted-foreground',
              )}
            >
              {typeof status === 'string' ? (STATUS_LABEL[status as keyof typeof STATUS_LABEL] ?? status) : status}
            </span>
            <CopyButton value={span ?? event} />
            {onOpenInTrajectory && (
              <button
                type="button"
                title="在轨迹中打开此记录"
                aria-label="在轨迹中打开"
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={onOpenInTrajectory}
              >
                <ExternalLink className="h-3 w-3" />
              </button>
            )}
            <button
              type="button"
              title={rawMode ? '返回结构化详情视图' : '查看该记录的原始 JSON'}
              className={cn(
                'rounded px-1.5 py-0.5 text-[10px]',
                rawMode ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent',
              )}
              onClick={() => setRawMode((value) => !value)}
            >
              JSON
            </button>
          </div>
          <div className={cn('mt-1 truncate text-[12px] font-semibold', span && SPAN_TEXT_COLOR[span.type])}>
            {displayName}
          </div>
          <div className="truncate text-[10px] text-muted-foreground">
            {span ? spanSummary(span) || span.spanId.slice(0, 8) : eventSummary(event!) || event!.eventType}
          </div>
        </div>
        {onClose && (
          <button
            type="button"
            title="关闭详情面板"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onClose}
            aria-label="关闭详情"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-auto p-2">
        {rawMode ? (
          <JsonView value={span ?? event} maxHeight={10_000} />
        ) : span ? (
          <>
            <div className="grid grid-cols-2 gap-1.5">
              <Field label="Span ID（内部）">
                <ShortId value={span.spanId} />
              </Field>
              <Field label="Parent">
                {span.parentSpanId ? (
                  <button
                    type="button"
                    title={`跳转到父 Span：${span.parentSpanId}`}
                    className="font-mono text-[10px] text-primary hover:underline"
                    onClick={() => onSelectSpan?.(span.parentSpanId!)}
                  >
                    {span.parentSpanId.slice(0, 8)}
                  </button>
                ) : (
                  '—'
                )}
              </Field>
              <Field label="开始时间">{fmtDateTime(span.startTime)}</Field>
              <Field label="耗时">{fmtMs(span.duration)}</Field>
              <Field label="所属 Trace">
                <ShortId value={span.traceId} />
              </Field>
            </div>
            {span.type === 'llm' && (
              <LlmDetail span={span} snapshot={snapshot} diff={diff} snapshotLoading={snapshotLoading} />
            )}
            {span.type === 'tool' && (
              <ToolDetail span={span} detail={detail} onSelectSpan={onSelectSpan} />
            )}
            {span.type === 'context' && (
              <>
                {snapshot ? (
                  <ContextViewer snapshot={snapshot} diff={diff} />
                ) : (
                  <div className="rounded border border-dashed border-border p-2 text-center text-[11px] text-muted-foreground">
                    正在加载上下文快照…
                  </div>
                )}
              </>
            )}
            {(span.type === 'retry' || span.type === 'compaction') && (
              <Section title="记录数据">
                {span.error && (
                  <div className="whitespace-pre-wrap text-[11px] text-red-600 dark:text-red-400">
                    {span.error.message}
                  </div>
                )}
                {span.output !== undefined && <JsonView value={span.output} maxHeight={240} />}
                <JsonView value={meta} maxHeight={240} />
              </Section>
            )}
            {span.type === 'agent' || span.type === 'turn' || span.type === 'subagent' || span.type === 'custom' ? (
              <>
                {span.error && (
                  <Section title="错误">
                    <div className="whitespace-pre-wrap text-[11px] text-red-600 dark:text-red-400">
                      {span.error.message}
                    </div>
                  </Section>
                )}
                {span.input !== undefined && (
                  <Section title="输入" defaultOpen={false}>
                    <JsonView value={span.input} maxHeight={220} />
                  </Section>
                )}
                {span.output !== undefined && (
                  <Section title="输出">
                    <JsonView value={span.output} maxHeight={220} />
                  </Section>
                )}
                <Section title="Metadata" defaultOpen={false}>
                  <JsonView value={meta} maxHeight={240} />
                </Section>
              </>
            ) : null}
            {span.type !== 'llm' && span.http && <HttpCaptureSection capture={span.http} span={span} />}
          </>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-1.5">
              <Field label="事件 ID（内部）">
                <ShortId value={event!.eventId} />
              </Field>
              <Field label="序号">#{event!.sequence}</Field>
              <Field label="类型">{event!.eventType}</Field>
              <Field label="时间">{fmtDateTime(event!.timestamp)}</Field>
              <Field label="来源">{event!.source}</Field>
              <Field label="关联 Span">
                {event!.spanId ? (
                  <button
                    type="button"
                    title="跳转到关联 Span"
                    className="font-mono text-[10px] text-primary hover:underline"
                    onClick={() => onSelectSpan?.(event!.spanId!)}
                  >
                    {event!.spanId.slice(0, 8)}
                  </button>
                ) : (
                  '—'
                )}
              </Field>
            </div>
            <Section title="Payload">
              <JsonView value={event!.payload} maxHeight={360} />
            </Section>
          </>
        )}
      </div>
    </div>
  );
}
