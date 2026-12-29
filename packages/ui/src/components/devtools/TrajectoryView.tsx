import { useEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';
import {
  Bot,
  Box,
  ChevronDown,
  ChevronRight,
  Cpu,
  MessageSquare,
  Minimize2,
  Pause,
  Play,
  RefreshCcw,
  RotateCcw,
  Search,
  SkipForward,
  Wrench,
  Workflow,
  Layers,
} from 'lucide-react';
import type {
  ObservabilityEvent,
  ObservabilitySpan,
  ObservabilityTrace,
  ObservabilityTraceDetail,
  SpanType,
} from '@pi/types';
import { cn } from '@/lib/utils';
import { SpanDetail, type DevtoolsSelection } from './SpanDetail';
import { TraceAssessment } from './TraceAssessment';
import {
  EVENT_LABEL,
  SPAN_BADGE,
  SPAN_BAR_COLOR,
  SPAN_COLOR,
  SPAN_TEXT_COLOR,
  SPAN_TYPE_LABEL,
  STATUS_CLASS,
  STATUS_LABEL,
  eventSummary,
  fmtCost,
  fmtMs,
  fmtNum,
  fmtOffset,
  fmtPct,
  spanSummary,
} from './format';

interface TrajectoryRow {
  key: string;
  parentKey?: string;
  depth: number;
  kind: 'span' | 'event' | 'trace';
  span?: ObservabilitySpan;
  event?: ObservabilityEvent;
  traceId?: string;
  type: SpanType | 'event' | 'trace';
  name: string;
  summary: string;
  startTime: number;
  duration?: number;
  status: string;
}

type RowTypeFilter = 'all' | SpanType | 'event' | 'trace';

const TYPE_OPTIONS: Array<{ value: RowTypeFilter; label: string }> = [
  { value: 'all', label: '全部类型' },
  { value: 'trace', label: '用户轮次' },
  { value: 'agent', label: 'Agent' },
  { value: 'turn', label: 'Turn' },
  { value: 'llm', label: 'LLM' },
  { value: 'tool', label: 'Tool' },
  { value: 'context', label: 'Context' },
  { value: 'compaction', label: 'Compaction' },
  { value: 'retry', label: 'Retry' },
  { value: 'event', label: '消息事件' },
];

function iconFor(type: SpanType | 'event' | 'trace') {
  switch (type) {
    case 'trace':
      return Layers;
    case 'agent':
      return Bot;
    case 'turn':
      return Workflow;
    case 'llm':
      return Cpu;
    case 'tool':
      return Wrench;
    case 'context':
      return Box;
    case 'compaction':
      return Minimize2;
    case 'retry':
      return RefreshCcw;
    case 'event':
      return MessageSquare;
    default:
      return Workflow;
  }
}

function buildSpanDepths(spans: ObservabilitySpan[]): Map<string, number> {
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const depths = new Map<string, number>();
  const resolve = (span: ObservabilitySpan, seen: Set<string>): number => {
    const cached = depths.get(span.spanId);
    if (cached !== undefined) return cached;
    if (!span.parentSpanId || seen.has(span.spanId)) {
      depths.set(span.spanId, 0);
      return 0;
    }
    const parent = byId.get(span.parentSpanId);
    if (!parent) {
      depths.set(span.spanId, 0);
      return 0;
    }
    seen.add(span.spanId);
    const depth = resolve(parent, seen) + 1;
    depths.set(span.spanId, depth);
    return depth;
  };
  for (const span of spans) resolve(span, new Set());
  return depths;
}

function buildRows(
  spans: ObservabilitySpan[],
  events: ObservabilityEvent[],
  sessionTraces?: readonly ObservabilityTrace[],
): TrajectoryRow[] {
  const depths = buildSpanDepths(spans);
  const spanIds = new Set(spans.map((span) => span.spanId));
  const withTraceHeaders = Boolean(sessionTraces && sessionTraces.length > 0);
  const rows: TrajectoryRow[] = [];
  const traceDepthOffset = withTraceHeaders ? 1 : 0;

  if (withTraceHeaders && sessionTraces) {
    const ordered = [...sessionTraces].sort((a, b) => a.startTime - b.startTime);
    ordered.forEach((trace, index) => {
      const duration =
        trace.duration ??
        (trace.endTime !== undefined ? Math.max(0, trace.endTime - trace.startTime) : undefined);
      const modelLabel = trace.model
        ? `${trace.provider ? `${trace.provider}/` : ''}${trace.model}`
        : '';
      const pieces = [
        STATUS_LABEL[trace.status as keyof typeof STATUS_LABEL] ?? trace.status,
        fmtMs(duration),
        modelLabel,
        trace.totalTokens ? `${fmtNum(trace.totalTokens)} tokens` : '',
        trace.totalCost !== undefined ? fmtCost(trace.totalCost) : '',
      ].filter(Boolean);
      rows.push({
        key: `trace:${trace.traceId}`,
        depth: 0,
        kind: 'trace',
        traceId: trace.traceId,
        type: 'trace',
        name: `轮次 #${index + 1} · ${trace.title || '（无标题）'}`,
        summary: pieces.join(' · '),
        startTime: trace.startTime,
        duration,
        status: trace.status,
      });
    });
  }

  for (const span of spans) {
    const hasKnownParent = Boolean(span.parentSpanId && spanIds.has(span.parentSpanId));
    const parentKey = hasKnownParent
      ? `span:${span.parentSpanId}`
      : withTraceHeaders
        ? `trace:${span.traceId}`
        : undefined;
    rows.push({
      key: `span:${span.spanId}`,
      parentKey,
      depth: (depths.get(span.spanId) ?? 0) + traceDepthOffset,
      kind: 'span',
      span,
      traceId: span.traceId,
      type: span.type,
      name: span.name,
      summary: spanSummary(span),
      startTime: span.startTime,
      duration: span.duration,
      status: span.status,
    });
  }
  for (const event of events) {
    const payload = event.payload && typeof event.payload === 'object'
      ? (event.payload as Record<string, unknown>)
      : undefined;
    if (event.eventType === 'context.changed') {
      const change = payload?.change;
      if (change !== 'user_message' && change !== 'input-queued' && change !== 'thinking_level') {
        continue;
      }
      const hasKnownParent = Boolean(event.parentSpanId && spanIds.has(event.parentSpanId));
      const parentDepth = event.parentSpanId ? (depths.get(event.parentSpanId) ?? 0) + 1 : 0;
      rows.push({
        key: `event:${event.eventId}`,
        parentKey: hasKnownParent
          ? `span:${event.parentSpanId}`
          : withTraceHeaders
            ? `trace:${event.traceId}`
            : undefined,
        depth: parentDepth + traceDepthOffset,
        kind: 'event',
        event,
        traceId: event.traceId,
        type: 'event',
        name:
          change === 'user_message'
            ? '用户消息'
            : change === 'input-queued'
              ? '排队输入'
              : '思考等级变化',
        summary: eventSummary(event),
        startTime: event.timestamp,
        status: 'completed',
      });
    }
  }
  rows.sort((a, b) => a.startTime - b.startTime || a.depth - b.depth || a.key.localeCompare(b.key));
  return rows;
}

interface DisplayTimeMap {
  min: number;
  max: number;
  range: number;
  compressed: boolean;
  project: (timestamp: number) => number;
}

function buildDisplayTimeMap(
  traces: readonly ObservabilityTrace[] | undefined,
  bounds: { min: number; max: number; range: number },
  mode: 'actual' | 'compressed',
  liveNow: number,
): DisplayTimeMap {
  const linear = (): DisplayTimeMap => ({
    min: bounds.min,
    max: bounds.max,
    range: bounds.range,
    compressed: false,
    project: (timestamp: number) =>
      Math.max(0, Math.min(bounds.max, Math.max(bounds.min, timestamp)) - bounds.min),
  });
  if (mode !== 'compressed' || !traces || traces.length <= 1) return linear();

  const intervals = traces
    .map((trace) => {
      const start = trace.startTime;
      const end = Math.max(
        start + 1,
        trace.endTime ??
          (trace.status === 'running' ? Math.max(liveNow, start + 1) : start + (trace.duration ?? 0)),
      );
      return { start, end };
    })
    .sort((a, b) => a.start - b.start);
  if (intervals.length <= 1) return linear();

  // Merge overlapping intervals into active blocks.
  const blocks: Array<{ start: number; end: number }> = [];
  for (const interval of intervals) {
    const last = blocks[blocks.length - 1];
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else blocks.push({ ...interval });
  }
  if (blocks.length <= 1) return linear();

  const activeTotal = blocks.reduce((sum, block) => sum + Math.max(1, block.end - block.start), 0);
  const gapCap = Math.max(250, activeTotal * 0.04);
  const pieces: Array<{ a0: number; a1: number; d0: number; d1: number }> = [];
  let cursor = 0;
  let previousEnd: number | undefined;
  let compressedAny = false;
  for (const block of blocks) {
    if (previousEnd !== undefined) {
      const gapActual = Math.max(0, block.start - previousEnd);
      const gapDisplay = Math.min(gapActual, gapCap);
      if (gapDisplay < gapActual - 0.5) compressedAny = true;
      if (gapDisplay > 0) {
        pieces.push({ a0: previousEnd, a1: block.start, d0: cursor, d1: cursor + gapDisplay });
        cursor += gapDisplay;
      }
    }
    const duration = Math.max(1, block.end - block.start);
    pieces.push({ a0: block.start, a1: block.end, d0: cursor, d1: cursor + duration });
    cursor += duration;
    previousEnd = block.end;
  }
  const range = Math.max(1, cursor);
  const min = blocks[0].start;
  const max = blocks[blocks.length - 1].end;
  const project = (timestamp: number): number => {
    if (timestamp <= min) return 0;
    if (timestamp >= max) return range;
    for (const piece of pieces) {
      if (timestamp >= piece.a0 && timestamp <= piece.a1) {
        const actualSpan = piece.a1 - piece.a0;
        const displaySpan = piece.d1 - piece.d0;
        return piece.d0 + (actualSpan > 0 ? ((timestamp - piece.a0) / actualSpan) * displaySpan : 0);
      }
      if (timestamp < piece.a0) return piece.d0;
    }
    return range;
  };
  return { min, max, range, compressed: compressedAny, project };
}

function Timeline({
  detail,
  liveNow,
  selectedSpanId,
  onSelect,
  replayCursor,
  traces,
}: {
  detail: ObservabilityTraceDetail;
  liveNow: number;
  selectedSpanId?: string;
  onSelect: (spanId: string) => void;
  replayCursor?: number;
  traces?: readonly ObservabilityTrace[];
}) {
  const [zoom, setZoom] = useState(1);
  const [timeMode, setTimeMode] = useState<'actual' | 'compressed'>(() =>
    traces && traces.length > 1 ? 'compressed' : 'actual',
  );
  const spans = detail.spans;
  const sessionFlag = Boolean(traces && traces.length > 0);
  const hasMultipleTraces = Boolean(traces && traces.length > 1);
  useEffect(() => {
    setTimeMode(hasMultipleTraces ? 'compressed' : 'actual');
    // Reset the projection choice when switching view/session, or when a
    // second run first enters the session view; adding later runs keeps the
    // user's explicit choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.trace.traceId, sessionFlag, hasMultipleTraces]);
  const bounds = useMemo(() => {
    let min = detail.trace.startTime;
    let max = Math.max(detail.trace.endTime ?? liveNow, min + 1);
    for (const span of spans) {
      if (span.startTime < min) min = span.startTime;
      const end = span.endTime ?? (span.status === 'running' ? liveNow : span.startTime);
      if (end > max) max = end;
    }
    return { min, max, range: Math.max(1, max - min) };
  }, [detail, spans, liveNow]);
  const timeMap = useMemo(
    () => buildDisplayTimeMap(traces, bounds, timeMode, liveNow),
    [traces, bounds, timeMode, liveNow],
  );

  const lanes = useMemo(() => {
    const sorted = [...spans].sort((a, b) => a.startTime - b.startTime || a.type.localeCompare(b.type));
    const laneEnd: number[] = [];
    const assignment = new Map<string, number>();
    const tolerance = Math.max(0.5, bounds.range * 0.0005);
    for (const span of sorted) {
      const end = span.endTime ?? (span.status === 'running' ? liveNow : span.startTime);
      let lane = laneEnd.findIndex((value) => value <= span.startTime + tolerance);
      if (lane === -1) {
        lane = laneEnd.length;
        laneEnd.push(end);
      } else {
        laneEnd[lane] = Math.max(laneEnd[lane], end);
      }
      assignment.set(span.spanId, lane);
    }
    return { assignment, count: Math.max(1, laneEnd.length) };
  }, [spans, bounds.range, liveNow]);

  const laneHeight = 15;
  const height = Math.max(22, lanes.count * laneHeight + 6);

  return (
    <div className="border-b border-border">
      <div className="flex items-center justify-between gap-2 px-2 py-1">
        <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
          <span className="font-medium text-foreground">执行时间轴</span>
          <span>
            {fmtMs(bounds.range)} · {spans.length} spans
          </span>
          <span className="text-[9px]">LLM 浅色段 = TTFT</span>
          {timeMap.compressed && (
            <span className="text-[9px] text-amber-600 dark:text-amber-400">轮次间空档已压缩</span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {traces && traces.length > 0 && (
            <div className="flex rounded border border-border p-0.5 text-[9px]">
              <button
                type="button"
                title="按真实时间排布：保留轮次之间的实际时间空档"
                className={cn(
                  'rounded px-1 py-0.5',
                  timeMode === 'actual' ? 'bg-accent font-medium' : 'text-muted-foreground',
                )}
                onClick={() => setTimeMode('actual')}
              >
                实际时间
              </button>
              <button
                type="button"
                title="压缩轮次之间的长空档，便于在同一屏查看整个会话"
                className={cn(
                  'rounded px-1 py-0.5',
                  timeMode === 'compressed' ? 'bg-accent font-medium' : 'text-muted-foreground',
                )}
                onClick={() => setTimeMode('compressed')}
              >
                压缩空档
              </button>
            </div>
          )}
          {(['llm', 'tool', 'context', 'compaction', 'retry'] as SpanType[]).map((type) => (
            <span key={type} className="inline-flex items-center gap-1 text-[9px] text-muted-foreground">
              <span
                className="inline-block h-2 w-2 rounded-sm"
                style={{ background: SPAN_BAR_COLOR[type] }}
              />
              {SPAN_TYPE_LABEL[type]}
            </span>
          ))}
          <button
            type="button"
            title="缩小时间轴"
            className="ml-1 rounded border border-border px-1.5 text-[10px] hover:bg-accent"
            onClick={() => setZoom((value) => Math.max(1, value - 1))}
            aria-label="缩小时间轴"
          >
            −
          </button>
          <span className="w-7 text-center text-[10px] text-muted-foreground">{zoom}×</span>
          <button
            type="button"
            title="放大时间轴"
            className="rounded border border-border px-1.5 text-[10px] hover:bg-accent"
            onClick={() => setZoom((value) => Math.min(12, value + 1))}
            aria-label="放大时间轴"
          >
            +
          </button>
        </div>
      </div>
      <div className="overflow-x-auto px-2 pb-1.5">
        <div
          className="relative rounded bg-muted/30"
          style={{ height, width: `${zoom * 100}%`, minWidth: '100%' }}
        >
          {spans.map((span) => {
            const end = Math.max(
              span.startTime,
              span.endTime ?? (span.status === 'running' ? liveNow : span.startTime),
            );
            const startProj = timeMap.project(span.startTime);
            const endProj = timeMap.project(end);
            const left = (startProj / timeMap.range) * 100;
            const width = Math.max(0.25, ((endProj - startProj) / timeMap.range) * 100);
            const lane = lanes.assignment.get(span.spanId) ?? 0;
            const selected = span.spanId === selectedSpanId;
            const meta = span.metadata ?? {};
            const ttftMs =
              span.type === 'llm' && typeof meta.ttftMs === 'number' ? meta.ttftMs : undefined;
            const totalMs = span.duration ?? (span.status === 'running' ? liveNow - span.startTime : undefined);
            const splitTtft =
              ttftMs !== undefined &&
              totalMs !== undefined &&
              totalMs > 0 &&
              ttftMs > 0 &&
              ttftMs < totalMs;
            const ttftPct = splitTtft ? (ttftMs! / totalMs!) * 100 : 0;
            const barColor = SPAN_BAR_COLOR[span.type];
            const tipParts = [
              `${SPAN_TYPE_LABEL[span.type]} · ${span.name}`,
              `${fmtMs(totalMs)} · ${STATUS_LABEL[span.status as keyof typeof STATUS_LABEL] ?? span.status}`,
            ];
            if (ttftMs !== undefined) {
              const decodeMs = totalMs !== undefined ? Math.max(0, totalMs - ttftMs) : undefined;
              tipParts.push(
                `TTFT ${fmtMs(ttftMs)}${decodeMs !== undefined ? ` · 解码 ${fmtMs(decodeMs)}` : ''}`,
              );
            }
            return (
              <button
                type="button"
                key={span.spanId}
                title={tipParts.join('\n')}
                onClick={() => onSelect(span.spanId)}
                className={cn(
                  'absolute overflow-hidden rounded-sm px-0.5 text-left text-[8px] leading-[11px] text-white transition-opacity hover:opacity-100',
                  selected ? 'z-10 opacity-100 ring-2 ring-primary ring-offset-1 ring-offset-background' : 'opacity-80',
                )}
                style={{
                  left: `${left}%`,
                  width: `${width}%`,
                  top: lane * laneHeight + 3,
                  height: 11,
                  background: splitTtft
                    ? `linear-gradient(to right, #c4b5fd 0%, #a78bfa ${ttftPct}%, ${barColor} ${ttftPct}%, ${barColor} 100%)`
                    : barColor,
                  minWidth: 2,
                }}
              >
                <span className="truncate">{width > 4 ? span.name : ''}</span>
              </button>
            );
          })}
          {replayCursor !== undefined && (
            <div
              className="pointer-events-none absolute bottom-0 top-0 z-20 w-px bg-primary"
              style={{
                left: `${(timeMap.project(replayCursor) / timeMap.range) * 100}%`,
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function GraphView({
  spans,
  liveNow,
  selectedSpanId,
  onSelect,
}: {
  spans: ObservabilitySpan[];
  liveNow: number;
  selectedSpanId?: string;
  onSelect: (spanId: string) => void;
}) {
  const layout = useMemo(() => {
    const byId = new Map(spans.map((span) => [span.spanId, span]));
    const children = new Map<string, ObservabilitySpan[]>();
    const roots: ObservabilitySpan[] = [];
    for (const span of spans) {
      if (span.parentSpanId && byId.has(span.parentSpanId)) {
        const list = children.get(span.parentSpanId) ?? [];
        list.push(span);
        children.set(span.parentSpanId, list);
      } else {
        roots.push(span);
      }
    }
    let leafRow = 0;
    const rowHeight = 46;
    const colWidth = 228;
    const positions = new Map<string, { x: number; y: number; depth: number }>();
    const onPath = new Set<string>();
    const place = (
      span: ObservabilitySpan,
      depth: number,
    ): { x: number; y: number } | null => {
      if (onPath.has(span.spanId)) return null; // corrupt cyclic parent link
      onPath.add(span.spanId);
      const kids = (children.get(span.spanId) ?? []).sort((a, b) => a.startTime - b.startTime);
      const childPositions = kids
        .map((kid) => place(kid, depth + 1))
        .filter((pos): pos is { x: number; y: number } => pos !== null);
      let y: number;
      if (childPositions.length === 0) {
        y = leafRow * rowHeight + 24;
        leafRow += 1;
      } else {
        y = childPositions.reduce((sum, pos) => sum + pos.y, 0) / childPositions.length;
      }
      onPath.delete(span.spanId);
      const pos = { x: depth * colWidth + 20, y, depth };
      positions.set(span.spanId, pos);
      return pos;
    };
    for (const root of roots.sort((a, b) => a.startTime - b.startTime)) place(root, 0);
    // Spans only reachable through a cyclic parent chain still render as roots
    // instead of disappearing from the graph.
    for (const span of spans) {
      if (!positions.has(span.spanId)) place(span, 0);
    }
    const maxDepth = Math.max(0, ...[...positions.values()].map((pos) => pos.depth));
    return {
      positions,
      children,
      width: (maxDepth + 1) * colWidth + 60,
      height: Math.max(120, leafRow * rowHeight + 30),
      nodeW: 188,
      nodeH: 30,
    };
  }, [spans]);

  if (spans.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-[11px] text-muted-foreground">
        没有可显示的 Span
      </div>
    );
  }

  const edges: Array<{ from: { x: number; y: number }; to: { x: number; y: number }; key: string }> = [];
  for (const [parentId, kids] of layout.children) {
    const from = layout.positions.get(parentId);
    if (!from) continue;
    for (const kid of kids) {
      const to = layout.positions.get(kid.spanId);
      if (to) edges.push({ from, to, key: `${parentId}-${kid.spanId}` });
    }
  }

  return (
    <div className="h-full overflow-auto bg-muted/10 p-2">
      <svg
        data-trajectory-graph=""
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block"
      >
        {edges.map((edge) => {
          const x1 = edge.from.x + layout.nodeW;
          const y1 = edge.from.y;
          const x2 = edge.to.x;
          const y2 = edge.to.y;
          const mid = (x1 + x2) / 2;
          return (
            <path
              key={edge.key}
              d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`}
              fill="none"
              stroke="currentColor"
              className="text-border"
              strokeWidth={1.2}
            />
          );
        })}
        {spans.map((span) => {
          const pos = layout.positions.get(span.spanId);
          if (!pos) return null;
          const color = SPAN_BAR_COLOR[span.type];
          const selected = span.spanId === selectedSpanId;
          const duration = span.duration ?? (span.status === 'running' ? liveNow - span.startTime : undefined);
          const label = span.name.length > 22 ? `${span.name.slice(0, 22)}…` : span.name;
          return (
            <g
              key={span.spanId}
              data-graph-node={span.spanId}
              transform={`translate(${pos.x}, ${pos.y - layout.nodeH / 2})`}
              onClick={() => onSelect(span.spanId)}
              className="cursor-pointer"
            >
              <title>{`${SPAN_TYPE_LABEL[span.type]} · ${span.name}\n${fmtMs(duration)} · ${STATUS_LABEL[span.status as keyof typeof STATUS_LABEL] ?? span.status}`}</title>
              <rect
                width={layout.nodeW}
                height={layout.nodeH}
                rx={6}
                fill={color}
                fillOpacity={selected ? 0.3 : 0.14}
                stroke={selected ? '#6366f1' : color}
                strokeWidth={selected ? 2 : 1}
              />
              <circle cx={10} cy={layout.nodeH / 2} r={3} fill={color} />
              {span.status === 'failed' && <circle cx={18} cy={layout.nodeH / 2} r={2.5} fill="#ef4444" />}
              <text
                x={span.status === 'failed' ? 26 : 20}
                y={layout.nodeH / 2 - 2}
                fontSize={10}
                className="fill-foreground"
              >
                {label}
              </text>
              <text
                x={span.status === 'failed' ? 26 : 20}
                y={layout.nodeH / 2 + 9}
                fontSize={8}
                className="fill-muted-foreground"
              >
                {SPAN_TYPE_LABEL[span.type]} · {fmtMs(duration)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

const DETAIL_PANEL_DEFAULT_WIDTH = 320;
const DETAIL_PANEL_MIN_WIDTH = 240;
/** Minimum width the left timeline/list keeps while widening the detail pane. */
const DETAIL_PANEL_LIST_MIN_WIDTH = 180;
const DETAIL_PANEL_WIDTH_KEY = 'pi.devtools.detailWidth';

function readStoredDetailWidth(): number {
  try {
    const raw = window.localStorage.getItem(DETAIL_PANEL_WIDTH_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed >= DETAIL_PANEL_MIN_WIDTH) {
      return Math.min(parsed, 2400);
    }
  } catch {
    /* localStorage may be unavailable; fall back to default */
  }
  return DETAIL_PANEL_DEFAULT_WIDTH;
}

export function TrajectoryView({
  detail,
  selection,
  onSelect,
  liveNow,
  sessionTraces,
  followOutput,
  onFollowChange,
}: {
  detail: ObservabilityTraceDetail;
  selection: DevtoolsSelection | null;
  onSelect: (selection: DevtoolsSelection | null) => void;
  liveNow: number;
  /** Present in session-wide mode: drives trace headers and timeline gap compression. */
  sessionTraces?: readonly ObservabilityTrace[];
  /** Keep the virtualized list pinned to the newest row while the session runs. */
  followOutput?: boolean;
  onFollowChange?: (following: boolean) => void;
}) {
  const [viewMode, setViewMode] = useState<'list' | 'graph'>('list');
  const [typeFilter, setTypeFilter] = useState<RowTypeFilter>('all');
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [detailClosed, setDetailClosed] = useState(false);
  const [detailWidth, setDetailWidth] = useState(readStoredDetailWidth);
  const [resizingDetail, setResizingDetail] = useState(false);
  const splitRef = useRef<HTMLDivElement | null>(null);
  const [replay, setReplay] = useState<{
    active: boolean;
    playing: boolean;
    cursor: number;
    speed: number;
  }>({ active: false, playing: false, cursor: detail.trace.startTime, speed: 1 });
  const listRef = useRef<VirtuosoHandle | null>(null);
  const pendingScrollRef = useRef<string | null>(null);
  const selectionRef = useRef<DevtoolsSelection | null>(selection);
  selectionRef.current = selection;
  const [followingTail, setFollowingTail] = useState(Boolean(followOutput));
  // Ignore transient atBottom=false events while a programmatic jump to the
  // bottom is still settling (initial mount, follow toggled on, new rows).
  const settlingBottomRef = useRef(Boolean(followOutput));

  useEffect(() => {
    setCollapsed(new Set());
    setDetailClosed(false);
    setReplay({ active: false, playing: false, cursor: detail.trace.startTime, speed: 1 });
    setSearch('');
    setTypeFilter('all');
  }, [detail.trace.traceId]);

  useEffect(() => {
    settlingBottomRef.current = Boolean(followOutput);
    setFollowingTail(Boolean(followOutput));
  }, [followOutput]);

  // Persist the dragged detail pane width across selections and restarts.
  useEffect(() => {
    try {
      window.localStorage.setItem(DETAIL_PANEL_WIDTH_KEY, String(Math.round(detailWidth)));
    } catch {
      /* ignore unavailable storage */
    }
  }, [detailWidth]);

  // While dragging keep the resize cursor and suppress text selection everywhere.
  useEffect(() => {
    if (!resizingDetail) return;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
    };
  }, [resizingDetail]);

  const clampDetailWidth = (width: number): number => {
    const containerWidth = splitRef.current?.clientWidth ?? 0;
    const maxWidth =
      containerWidth > 0
        ? Math.max(DETAIL_PANEL_MIN_WIDTH, containerWidth - DETAIL_PANEL_LIST_MIN_WIDTH)
        : 2400;
    return Math.min(maxWidth, Math.max(DETAIL_PANEL_MIN_WIDTH, width));
  };

  const startDetailResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = detailWidth;
    const handle = event.currentTarget;
    setResizingDetail(true);
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      /* pointer capture is best-effort */
    }
    const onMove = (moveEvent: PointerEvent) => {
      // Dragging the divider leftwards widens the detail pane.
      setDetailWidth(clampDetailWidth(startWidth + (startX - moveEvent.clientX)));
    };
    const onEnd = (endEvent: PointerEvent) => {
      try {
        handle.releasePointerCapture(endEvent.pointerId);
      } catch {
        /* ignore */
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      setResizingDetail(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };

  const selectedSpanId = selection?.kind === 'span' ? selection.spanId : undefined;

  const endTime = detail.trace.endTime ?? liveNow;
  const boundsStart = useMemo(() => {
    let min = detail.trace.startTime;
    for (const span of detail.spans) if (span.startTime < min) min = span.startTime;
    for (const event of detail.events) if (event.timestamp < min) min = event.timestamp;
    return min;
  }, [detail]);
  const boundsEnd = useMemo(() => {
    let max = Math.max(endTime, detail.trace.startTime);
    for (const span of detail.spans) {
      const end = span.endTime ?? liveNow;
      if (end > max) max = end;
    }
    return max;
  }, [detail, endTime, liveNow]);

  const replayCursor = replay.active ? replay.cursor : undefined;

  // Active time intervals of each run, used to skip long idle gaps while
  // replaying a multi-run session (otherwise a 1-hour pause would take an
  // hour of playback time).
  const replayIntervals = useMemo(() => {
    if (!sessionTraces || sessionTraces.length <= 1) return null;
    return [...sessionTraces]
      .map((trace) => ({
        start: trace.startTime,
        end: Math.max(
          trace.startTime + 1,
          trace.endTime ??
            (trace.status === 'running'
              ? Math.max(boundsEnd, trace.startTime + 1)
              : trace.startTime + (trace.duration ?? 0)),
        ),
      }))
      .sort((a, b) => a.start - b.start);
  }, [sessionTraces, boundsEnd]);

  useEffect(() => {
    if (!replay.active || !replay.playing) return;
    const advance = (from: number, delta: number): number => {
      let next = Math.min(boundsEnd, from + delta);
      if (!replayIntervals || replayIntervals.length === 0) return next;
      const containing = replayIntervals.find((iv) => from >= iv.start && from <= iv.end);
      if (!containing) {
        const upcoming = replayIntervals.find((iv) => iv.start > from);
        return upcoming ? Math.min(upcoming.start, boundsEnd) : next;
      }
      if (next <= containing.end) return next;
      const upcoming = replayIntervals.find((iv) => iv.start > containing.end);
      return upcoming ? Math.min(upcoming.start, boundsEnd) : next;
    };
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const delta = (now - last) * replay.speed;
      last = now;
      setReplay((prev) => {
        const next = advance(prev.cursor, delta);
        if (next >= boundsEnd) return { ...prev, cursor: boundsEnd, playing: false };
        return { ...prev, cursor: next };
      });
    }, 80);
    return () => clearInterval(timer);
  }, [replay.active, replay.playing, replay.speed, boundsEnd, replayIntervals]);

  // Chronological selectable records for replay stepping / selection (all
  // records, independent of the replay cursor; ignores non-row raw events).
  const replayRecords = useMemo(() => {
    const records: Array<{ time: number; selection: DevtoolsSelection }> = [];
    for (const span of detail.spans) {
      records.push({ time: span.startTime, selection: { kind: 'span', spanId: span.spanId } });
    }
    for (const event of detail.events) {
      if (event.eventType !== 'context.changed') continue;
      const payload =
        event.payload && typeof event.payload === 'object'
          ? (event.payload as Record<string, unknown>)
          : undefined;
      const change = payload?.change;
      if (change !== 'user_message' && change !== 'input-queued' && change !== 'thinking_level') {
        continue;
      }
      records.push({ time: event.timestamp, selection: { kind: 'event', eventId: event.eventId } });
    }
    records.sort((a, b) => a.time - b.time);
    return records;
  }, [detail.spans, detail.events]);

  // During replay keep the detail panel on the latest started record, without
  // re-selecting the same record on every 80ms cursor tick.
  useEffect(() => {
    if (!replay.active) return;
    let latest: { time: number; selection: DevtoolsSelection } | null = null;
    for (const record of replayRecords) {
      if (record.time <= replay.cursor + 0.01) latest = record;
      else break;
    }
    if (!latest) return;
    const current = selectionRef.current;
    const same =
      current?.kind === latest.selection.kind &&
      (current?.kind === 'span' && latest.selection.kind === 'span'
        ? current.spanId === latest.selection.spanId
        : current?.kind === 'event' && latest.selection.kind === 'event'
          ? current.eventId === latest.selection.eventId
          : false);
    if (!same) onSelect(latest.selection);
  }, [replay.active, replay.cursor, replayRecords, onSelect]);

  const visibleSpans = useMemo(
    () =>
      replay.active
        ? detail.spans.filter((span) => span.startTime <= replay.cursor)
        : detail.spans,
    [detail.spans, replay.active, replay.cursor],
  );
  const visibleEvents = useMemo(
    () =>
      replay.active
        ? detail.events.filter((event) => event.timestamp <= replay.cursor)
        : detail.events,
    [detail.events, replay.active, replay.cursor],
  );

  const replayStepTimes = useMemo(() => {
    const unique: number[] = [];
    for (const record of replayRecords) {
      if (unique.length === 0 || record.time - unique[unique.length - 1] > 0.5) {
        unique.push(record.time);
      }
    }
    return unique;
  }, [replayRecords]);

  const rows = useMemo(
    () => buildRows(visibleSpans, visibleEvents, sessionTraces),
    [visibleSpans, visibleEvents, sessionTraces],
  );
  const childrenByParent = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const row of rows) {
      if (!row.parentKey) continue;
      const list = map.get(row.parentKey) ?? [];
      list.push(row.key);
      map.set(row.parentKey, list);
    }
    return map;
  }, [rows]);

  const filteredRows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const byKey = new Map(rows.map((row) => [row.key, row]));
    const haystackOf = (row: TrajectoryRow): string => {
      const typeLabel =
        row.type === 'trace'
          ? '用户轮次'
          : SPAN_TYPE_LABEL[row.type as SpanType] ?? row.type;
      return `${row.name} ${typeLabel} ${row.summary}`.toLowerCase();
    };
    const matchesType = (row: TrajectoryRow): boolean =>
      typeFilter === 'all' || row.type === typeFilter;
    const matches = (row: TrajectoryRow): boolean =>
      matchesType(row) && (!needle || haystackOf(row).includes(needle));
    // Keep ancestors of matched rows so hierarchy stays legible, and hide
    // descendants of collapsed rows.
    const keep = new Set<string>();
    const childrenByKey = new Map<string, string[]>();
    for (const row of rows) {
      if (!row.parentKey) continue;
      const list = childrenByKey.get(row.parentKey) ?? [];
      list.push(row.key);
      childrenByKey.set(row.parentKey, list);
    }
    const keepDescendants = (key: string) => {
      const stack = [key];
      let guard = 0;
      while (stack.length && guard++ < 10_000) {
        const current = stack.pop()!;
        keep.add(current);
        for (const child of childrenByKey.get(current) ?? []) stack.push(child);
      }
    };
    for (const row of rows) {
      if (!matches(row)) continue;
      if (row.kind === 'trace' && needle && typeFilter === 'all') {
        // Searching a run title keeps the whole run visible instead of only
        // the header row. A pure type filter (用户轮次) shows headers only.
        keepDescendants(row.key);
        continue;
      }
      let current: TrajectoryRow | undefined = row;
      let guard = 0;
      while (current && guard++ < 64) {
        keep.add(current.key);
        current = current.parentKey ? byKey.get(current.parentKey) : undefined;
      }
    }
    const hidden = new Set<string>();
    const out: TrajectoryRow[] = [];
    for (const row of rows) {
      if (row.parentKey && (hidden.has(row.parentKey) || collapsed.has(row.parentKey))) {
        hidden.add(row.key);
        continue;
      }
      if (!keep.has(row.key)) continue;
      out.push(row);
    }
    return out;
  }, [rows, typeFilter, search, collapsed]);

  const rowCount = filteredRows.length;
  useEffect(() => {
    if (!followingTail || viewMode !== 'list') return;
    if (rowCount <= 0) return;
    settlingBottomRef.current = true;
    listRef.current?.scrollToIndex({ index: rowCount - 1, align: 'end', behavior: 'auto' });
    const timer = setTimeout(() => {
      settlingBottomRef.current = false;
    }, 250);
    return () => clearTimeout(timer);
  }, [rowCount, followingTail, viewMode]);

  const pauseReplayForInspection = () => {
    setReplay((prev) => (prev.active && prev.playing ? { ...prev, playing: false } : prev));
  };

  const selectAndReveal = (spanId: string) => {
    pendingScrollRef.current = spanId;
    setDetailClosed(false);
    pauseReplayForInspection();
    onSelect({ kind: 'span', spanId });
  };

  useEffect(() => {
    const pending = pendingScrollRef.current;
    if (!pending || pending !== selectedSpanId || viewMode !== 'list') return;
    const index = filteredRows.findIndex(
      (row) => row.kind === 'span' && row.span?.spanId === pending,
    );
    if (index >= 0) {
      listRef.current?.scrollToIndex({ index, align: 'center', behavior: 'smooth' });
    }
    pendingScrollRef.current = null;
  }, [selectedSpanId, filteredRows, viewMode]);

  const toggleCollapse = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const atReplayEnd = replay.active && replay.cursor >= boundsEnd - 0.5;

  const stepForward = () => {
    const next = replayStepTimes.find((time) => time > replay.cursor + 0.5) ?? boundsEnd;
    setReplay((prev) => ({ ...prev, active: true, cursor: next, playing: false }));
  };

  const toggleReplayPlayback = () => {
    setReplay((prev) => {
      if (prev.playing) return { ...prev, playing: false };
      // Playing at the end restarts from the beginning instead of being a no-op.
      if (prev.cursor >= boundsEnd - 0.5) {
        return { ...prev, playing: true, cursor: boundsStart };
      }
      return { ...prev, playing: true };
    });
  };

  const latestContext = useMemo(() => {
    for (let i = detail.contextSnapshots.length - 1; i >= 0; i -= 1) {
      const snapshot = detail.contextSnapshots[i];
      const usage = snapshot.metadata?.contextUsage as
        | { tokens?: number; contextWindow?: number; percent?: number }
        | undefined;
      if (usage?.contextWindow) return { snapshot, usage };
    }
    return undefined;
  }, [detail.contextSnapshots]);

  const trace = detail.trace;
  const sessionMode = Boolean(sessionTraces && sessionTraces.length > 0);
  const latestTraceId = sessionMode
    ? [...sessionTraces!].sort((a, b) => b.startTime - a.startTime)[0]?.traceId
    : undefined;
  const currentTurn = replay.active
    ? detail.spans.filter(
        (span) =>
          span.type === 'turn' &&
          span.startTime <= replay.cursor &&
          (!latestTraceId || span.traceId === latestTraceId),
      ).length
    : detail.spans.filter(
        (span) => span.type === 'turn' && (!latestTraceId || span.traceId === latestTraceId),
      ).length;
  const promptTokens = trace.totalInputTokens + trace.totalCacheReadTokens + trace.totalCacheWriteTokens;
  const cacheHit = promptTokens > 0 ? trace.totalCacheReadTokens / promptTokens : undefined;
  const contextPercent = (() => {
    if (!latestContext) return undefined;
    // pi's ContextUsage.percent is on a 0–100 scale; fmtPct expects a 0–1
    // ratio, so normalize it here.
    if (typeof latestContext.usage.percent === 'number') return latestContext.usage.percent / 100;
    if (
      typeof latestContext.snapshot.actualTokenCount === 'number' &&
      typeof latestContext.usage.contextWindow === 'number' &&
      latestContext.usage.contextWindow > 0
    ) {
      return latestContext.snapshot.actualTokenCount / latestContext.usage.contextWindow;
    }
    return undefined;
  })();

  const totalDuration = sessionMode
    ? sessionTraces!.reduce(
        (sum, item) =>
          sum +
          (item.duration ??
            (item.status === 'running' ? Math.max(0, liveNow - item.startTime) : 0)),
        0,
      )
    : trace.duration ?? (trace.status === 'running' ? Math.max(0, liveNow - trace.startTime) : undefined);

  const statusBadge = (
    <span
      title={sessionMode ? '会话整体状态（任一次运行中则为运行中）' : '本次运行状态'}
      className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium', STATUS_CLASS[trace.status])}
    >
      {STATUS_LABEL[trace.status as keyof typeof STATUS_LABEL] ?? trace.status}
    </span>
  );
  const costTitle = (() => {
    const source = trace.costSource ?? 'unavailable';
    if (source === 'provider-reported') return 'Provider 上报的实际计费金额';
    if (source === 'mixed') return '部分调用使用 Provider 实际计费，部分使用模型目录价格估算';
    if (source === 'catalog-estimate') {
      return (trace.totalCost ?? 0) === 0
        ? 'Provider 未上报实际收费；模型目录中没有该模型的价格，估算为 0'
        : 'Provider 未上报实际收费；金额来自模型目录价格估算';
    }
    return '没有可用的计费数据';
  })();
  const contextTitle = latestContext
    ? `最新一次请求前的上下文估算：${latestContext.usage.tokens ?? latestContext.snapshot.estimatedTokenCount ?? '?'} / ${latestContext.usage.contextWindow ?? '?'} tokens；按最新快照统计`
    : '没有可用的上下文快照';
  const inputTitle = `未缓存输入 tokens：${trace.totalInputTokens.toLocaleString()}（不含缓存读取/写入）\n总输入（含缓存）：${promptTokens.toLocaleString()}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TraceAssessment detail={detail} sessionMode={Boolean(sessionTraces && sessionTraces.length > 0)} />
      <Timeline
        detail={detail}
        liveNow={liveNow}
        selectedSpanId={selectedSpanId}
        onSelect={selectAndReveal}
        replayCursor={replayCursor}
        traces={sessionTraces}
      />

      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-2 py-1">
        <div className="flex rounded border border-border p-0.5 text-[10px]">
          <button
            type="button"
            title="列表视图：按层级展示每条执行记录"
            className={cn('rounded px-1.5 py-0.5', viewMode === 'list' ? 'bg-accent font-medium' : 'text-muted-foreground')}
            onClick={() => setViewMode('list')}
          >
            列表
          </button>
          <button
            type="button"
            title="图谱视图：以层级图展示 Span 父子关系"
            className={cn('rounded px-1.5 py-0.5', viewMode === 'graph' ? 'bg-accent font-medium' : 'text-muted-foreground')}
            onClick={() => setViewMode('graph')}
          >
            图谱
          </button>
        </div>
        <select
          value={typeFilter}
          title="按记录类型筛选"
          onChange={(event) => setTypeFilter(event.target.value as typeof typeFilter)}
          className="h-6 rounded border border-border bg-background px-1 text-[10px] outline-none"
        >
          {TYPE_OPTIONS.filter(
            (option) => option.value !== 'trace' || Boolean(sessionTraces && sessionTraces.length > 0),
          ).map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <div className="relative">
          <Search className="pointer-events-none absolute left-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜索事件…"
            className="h-6 w-32 rounded border border-border bg-background pl-6 pr-1.5 text-[10px] outline-none focus:border-primary"
          />
        </div>

        <div className="ml-auto flex items-center gap-1 text-[10px]">
          {!replay.active ? (
            <button
              type="button"
              title="开始历史回放（仅回放已记录事件，不会重新执行 Agent）"
              className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 hover:bg-accent"
              onClick={() =>
                setReplay({ active: true, playing: true, cursor: boundsStart, speed: 1 })
              }
            >
              <Play className="h-3 w-3" /> 回放
            </button>
          ) : (
            <>
              <button
                type="button"
                title={
                  replay.playing
                    ? '暂停回放'
                    : atReplayEnd
                      ? '从头重新播放'
                      : '继续播放回放'
                }
                className="rounded border border-border p-1 hover:bg-accent"
                onClick={toggleReplayPlayback}
                aria-label={replay.playing ? '暂停' : '播放'}
              >
                {replay.playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
              </button>
              <button
                type="button"
                disabled={atReplayEnd}
                title={
                  atReplayEnd
                    ? '已到回放末尾；点击播放可从开头重新开始'
                    : '单步前进到下一个轨迹记录'
                }
                className="rounded border border-border p-1 hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
                onClick={stepForward}
                aria-label="单步前进"
              >
                <SkipForward className="h-3 w-3" />
              </button>
              <button
                type="button"
                title="退出回放模式"
                className="rounded border border-border p-1 hover:bg-accent"
                onClick={() =>
                  setReplay({ active: false, playing: false, cursor: boundsStart, speed: 1 })
                }
                aria-label="退出回放"
              >
                <RotateCcw className="h-3 w-3" />
              </button>
              <select
                value={replay.speed}
                title="回放倍速"
                onChange={(event) =>
                  setReplay((prev) => ({ ...prev, speed: Number(event.target.value) }))
                }
                className="h-5 rounded border border-border bg-background px-0.5 text-[10px]"
              >
                {[0.5, 1, 2, 4].map((speed) => (
                  <option key={speed} value={speed}>
                    {speed}×
                  </option>
                ))}
              </select>
              <span
                data-replay-clock=""
                className="w-16 text-right font-mono text-muted-foreground"
              >
                {fmtOffset(replay.cursor, boundsStart)}
              </span>
            </>
          )}
        </div>
      </div>

      <div ref={splitRef} className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {viewMode === 'list' ? (
            <div className="min-h-0 flex-1">
              {filteredRows.length === 0 ? (
                <div className="flex h-full items-center justify-center p-4 text-center text-[11px] text-muted-foreground">
                  {rows.length === 0 ? '这次运行还没有记录事件' : '没有匹配当前筛选的记录'}
                </div>
              ) : (
                <Virtuoso
                  ref={listRef}
                  style={{ height: '100%' }}
                  data={filteredRows}
                  initialTopMostItemIndex={
                    Boolean(followOutput) ? Math.max(0, filteredRows.length - 1) : 0
                  }
                  atBottomStateChange={(atBottom) => {
                    if (atBottom) {
                      settlingBottomRef.current = false;
                      return;
                    }
                    if (settlingBottomRef.current) return;
                    if (followingTail) {
                      setFollowingTail(false);
                      onFollowChange?.(false);
                    }
                  }}
                  itemContent={(_index, row) => {
                    const Icon = iconFor(row.type);
                    const hasChildren = (childrenByParent.get(row.key)?.length ?? 0) > 0;
                    const isCollapsed = collapsed.has(row.key);
                    const selected =
                      row.kind === 'span'
                        ? row.span?.spanId === selectedSpanId
                        : row.kind === 'event'
                          ? selection?.kind === 'event' && selection.eventId === row.event?.eventId
                          : false;
                    const activateRow = () => {
                      if (row.kind === 'trace') {
                        toggleCollapse(row.key);
                      } else if (row.kind === 'span' && row.span) {
                        setDetailClosed(false);
                        pauseReplayForInspection();
                        onSelect({ kind: 'span', spanId: row.span.spanId });
                      } else if (row.event) {
                        setDetailClosed(false);
                        pauseReplayForInspection();
                        onSelect({ kind: 'event', eventId: row.event.eventId });
                      }
                    };
                    return (
                      <div
                        data-trajectory-row=""
                        data-span-id={row.span?.spanId}
                        data-event-id={row.event?.eventId}
                        data-trace-id={row.kind === 'trace' ? row.traceId : undefined}
                        data-row-kind={row.kind}
                        role="button"
                        tabIndex={0}
                        title={`${row.name}${row.summary ? ` — ${row.summary}` : ''}`}
                        className={cn(
                          'flex items-center gap-1.5 border-b border-border/50 px-2 py-1 text-[11px] hover:bg-accent/50 focus:bg-accent/50 focus:outline-none',
                          selected && 'bg-accent',
                          row.kind === 'trace' && 'bg-muted/40 font-medium',
                        )}
                        style={{ paddingLeft: 8 + row.depth * 12 }}
                        onClick={activateRow}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter' && event.key !== ' ') return;
                          event.preventDefault();
                          activateRow();
                        }}
                      >
                        <button
                          type="button"
                          className={cn(
                            'flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-accent',
                            !hasChildren && 'invisible',
                          )}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggleCollapse(row.key);
                          }}
                          title={isCollapsed ? '展开子项' : '折叠子项'}
                          aria-label={isCollapsed ? '展开' : '折叠'}
                        >
                          {isCollapsed ? (
                            <ChevronRight className="h-3 w-3" />
                          ) : (
                            <ChevronDown className="h-3 w-3" />
                          )}
                        </button>
                        <Icon
                          className={cn(
                            'h-3.5 w-3.5 shrink-0',
                            SPAN_TEXT_COLOR[row.type as SpanType] ?? 'text-muted-foreground',
                          )}
                        />
                        <span
                          className={cn(
                            'shrink-0 rounded px-1 py-0.5 text-[9px]',
                            SPAN_BADGE[row.type as SpanType] ?? 'bg-muted text-muted-foreground',
                          )}
                        >
                          {row.type === 'event'
                            ? '事件'
                            : row.type === 'trace'
                              ? '轮次'
                              : SPAN_TYPE_LABEL[row.type as SpanType]}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium">{row.name}</span>
                            {row.summary && (
                              <span className="truncate text-[10px] text-muted-foreground">
                                {row.summary}
                              </span>
                            )}
                          </div>
                        </div>
                        <span className="shrink-0 font-mono text-[9px] text-muted-foreground">
                          {fmtOffset(row.startTime, boundsStart)}
                        </span>
                        <span className="w-12 shrink-0 text-right font-mono text-[9px] text-muted-foreground">
                          {row.duration !== undefined ? fmtMs(row.duration) : '—'}
                        </span>
                        <span
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            row.status === 'failed'
                              ? 'bg-red-500'
                              : row.status === 'cancelled'
                                ? 'bg-zinc-400'
                                : row.status === 'running'
                                  ? 'animate-pulse bg-blue-500'
                                  : 'bg-emerald-500/70',
                          )}
                          title={STATUS_LABEL[row.status as keyof typeof STATUS_LABEL] ?? row.status}
                        />
                      </div>
                    );
                  }}
                />
              )}
            </div>
          ) : (
            <div className="min-h-0 flex-1">
              <GraphView
                spans={visibleSpans.filter((span) => {
                  if (typeFilter !== 'all' && typeFilter !== 'event' && span.type !== typeFilter) {
                    return false;
                  }
                  if (!search.trim()) return true;
                  const needle = search.trim().toLowerCase();
                  return `${span.name} ${spanSummary(span)}`.toLowerCase().includes(needle);
                })}
                liveNow={liveNow}
                selectedSpanId={selectedSpanId}
                onSelect={selectAndReveal}
              />
            </div>
          )}
        </div>
        {selection && !detailClosed && (
          <>
            <div
              role="separator"
              tabIndex={0}
              aria-label="拖动调整详情面板宽度"
              aria-orientation="vertical"
              aria-valuenow={Math.round(detailWidth)}
              aria-valuemin={DETAIL_PANEL_MIN_WIDTH}
              title="拖动调整详情面板宽度（双击恢复默认宽度）"
              data-detail-resize=""
              className="group relative w-1 shrink-0 cursor-col-resize select-none"
              onPointerDown={startDetailResize}
              onDoubleClick={() => setDetailWidth(DETAIL_PANEL_DEFAULT_WIDTH)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowLeft') {
                  event.preventDefault();
                  setDetailWidth((width) => clampDetailWidth(width + 20));
                } else if (event.key === 'ArrowRight') {
                  event.preventDefault();
                  setDetailWidth((width) => clampDetailWidth(width - 20));
                }
              }}
            >
              <div className="absolute inset-y-0 -left-1.5 -right-1.5 z-10" />
              <div
                className={cn(
                  'h-full w-px transition-colors',
                  resizingDetail
                    ? 'bg-primary'
                    : 'bg-border group-hover:bg-muted-foreground/60 group-active:bg-primary/70',
                )}
              />
            </div>
            <div
              data-detail-panel=""
              className="min-h-0 shrink-0 bg-background"
              style={{
                width: detailWidth,
                minWidth: DETAIL_PANEL_MIN_WIDTH,
                maxWidth: `calc(100% - ${DETAIL_PANEL_LIST_MIN_WIDTH}px)`,
              }}
            >
              <SpanDetail
                detail={detail}
                selection={selection}
                onClose={() => setDetailClosed(true)}
                onSelectSpan={(spanId) => {
                  setDetailClosed(false);
                  onSelect({ kind: 'span', spanId });
                }}
              />
            </div>
          </>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-border bg-muted/30 px-2 py-1 text-[10px]">
        <span className="flex items-center gap-1">
          {statusBadge}
          <span
            className="text-muted-foreground"
            title={
              sessionMode
                ? '最新一次运行中的 Turn 数（一次运行可包含多次模型请求/工具循环）'
                : '本次运行中的 Turn 数'
            }
          >
            当前 Turn {currentTurn || '—'}
          </span>
        </span>
        {sessionMode && (
          <span title="当前会话中的 Trace 数量（每次用户提交一次运行为一条 Trace）">
            运行 <b className="font-mono">{sessionTraces!.length}</b> 次
          </span>
        )}
        <span title={sessionMode ? '各次运行耗时之和，不含两次运行之间的空闲时间' : '本次运行耗时'}>
          时长 <b className="font-mono">{fmtMs(totalDuration)}</b>
        </span>
        <span title="模型请求次数（一轮工具循环内可能有多次 LLM 请求）">
          LLM <b className="font-mono">{trace.llmCalls}</b>
        </span>
        <span title="工具执行次数（含并行/嵌套调用）">
          工具 <b className="font-mono">{trace.toolCalls}</b>
        </span>
        <span title={inputTitle}>
          输入 <b className="font-mono">{fmtNum(trace.totalInputTokens)}</b>
        </span>
        <span title="模型输出 tokens（含推理输出）">
          输出 <b className="font-mono">{fmtNum(trace.totalOutputTokens)}</b>
        </span>
        {trace.toolOutputTokensEst !== undefined && (
          <span title="工具返回内容进入上下文的估算 token（按字符启发式估算，非模型报告值）">
            工具输出估算 <b className="font-mono">~{fmtNum(trace.toolOutputTokensEst)}</b>
          </span>
        )}
        <span title={`缓存读取 ${trace.totalCacheReadTokens.toLocaleString()} ÷ 总输入 ${promptTokens.toLocaleString()}（未缓存输入 + 缓存读取 + 缓存写入）`}>
          缓存命中 <b className="font-mono">{fmtPct(cacheHit)}</b>
        </span>
        <span title={contextTitle}>
          上下文 <b className="font-mono">{fmtPct(contextPercent)}</b>
        </span>
        <span title={costTitle}>
          成本 <b className="font-mono">{fmtCost(trace.totalCost)}</b>
          {trace.costSource && trace.costSource !== 'unavailable' && (
            <span className="ml-1 text-muted-foreground">
              ({trace.costSource === 'catalog-estimate' && (trace.totalCost ?? 0) === 0
                ? '目录无定价'
                : trace.costSource})
            </span>
          )}
        </span>
      </div>
    </div>
  );
}
