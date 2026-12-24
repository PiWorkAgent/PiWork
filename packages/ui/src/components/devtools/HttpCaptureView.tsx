import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type {
  ObservabilityHttpCapture,
  ObservabilityHttpRequest,
  ObservabilitySpan,
} from '@pi/types';
import { cn } from '@/lib/utils';
import { CopyButton, JsonView } from './JsonView';
import { mergeSseResponse } from './sse-response';
import { fmtMs, fmtNum, STATUS_CLASS, STATUS_LABEL } from './format';

/**
 * Postman-style view of the raw HTTP exchange captured for one model request.
 *
 * Layout per attempt:
 *   request bar (method / URL / copy-as-cURL)
 *   ├─ 请求头  (collapsed by default, key/value table)
 *   ├─ 请求体  (collapsed by default, Pretty / Raw code viewer)
 *   response bar (status / duration / size)
 *   ├─ 响应头  (collapsed by default, key/value table)
 *   └─ 响应体  (collapsed by default, Pretty / Raw code viewer, SSE-aware)
 */

const METHOD_CLASS: Record<string, string> = {
  GET: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  POST: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  PUT: 'bg-sky-500/15 text-sky-600 dark:text-sky-400',
  PATCH: 'bg-violet-500/15 text-violet-600 dark:text-violet-400',
  DELETE: 'bg-red-500/15 text-red-600 dark:text-red-400',
};

function methodClass(method: string): string {
  return METHOD_CLASS[method.toUpperCase()] ?? 'bg-muted text-muted-foreground';
}

function statusClass(status: number | undefined): string {
  if (status === undefined) return 'bg-muted text-muted-foreground';
  if (status >= 200 && status < 300) return 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400';
  if (status >= 400) return 'bg-red-500/15 text-red-600 dark:text-red-400';
  return 'bg-amber-500/15 text-amber-700 dark:text-amber-400';
}

function formatBytes(bytes: number | undefined): string | undefined {
  if (bytes === undefined) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Build a cURL command from the captured (already redacted) request. */
function toCurl(request: ObservabilityHttpRequest): string {
  const lines = [`curl -X ${request.method} ${shellQuote(request.url)}`];
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    lines.push(`  -H ${shellQuote(`${key}: ${value}`)}`);
  }
  if (request.body) {
    lines.push(`  --data-raw ${shellQuote(request.body)}`);
  }
  return lines.join(' \\\n');
}

function headerEntries(headers: Record<string, string> | undefined): Array<[string, string]> {
  return Object.entries(headers ?? {});
}

function joinedHeaders(headers: Record<string, string> | undefined): string {
  return headerEntries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
}

/** Pretty-print JSON payloads inside an SSE stream, keeping event/id lines. */
function formatSse(body: string): string | null {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  let parsedCount = 0;
  for (const line of lines) {
    const match = /^(\s*data:\s*)(.*)$/.exec(line);
    if (!match) {
      out.push(line);
      continue;
    }
    const payload = match[2];
    if (!payload || payload === '[DONE]') {
      out.push(line);
      continue;
    }
    try {
      const pretty = JSON.stringify(JSON.parse(payload), null, 2);
      const prettyLines = pretty.split('\n');
      out.push(`${match[1]}${prettyLines[0]}`);
      const indent = ' '.repeat(match[1].length);
      for (let index = 1; index < prettyLines.length; index += 1) {
        out.push(`${indent}${prettyLines[index]}`);
      }
      parsedCount += 1;
    } catch {
      out.push(line);
    }
  }
  return parsedCount > 0 ? out.join('\n') : null;
}

type BodyKind = 'json' | 'sse' | 'text';

function detectBodyKind(body: string, contentType?: string): BodyKind {
  const ct = (contentType ?? '').toLowerCase();
  const trimmed = body.trim();
  if (ct.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      /* fall through */
    }
  }
  if (ct.includes('event-stream') || /(^|\n)\s*data:/.test(body)) {
    if (formatSse(body)) return 'sse';
  }
  return 'text';
}

const JSON_TOKEN_RE =
  /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** Lightweight JSON syntax highlighter (keys / strings / numbers / literals). */
function highlightLine(line: string): ReactNode {
  if (!line) return '\u00a0';
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  JSON_TOKEN_RE.lastIndex = 0;
  while ((match = JSON_TOKEN_RE.exec(line)) !== null) {
    if (match.index > cursor) nodes.push(line.slice(cursor, match.index));
    const token = match[0];
    if (match[1] !== undefined) {
      if (match[2] !== undefined) {
        nodes.push(
          <span key={match.index} className="text-sky-700 dark:text-sky-300">
            {match[1]}
          </span>,
        );
        nodes.push(match[2]); // colon
      } else {
        nodes.push(
          <span key={match.index} className="text-emerald-700 dark:text-emerald-300">
            {token}
          </span>,
        );
      }
    } else if (match[3] !== undefined) {
      nodes.push(
        <span key={match.index} className="text-fuchsia-700 dark:text-fuchsia-300">
          {token}
        </span>,
      );
    } else {
      nodes.push(
        <span key={match.index} className="text-amber-700 dark:text-amber-300">
          {token}
        </span>,
      );
    }
    cursor = match.index + token.length;
  }
  if (cursor < line.length) nodes.push(line.slice(cursor));
  return nodes;
}

const HIGHLIGHT_MAX_CHARS = 2_000_000;
/** Lines rendered up front; more load as the viewer is scrolled. */
const CODE_LINE_BATCH = 400;

function CodeView({ text, highlight, wrap }: { text: string; highlight: boolean; wrap: boolean }) {
  const lines = useMemo(() => text.split('\n'), [text]);
  const [renderedCount, setRenderedCount] = useState(() => Math.min(lines.length, CODE_LINE_BATCH));
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setRenderedCount(Math.min(lines.length, CODE_LINE_BATCH));
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
  }, [lines]);

  if (text.length > HIGHLIGHT_MAX_CHARS) {
    return (
      <div className="space-y-1 p-2">
        <div className="text-[9px] text-muted-foreground">
          内容较大（{text.length.toLocaleString()} 字符），使用纯文本显示（关闭行号与高亮）
        </div>
        <pre className="max-h-[420px] overflow-auto whitespace-pre font-mono text-[11px] leading-relaxed">
          {text}
        </pre>
      </div>
    );
  }

  const remaining = lines.length - renderedCount;
  const loadMore = () =>
    setRenderedCount((count) => Math.min(lines.length, count + CODE_LINE_BATCH));
  const loadAll = () => setRenderedCount(lines.length);

  return (
    <div
      ref={scrollerRef}
      data-http-code=""
      onScroll={(event) => {
        if (remaining <= 0) return;
        const el = event.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 600) loadMore();
      }}
      className="max-h-[420px] overflow-auto bg-background font-mono text-[11px]"
    >
      <div className={wrap ? 'w-full py-1' : 'min-w-max py-1'}>
        {lines.slice(0, renderedCount).map((line, index) => (
          <div key={index} className="flex hover:bg-accent/25">
            <span className="sticky left-0 w-9 shrink-0 select-none border-r border-border/60 bg-muted/40 px-1.5 text-right text-[9px] leading-[17px] text-muted-foreground/70">
              {index + 1}
            </span>
            <span
              className={cn(
                'min-w-0 px-2 leading-[17px] text-foreground/90',
                wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre',
              )}
            >
              {highlight ? highlightLine(line) : line || '\u00a0'}
            </span>
          </div>
        ))}
        {remaining > 0 && (
          <div className="sticky left-0 flex w-full items-center gap-2 border-t border-border/60 bg-muted/20 px-2 py-1.5 font-sans text-[10px] text-muted-foreground">
            <span>
              已显示 {renderedCount.toLocaleString()} / {lines.length.toLocaleString()} 行
            </span>
            <button
              type="button"
              className="rounded border border-border bg-background px-1.5 py-0.5 hover:bg-accent"
              onClick={loadMore}
            >
              加载更多
            </button>
            <button
              type="button"
              className="rounded border border-border bg-background px-1.5 py-0.5 hover:bg-accent"
              onClick={loadAll}
            >
              全部显示
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Collapsible block inside an attempt card (collapsed by default). */
function HttpSection({
  title,
  testId,
  badge,
  copyValue,
  copyLabel,
  defaultOpen = false,
  children,
}: {
  title: string;
  testId: string;
  badge?: ReactNode;
  copyValue?: string;
  copyLabel?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-md border border-border bg-background" data-http-section={testId}>
      <div className="flex items-center gap-1 pr-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1 text-left hover:bg-accent/40"
        >
          {open ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
          )}
          <span className="text-[10px] font-semibold tracking-wide">{title}</span>
          {badge}
        </button>
        {copyValue !== undefined && <CopyButton value={copyValue} label={copyLabel ?? '复制'} compact={false} />}
      </div>
      {open && <div className="border-t border-border p-1.5">{children}</div>}
    </div>
  );
}

function HeadersTable({ headers }: { headers: Record<string, string> | undefined }) {
  const entries = headerEntries(headers);
  if (entries.length === 0) {
    return <div className="text-[10px] text-muted-foreground">（无 Header）</div>;
  }
  return (
    <div className="overflow-hidden rounded border border-border">
      <table className="w-full table-fixed border-collapse font-mono text-[10px]">
        <thead>
          <tr className="bg-muted/50 text-left text-[9px] uppercase tracking-wide text-muted-foreground">
            <th className="w-[42%] px-2 py-1 font-medium">Key</th>
            <th className="px-2 py-1 font-medium">Value</th>
          </tr>
        </thead>
        <tbody>
          {entries.map(([key, value], index) => (
            <tr
              key={`${key}-${index}`}
              className={cn('border-t border-border/60 align-top', index % 2 === 1 && 'bg-muted/10')}
            >
              <td className="break-all px-2 py-1 font-medium text-sky-700 dark:text-sky-300">{key}</td>
              <td className="break-all px-2 py-1 text-foreground/90">{String(value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BodyStatusBar({
  bytes,
  lines,
  contentType,
  truncated,
  omitted,
}: {
  bytes?: number;
  lines?: number;
  contentType?: string;
  truncated?: boolean;
  omitted?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[9px] text-muted-foreground">
      {contentType && (
        <span className="rounded bg-muted px-1 py-0.5 font-mono text-[9px]">{contentType}</span>
      )}
      {bytes !== undefined && <span className="font-mono">{formatBytes(bytes)}</span>}
      {lines !== undefined && <span className="font-mono">{lines.toLocaleString()} 行</span>}
      {omitted && <span className="text-muted-foreground">未保存</span>}
      {truncated && <span className="text-amber-600 dark:text-amber-400">内容过长，已截断</span>}
    </div>
  );
}

function HttpBodyViewer({
  body,
  omitted,
  truncated,
  bytes,
  contentType,
  label,
  testPrefix,
}: {
  body?: string | null;
  omitted?: boolean;
  truncated?: boolean;
  bytes?: number;
  contentType?: string;
  label: string;
  testPrefix: string;
}) {
  if (omitted) {
    return (
      <div
        data-http-body={label}
        className="rounded border border-dashed border-border p-2 text-[10px] text-muted-foreground"
      >
        {label}未保存（设置里关闭了「保存 Prompt / Message 载荷」）
      </div>
    );
  }
  if (body === undefined || body === null) {
    return (
      <div
        data-http-body={label}
        className="rounded border border-dashed border-border p-2 text-[10px] text-muted-foreground"
      >
        未捕获到{label}
      </div>
    );
  }
  return (
    <HttpBodyContent
      key={`${testPrefix}-${body.length}`}
      body={body}
      truncated={truncated}
      bytes={bytes}
      contentType={contentType}
      label={label}
    />
  );
}

function HttpBodyContent({
  body,
  truncated,
  bytes,
  contentType,
  label,
}: {
  body: string;
  truncated?: boolean;
  bytes?: number;
  contentType?: string;
  label: string;
}) {
  const kind = useMemo(() => detectBodyKind(body, contentType), [body, contentType]);
  const formatted = useMemo(() => {
    if (kind === 'json') {
      try {
        return JSON.stringify(JSON.parse(body), null, 2);
      } catch {
        return null;
      }
    }
    if (kind === 'sse') return formatSse(body);
    return null;
  }, [body, kind]);
  const merged = useMemo(() => (kind === 'sse' ? mergeSseResponse(body) : null), [body, kind]);
  const mergedText = useMemo(
    () => (merged?.ok ? JSON.stringify(merged.data, null, 2) : null),
    [merged],
  );
  const canMerge = merged?.ok === true && mergedText !== null;
  const [mode, setMode] = useState<'merged' | 'pretty' | 'raw'>(() =>
    canMerge ? 'merged' : formatted !== null ? 'pretty' : 'raw',
  );
  // Whenever the captured body itself changes, go back to the default view:
  // merged complete response for SSE, pretty JSON otherwise.
  useEffect(() => {
    setMode(canMerge ? 'merged' : formatted !== null ? 'pretty' : 'raw');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [body, contentType]);
  const [wrap, setWrap] = useState(true);
  const activeMode: 'merged' | 'pretty' | 'raw' =
    (mode === 'merged' && canMerge) || (mode === 'pretty' && formatted !== null) || mode === 'raw'
      ? mode
      : canMerge
        ? 'merged'
        : formatted !== null
          ? 'pretty'
          : 'raw';
  const text =
    activeMode === 'merged' && mergedText !== null
      ? mergedText
      : activeMode === 'pretty' && formatted !== null
        ? formatted
        : body;
  const highlight =
    activeMode === 'merged' ? true : activeMode === 'pretty' ? kind !== 'text' : kind === 'json';
  const lineCount = useMemo(() => text.split('\n').length, [text]);
  const kindLabel = kind === 'json' ? 'JSON' : kind === 'sse' ? 'SSE' : 'TEXT';
  const viewButton = (value: 'merged' | 'pretty' | 'raw', text: string, title: string) => (
    <button
      type="button"
      title={title}
      aria-pressed={activeMode === value}
      className={cn(
        'rounded px-1.5 py-0.5',
        activeMode === value ? 'bg-accent font-medium' : 'text-muted-foreground',
      )}
      onClick={() => setMode(value)}
    >
      {text}
    </button>
  );
  return (
    <div data-http-body={label}>
      <div className="overflow-hidden rounded-md border border-border bg-background">
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/30 px-2 py-1">
          <span className="rounded bg-background px-1.5 py-0.5 font-mono text-[9px] font-medium ring-1 ring-border">
            {kindLabel}
          </span>
          {canMerge ? (
            <div className="flex rounded-md border border-border bg-background p-0.5 text-[9px]" role="group" aria-label="响应体视图">
              {viewButton('merged', '完整响应', '把 SSE 分片合并成一次完整的（非流式）响应 JSON，方便分析')}
              {viewButton('pretty', 'SSE', '按 SSE 事件展开原始流（每个 data: JSON 片段缩进格式化）')}
              {viewButton('raw', 'Raw', '显示捕获到的原始 SSE 文本')}
            </div>
          ) : formatted !== null ? (
            <div className="flex rounded-md border border-border bg-background p-0.5 text-[9px]" role="group" aria-label="响应体视图">
              {viewButton('pretty', 'Pretty', '格式化为缩进、带语法高亮的可读内容（仅展示用，原文不变）')}
              {viewButton('raw', 'Raw', '显示捕获到的原始文本')}
            </div>
          ) : null}
          <button
            type="button"
            title={wrap ? '关闭自动换行（长行横向滚动）' : '开启自动换行'}
            aria-pressed={wrap}
            className={cn(
              'rounded-md border border-border px-1.5 py-0.5 text-[9px]',
              wrap ? 'bg-accent font-medium' : 'bg-background text-muted-foreground',
            )}
            onClick={() => setWrap((value) => !value)}
          >
            换行
          </button>
          <BodyStatusBar
            bytes={bytes}
            lines={lineCount}
            contentType={contentType}
            truncated={truncated}
          />
        </div>
        {activeMode === 'merged' && canMerge && merged && (
          <div
            data-http-merged-hint=""
            className="border-b border-border/60 bg-emerald-500/5 px-2 py-1 text-[9px] text-muted-foreground"
          >
            已把 {merged.chunkCount.toLocaleString()} 个 SSE 分片合并为完整响应（{merged.formatLabel}）
            {truncated && (
              <span className="ml-1 text-amber-600 dark:text-amber-400">
                · 原始响应体被截断，合并结果可能不完整
              </span>
            )}
          </div>
        )}
        {activeMode === 'pretty' && kind === 'sse' && (
          <div className="border-b border-border/60 bg-sky-500/5 px-2 py-1 text-[9px] text-muted-foreground">
            SSE 流已按事件展开：每个 <span className="font-mono">data:</span> JSON 片段缩进格式化。
            {merged && !merged.ok && merged.error && (
              <span className="ml-1" title={merged.error}>
                · 无法自动合并为完整响应（{merged.error}）
              </span>
            )}
          </div>
        )}
        <CodeView text={text} highlight={highlight} wrap={wrap} />
      </div>
    </div>
  );
}

function bodySectionBadge(
  body: string | null | undefined,
  contentType: string | undefined,
  bytes: number | undefined,
  omitted?: boolean,
  truncated?: boolean,
): ReactNode {
  if (omitted) return <span className="text-[9px] text-muted-foreground">未保存</span>;
  if (body === undefined || body === null) return <span className="text-[9px] text-muted-foreground">未捕获</span>;
  const kind = detectBodyKind(body, contentType);
  const kindLabel = kind === 'json' ? 'JSON' : kind === 'sse' ? 'SSE' : 'TEXT';
  return (
    <span className="flex items-center gap-1 text-[9px] font-normal text-muted-foreground">
      <span className="rounded bg-muted px-1 py-0.5 font-mono">{kindLabel}</span>
      {bytes !== undefined && <span className="font-mono">{formatBytes(bytes)}</span>}
      {truncated && <span className="text-amber-600 dark:text-amber-400">已截断</span>}
      {!truncated && body.length > HIGHLIGHT_MAX_CHARS && (
        <span className="text-amber-600 dark:text-amber-400">较大</span>
      )}
    </span>
  );
}

function AttemptView({
  attempt,
  index,
  total,
}: {
  attempt: ObservabilityHttpCapture['attempts'][number];
  index: number;
  total: number;
}) {
  const request = attempt.request;
  const response = attempt.response;
  const statusValue = response?.status;
  const requestHeaderCount = headerEntries(request.headers).length;
  const responseHeaderCount = headerEntries(response?.headers).length;
  return (
    <div
      data-http-attempt={index + 1}
      className="space-y-2 rounded-md border border-border bg-card/60 p-2"
    >
      {total > 1 && (
        <div className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground">
          HTTP 尝试 #{index + 1} / {total}
        </div>
      )}

      {/* Request bar */}
      <div className="space-y-1">
        <div className="flex items-center gap-1.5">
          <span className={cn('shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold', methodClass(request.method))}>
            {request.method}
          </span>
          <span
            className="min-w-0 flex-1 truncate rounded border border-border bg-muted/30 px-1.5 py-0.5 font-mono text-[10px]"
            title={request.url}
            data-http-url=""
          >
            {request.url}
          </span>
          <span className="shrink-0" title="复制 URL">
            <CopyButton value={request.url} label="URL" compact />
          </span>
          <span className="shrink-0" title="复制为 cURL（使用已捕获的脱敏报文）">
            <CopyButton value={toCurl(request)} label="cURL" compact title="复制为 cURL（使用已捕获的脱敏报文）" />
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[9px] text-muted-foreground">
          <span className="font-medium uppercase tracking-wide">Request</span>
          {request.contentType && (
            <span className="rounded bg-muted px-1 py-0.5 font-mono">{request.contentType}</span>
          )}
          {request.bodyBytes !== undefined && (
            <span className="font-mono">{formatBytes(request.bodyBytes)}</span>
          )}
          {request.bodyTruncated && <span className="text-amber-600 dark:text-amber-400">请求体已截断</span>}
        </div>
      </div>

      <HttpSection
        title="请求头"
        testId="request-headers"
        badge={<span className="text-[9px] font-normal text-muted-foreground">（{requestHeaderCount}）</span>}
        copyValue={joinedHeaders(request.headers)}
        copyLabel="复制请求头"
      >
        <HeadersTable headers={request.headers} />
      </HttpSection>

      <HttpSection
        title="请求体"
        testId="request-body"
        badge={bodySectionBadge(
          request.body,
          request.contentType,
          request.bodyBytes,
          request.bodyOmitted,
          request.bodyTruncated,
        )}
        copyValue={request.body ?? undefined}
        copyLabel="复制请求体"
      >
        <HttpBodyViewer
          body={request.body}
          omitted={request.bodyOmitted}
          truncated={request.bodyTruncated}
          bytes={request.bodyBytes}
          contentType={request.contentType}
          label="请求体"
          testPrefix="req"
        />
      </HttpSection>

      {/* Response bar */}
      <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2 text-[9px]">
        <span className="font-medium uppercase tracking-wide text-muted-foreground">Response</span>
        {statusValue !== undefined && (
          <span className={cn('rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold', statusClass(statusValue))}>
            {statusValue} {response?.statusText ?? ''}
          </span>
        )}
        {response?.durationMs !== undefined && (
          <span className="font-mono text-muted-foreground">{fmtMs(response.durationMs)}</span>
        )}
        {response?.bodyBytes !== undefined && (
          <span className="font-mono text-muted-foreground">{formatBytes(response.bodyBytes)}</span>
        )}
        {response?.contentType && (
          <span className="rounded bg-muted px-1 py-0.5 font-mono text-muted-foreground">
            {response.contentType}
          </span>
        )}
      </div>

      {response?.error && (
        <div className="rounded border border-red-500/30 bg-red-500/5 p-1.5 text-[10px] text-red-600 dark:text-red-400">
          {response.error}
        </div>
      )}

      {response ? (
        <>
          <HttpSection
            title="响应头"
            testId="response-headers"
            badge={<span className="text-[9px] font-normal text-muted-foreground">（{responseHeaderCount}）</span>}
            copyValue={joinedHeaders(response.headers)}
            copyLabel="复制响应头"
          >
            <HeadersTable headers={response.headers} />
          </HttpSection>

          <HttpSection
            title="响应体"
            testId="response-body"
            badge={
              response.body === undefined && response.completedAt === undefined && !response.error
                ? <span className="text-[9px] font-normal text-muted-foreground">接收中…</span>
                : bodySectionBadge(
                    response.body,
                    response.contentType,
                    response.bodyBytes,
                    response.bodyOmitted,
                    response.bodyTruncated,
                  )
            }
            copyValue={response.body ?? undefined}
            copyLabel="复制响应体"
          >
            {response.body === undefined && response.completedAt === undefined && !response.error ? (
              <div className="rounded border border-dashed border-border p-2 text-[10px] text-muted-foreground">
                响应体仍在接收中…
              </div>
            ) : (
              <HttpBodyViewer
                body={response.body}
                omitted={response.bodyOmitted}
                truncated={response.bodyTruncated}
                bytes={response.bodyBytes}
                contentType={response.contentType}
                label="响应体"
                testPrefix="res"
              />
            )}
          </HttpSection>
        </>
      ) : (
        <div className="rounded border border-dashed border-border p-2 text-[10px] text-muted-foreground">
          尚未收到响应
        </div>
      )}
    </div>
  );
}

function InfoCell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 rounded border border-border bg-muted/20 px-2 py-1">
      <div className="text-[9px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="break-words text-[11px]">{children}</div>
    </div>
  );
}

/**
 * Basic call metadata kept alongside the raw HTTP exchange so the viewer is
 * self-contained (status, model, duration, response id, stop reason, ...).
 */
function BasicInfoGrid({
  span,
  capture,
}: {
  span?: ObservabilitySpan;
  capture: ObservabilityHttpCapture;
}) {
  const meta = span?.metadata ?? {};
  const str = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value : undefined;
  const num = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const isLlm = span?.type === 'llm' || meta.model !== undefined || meta.responseId !== undefined;

  const provider = str(meta.provider) ?? capture.provider;
  const model = str(meta.model) ?? capture.model;
  const api = str(meta.api) ?? capture.api;
  const status = span?.status;
  const attempts = capture.attempts ?? [];
  const last = attempts[attempts.length - 1];
  const httpStatus = last?.response?.status ?? capture.response?.status;
  const httpDuration = last?.response?.durationMs;
  const durationMs =
    span?.duration ??
    (capture.finishedAt && capture.startedAt ? capture.finishedAt - capture.startedAt : undefined);
  const responseId = str(meta.responseId);
  const stopReason = str(meta.stopReason);
  const rawStopReason = str(meta.rawStopReason);
  const ttftMs = num(meta.ttftMs);
  const decodeMs = num(meta.decodeMs);
  const usage = meta.usage as Record<string, unknown> | undefined;
  const totalTokens = num(usage?.totalTokens);
  const inputTokens = num(usage?.inputTokens);
  const outputTokens = num(usage?.outputTokens);
  const modelLabel = [provider, model].filter((part) => Boolean(part)).join('/') || '—';
  const stopLabel = stopReason ?? rawStopReason;

  return (
    <div className="grid grid-cols-2 gap-1.5" data-http-basic-info="">
      <InfoCell label="状态">
        {status ? (
          <span
            className={cn(
              'inline-flex rounded px-1.5 py-0.5 text-[10px] font-medium',
              STATUS_CLASS[status] ?? 'bg-muted text-muted-foreground',
            )}
          >
            {STATUS_LABEL[status] ?? status}
          </span>
        ) : (
          '—'
        )}
        {httpStatus !== undefined && (
          <span className="ml-1 font-mono text-[10px] text-muted-foreground">HTTP {httpStatus}</span>
        )}
      </InfoCell>
      <InfoCell label="耗时">
        {durationMs !== undefined ? (
          <span className="font-mono text-[10px]">{fmtMs(durationMs)}</span>
        ) : (
          '—'
        )}
        {httpDuration !== undefined && (
          <span className="ml-1 font-mono text-[9px] text-muted-foreground">
            HTTP {fmtMs(httpDuration)}
          </span>
        )}
      </InfoCell>
      <InfoCell label="模型">
        <span className="break-all font-mono text-[10px]" title={modelLabel}>
          {modelLabel}
        </span>
      </InfoCell>
      <InfoCell label="响应 ID">
        {responseId ? (
          <span className="break-all font-mono text-[10px]" title={responseId}>
            {responseId}
          </span>
        ) : (
          '—'
        )}
      </InfoCell>
      <InfoCell label="结束原因">
        {stopLabel ? (
          <>
            <span className="font-mono text-[10px]">{stopLabel}</span>
            {stopReason && rawStopReason && rawStopReason !== stopReason && (
              <span className="ml-1 font-mono text-[9px] text-muted-foreground">
                原始：{rawStopReason}
              </span>
            )}
          </>
        ) : (
          '—'
        )}
      </InfoCell>
      <InfoCell label="API / 捕获">
        <div className="break-all font-mono text-[10px]">{api ?? '—'}</div>
        <div className="font-mono text-[9px] text-muted-foreground">
          {capture.capturedVia} · {attempts.length} 次尝试
        </div>
      </InfoCell>
      {isLlm && (
        <>
          <InfoCell label="TTFT / 解码">
            <span className="font-mono text-[10px]">{ttftMs !== undefined ? fmtMs(ttftMs) : '—'}</span>
            <span className="mx-1 text-muted-foreground">/</span>
            <span className="font-mono text-[10px]">{decodeMs !== undefined ? fmtMs(decodeMs) : '—'}</span>
          </InfoCell>
          <InfoCell label="Token 用量">
            {totalTokens !== undefined ? (
              <>
                <span className="font-mono text-[10px]">{fmtNum(totalTokens)}</span>
                <span className="ml-1 font-mono text-[9px] text-muted-foreground">
                  入 {fmtNum(inputTokens ?? 0)} / 出 {fmtNum(outputTokens ?? 0)}
                </span>
              </>
            ) : (
              '—'
            )}
          </InfoCell>
        </>
      )}
    </div>
  );
}

export function HttpCaptureSection({
  capture,
  span,
}: {
  capture: ObservabilityHttpCapture;
  span?: ObservabilitySpan;
}) {
  const attempts = capture.attempts ?? [];
  const last = attempts[attempts.length - 1];
  const first = attempts[0];
  const status = last?.response?.status ?? capture.response?.status;
  const statusText = last?.response?.statusText;
  const duration = last?.response?.durationMs;
  const meta = span?.metadata ?? {};
  const modelLabel =
    [meta.provider ?? capture.provider, meta.model ?? capture.model]
      .filter((part) => typeof part === 'string' && part)
      .join('/') || undefined;
  const summary = attempts.length
    ? `${first?.request.url ?? ''}${attempts.length > 1 ? ` · ${attempts.length} 次 HTTP 尝试` : ''}`
    : capture.capturedVia === 'payload'
      ? '仅 Provider payload / 状态头（无 fetch 原始体）'
      : '未捕获到 HTTP 原始数据';

  return (
    <details data-http-capture="" className="rounded border border-border bg-card">
      <summary className="cursor-pointer px-2 py-1 text-[11px] font-medium">
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <span>原始 HTTP 请求 / 响应</span>
          {attempts.length > 0 && (
            <>
              <span className={cn('rounded px-1 py-0.5 font-mono text-[9px]', methodClass(first?.request.method ?? ''))}>
                {first?.request.method}
              </span>
              {status !== undefined && (
                <span className={cn('rounded px-1 py-0.5 font-mono text-[9px]', statusClass(status))}>
                  {status} {statusText ?? ''}
                </span>
              )}
              {duration !== undefined && (
                <span className="font-mono text-[9px] font-normal text-muted-foreground">
                  {fmtMs(duration)}
                </span>
              )}
              {modelLabel && (
                <span className="rounded bg-muted px-1 py-0.5 font-mono text-[9px] font-normal text-muted-foreground">
                  {modelLabel}
                </span>
              )}
            </>
          )}
          <span className="max-w-full truncate font-mono text-[9px] font-normal text-muted-foreground">
            {summary}
          </span>
        </span>
      </summary>
      <div className="space-y-2 border-t border-border p-2">
        <BasicInfoGrid span={span} capture={capture} />
        <div className="text-[10px] text-muted-foreground">
          Provider HTTP 层的原始交换数据；认证类 header / URL query 已脱敏，正文按隐私设置保存与脱敏。
          各区块默认折叠，点击展开查看。
        </div>
        {capture.error && (
          <div className="rounded border border-red-500/30 bg-red-500/5 p-1.5 text-[10px] text-red-600 dark:text-red-400">
            捕获/请求错误：{capture.error}
          </div>
        )}
        {attempts.length === 0 && capture.capturedVia !== 'fetch' && (
          <div className="rounded border border-amber-500/30 bg-amber-500/5 p-1.5 text-[10px] text-amber-700 dark:text-amber-400">
            该 Provider 这次请求没有经过可拦截的 fetch（可能使用 WebSocket 或未暴露自定义 fetch），
            下面只记录到 Provider payload / 状态头，没有原始 HTTP 响应体。
          </div>
        )}
        {attempts.length === 0 && capture.capturedVia === 'payload' && (
          <div className="space-y-2">
            <HttpSection
              title="请求体（Provider payload）"
              testId="request-body"
              badge={bodySectionBadge(
                capture.requestPayload,
                'application/json',
                undefined,
                capture.requestPayloadOmitted,
              )}
              copyValue={capture.requestPayload ?? undefined}
              copyLabel="复制请求 payload"
            >
              {capture.requestPayloadOmitted ? (
                <div className="rounded border border-dashed border-border p-2 text-[10px] text-muted-foreground">
                  Request payload 未保存（设置里关闭了「保存 Prompt / Message 载荷」）
                </div>
              ) : (
                <HttpBodyViewer
                  body={capture.requestPayload}
                  label="请求 payload"
                  contentType="application/json"
                  testPrefix="payload"
                />
              )}
            </HttpSection>
            {capture.response && (
              <HttpSection
                title="响应头"
                testId="response-headers"
                badge={
                  <span className="text-[9px] font-normal text-muted-foreground">
                    （{headerEntries(capture.response.headers).length}）
                  </span>
                }
                copyValue={joinedHeaders(capture.response.headers)}
                copyLabel="复制响应头"
              >
                <div className="space-y-1.5">
                  <div className="text-[10px]">
                    HTTP 状态：
                    <span className="ml-1 font-mono font-medium">{capture.response.status ?? '—'}</span>
                  </div>
                  <HeadersTable headers={capture.response.headers} />
                </div>
              </HttpSection>
            )}
          </div>
        )}
        {attempts.map((attempt, index) => (
          <AttemptView key={index} attempt={attempt} index={index} total={attempts.length} />
        ))}
        <JsonView value={capture} collapsible summary="HTTP 捕获原始 JSON" maxHeight={320} />
      </div>
    </details>
  );
}
