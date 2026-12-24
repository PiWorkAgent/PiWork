import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import type {
  ContextSnapshot,
  ObservabilityContextDiff,
  ObservabilityUsage,
} from '@pi/types';
import { cn } from '@/lib/utils';
import { fmtMs, fmtNum } from './format';
import { JsonView } from './JsonView';

const ROLE_STYLE: Record<string, string> = {
  system: 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-300',
  user: 'bg-blue-500/15 text-blue-600 dark:text-blue-400',
  assistant: 'bg-violet-500/15 text-violet-600 dark:text-violet-400',
  toolResult: 'bg-orange-500/15 text-orange-600 dark:text-orange-400',
  tool: 'bg-orange-500/15 text-orange-600 dark:text-orange-400',
  custom: 'bg-pink-500/15 text-pink-600 dark:text-pink-400',
};

function roleOf(message: unknown): string {
  if (message && typeof message === 'object') {
    const role = (message as Record<string, unknown>).role;
    if (typeof role === 'string') return role;
  }
  return 'unknown';
}

function contentOf(message: unknown): unknown {
  if (message && typeof message === 'object') return (message as Record<string, unknown>).content;
  return message;
}

function LongText({ text, limit = 1200 }: { text: string; limit?: number }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > limit;
  const shown = long && !expanded ? `${text.slice(0, limit)}…` : text;
  return (
    <div>
      <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground/90">
        {shown}
      </pre>
      {long && (
        <button
          type="button"
          title={expanded ? '收起这段长文本' : '展开完整长文本'}
          className="mt-1 text-[10px] text-primary hover:underline"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起' : `展开（共 ${text.length} 字符）`}
        </button>
      )}
    </div>
  );
}

function ContentBlock({ block }: { block: unknown }) {
  if (typeof block === 'string') return <LongText text={block} />;
  if (!block || typeof block !== 'object') return <span className="text-[11px]">{String(block)}</span>;
  const b = block as Record<string, unknown>;
  const type = String(b.type ?? '');
  if (type === 'text' && typeof b.text === 'string') return <LongText text={b.text} />;
  if (type === 'thinking' && typeof b.thinking === 'string') {
    return (
      <details className="rounded border border-dashed border-border bg-muted/30 px-2 py-1">
        <summary className="cursor-pointer text-[10px] text-muted-foreground">
          思考内容 · {b.thinking.length} 字符
        </summary>
        <div className="mt-1">
          <LongText text={b.thinking} limit={2000} />
        </div>
      </details>
    );
  }
  if (type === 'toolCall' || type === 'tool_call') {
    const name = String(b.name ?? b.toolName ?? 'tool');
    const args = b.arguments ?? b.input ?? b.args ?? {};
    return (
      <div className="rounded border border-orange-500/30 bg-orange-500/5 px-2 py-1">
        <div className="mb-1 flex items-center gap-1.5 text-[11px]">
          <span className="rounded bg-orange-500/15 px-1.5 py-0.5 font-medium text-orange-700 dark:text-orange-300">
            tool_call
          </span>
          <span className="font-mono font-medium">{name}</span>
          {typeof b.id === 'string' && (
            <span className="font-mono text-[10px] text-muted-foreground">{b.id}</span>
          )}
        </div>
        <JsonView value={args} maxHeight={180} collapsible summary="参数" />
      </div>
    );
  }
  if (type === 'image') {
    return (
      <div className="rounded border border-border bg-muted/30 px-2 py-1 text-[10px] text-muted-foreground">
        图片 {typeof b.mimeType === 'string' ? b.mimeType : ''}
        {typeof b.width === 'number' && typeof b.height === 'number'
          ? ` · ${b.width}×${b.height}`
          : ''}
        {typeof b.data === 'string' ? ` · ${b.data}` : ''}
      </div>
    );
  }
  if (type === 'toolResult') {
    const content = b.content;
    return (
      <div className="rounded border border-border bg-muted/20 px-2 py-1">
        <div className="mb-1 text-[10px] text-muted-foreground">
          toolResult {typeof b.toolName === 'string' ? b.toolName : ''}
        </div>
        <BlockList content={content} />
      </div>
    );
  }
  return <JsonView value={block} maxHeight={160} collapsible summary={type || 'block'} />;
}

function BlockList({ content }: { content: unknown }) {
  if (typeof content === 'string') return <LongText text={content} />;
  if (!Array.isArray(content)) return <JsonView value={content} maxHeight={180} />;
  if (content.length === 0) return <span className="text-[11px] text-muted-foreground">（空）</span>;
  return (
    <div className="space-y-1">
      {content.map((block, index) => (
        <ContentBlock key={index} block={block} />
      ))}
    </div>
  );
}

export function ContentBlocks({ content }: { content: unknown }) {
  return <BlockList content={content} />;
}

function MessageCard({ message, index, changed }: { message: unknown; index: number; changed?: boolean }) {
  const role = roleOf(message);
  const content = contentOf(message);
  const obj = message && typeof message === 'object' ? (message as Record<string, unknown>) : {};
  const toolName = typeof obj.toolName === 'string' ? obj.toolName : undefined;
  const modelName = typeof obj.model === 'string' ? obj.model : undefined;
  const hasSystemSections =
    role === 'system' && obj.sections !== null && typeof obj.sections === 'object';
  return (
    <div
      className={cn(
        'rounded-md border px-2 py-1.5',
        changed ? 'border-amber-500/50 bg-amber-500/5' : 'border-border bg-card',
      )}
      data-message-index={index}
    >
      <div className="mb-1 flex items-center gap-1.5 text-[10px]">
        <span className="font-mono text-muted-foreground">#{index}</span>
        <span
          className={cn(
            'rounded px-1.5 py-0.5 font-medium',
            ROLE_STYLE[role] ?? 'bg-muted text-muted-foreground',
          )}
        >
          {role}
        </span>
        {toolName && <span className="font-mono text-orange-600 dark:text-orange-400">{toolName}</span>}
        {modelName && (
          <span className="font-mono text-muted-foreground">{modelName}</span>
        )}
        {hasSystemSections && <span className="text-muted-foreground">system sections</span>}
      </div>
      {hasSystemSections ? (
        <div className="space-y-1">
          {Object.entries(obj.sections as Record<string, unknown>).map(([name, value]) => (
            <details key={name} className="rounded border border-border bg-muted/20 px-2 py-1">
              <summary className="cursor-pointer text-[10px] text-muted-foreground">{name}</summary>
              <div className="mt-1">
                {typeof value === 'string' ? <LongText text={value} /> : <JsonView value={value} maxHeight={180} />}
              </div>
            </details>
          ))}
        </div>
      ) : (
        <BlockList content={content} />
      )}
    </div>
  );
}

export function ContextViewer({
  snapshot,
  diff,
}: {
  snapshot: ContextSnapshot;
  diff?: ObservabilityContextDiff | null;
}) {
  const [search, setSearch] = useState('');
  const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
  const tools = Array.isArray(snapshot.tools) ? snapshot.tools : [];
  const usage = snapshot.tokenUsage as ObservabilityUsage | undefined;
  const addedIndices = useMemo(() => new Set(diff?.addedMessages.map((item) => item.index) ?? []), [diff]);
  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return messages
      .map((message, index) => ({ message, index }))
      .filter(({ message }) => {
        if (!needle) return true;
        try {
          return JSON.stringify(message).toLowerCase().includes(needle);
        } catch {
          return false;
        }
      });
  }, [messages, search]);

  const meta = snapshot.metadata ?? {};
  const contextUsage = meta.contextUsage as
    | { tokens?: number; contextWindow?: number; percent?: number }
    | undefined;

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-1.5 text-[10px]">
        <div className="rounded border border-border bg-muted/20 px-2 py-1">
          <div className="text-muted-foreground">捕获级别</div>
          <div className="font-medium">{snapshot.captureLevel}</div>
        </div>
        <div className="rounded border border-border bg-muted/20 px-2 py-1">
          <div className="text-muted-foreground">来源</div>
          <div className="truncate font-medium" title={snapshot.source}>
            {snapshot.source}
          </div>
        </div>
        <div className="rounded border border-border bg-muted/20 px-2 py-1">
          <div className="text-muted-foreground">Provider / Model</div>
          <div className="truncate font-mono text-foreground">
            {snapshot.provider ?? '—'} / {snapshot.model ?? '—'}
          </div>
        </div>
        <div className="rounded border border-border bg-muted/20 px-2 py-1">
          <div className="text-muted-foreground">Tokens（估算 / 实际）</div>
          <div className="font-mono">
            {fmtNum(snapshot.estimatedTokenCount)} / {fmtNum(snapshot.actualTokenCount)}
          </div>
        </div>
      </div>

      {snapshot.captureLevel === 'pre-request' && (
        <div className="rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1 text-[10px] text-amber-700 dark:text-amber-400">
          这是 PiWork 交给模型适配层的已解析上下文（pre-request），不是 provider 最终收到的 HTTP 请求体；
          适配层内部的转换/裁剪不会被记录。
        </div>
      )}

      {usage && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 rounded border border-border bg-muted/20 px-2 py-1 text-[10px]">
          <span>输入 {fmtNum(usage.inputTokens)}</span>
          <span>输出 {fmtNum(usage.outputTokens)}</span>
          <span>缓存读 {fmtNum(usage.cacheReadTokens)}</span>
          <span>缓存写 {fmtNum(usage.cacheWriteTokens)}</span>
          <span className="text-muted-foreground">来源：{usage.usageSource}</span>
        </div>
      )}

      {contextUsage && (
        <div className="rounded border border-border bg-muted/20 px-2 py-1 text-[10px]">
          上下文占用：{fmtNum(contextUsage.tokens)} / {fmtNum(contextUsage.contextWindow)}
          {typeof contextUsage.percent === 'number' ? ` (${contextUsage.percent.toFixed(1)}%)` : ''}
        </div>
      )}

      {diff && (
        <div className="space-y-1 rounded border border-border bg-card p-2">
          <div className="text-[11px] font-medium">与上一次快照的差异</div>
          <div className="space-y-0.5 text-[10px]">
            <div>
              系统提示词：{diff.systemPromptChanged ? '已变化' : '未变化'}
            </div>
            <div>
              消息数：{diff.messageCountFrom} → {diff.messageCountTo}（新增 {diff.addedMessages.length}，移除 {diff.removedMessages.length}）
            </div>
            {diff.toolsAdded.length > 0 && (
              <div className="text-emerald-600 dark:text-emerald-400">
                新增工具：{diff.toolsAdded.join(', ')}
              </div>
            )}
            {diff.toolsRemoved.length > 0 && (
              <div className="text-red-600 dark:text-red-400">
                移除工具：{diff.toolsRemoved.join(', ')}
              </div>
            )}
            {diff.addedMessages.slice(0, 8).map((item) => (
              <div key={`a-${item.index}`} className="truncate text-emerald-700 dark:text-emerald-400">
                + [{item.role}] {item.preview}
              </div>
            ))}
            {diff.removedMessages.slice(0, 8).map((item) => (
              <div key={`r-${item.index}`} className="truncate text-red-700 dark:text-red-400">
                − [{item.role}] {item.preview}
              </div>
            ))}
          </div>
        </div>
      )}

      <details className="rounded border border-border bg-card" open={false}>
        <summary className="cursor-pointer px-2 py-1 text-[11px] font-medium">
          系统提示词（{snapshot.systemPrompt?.length ?? 0} 字符）
        </summary>
        <div className="border-t border-border p-2">
          {snapshot.systemPrompt ? (
            <LongText text={snapshot.systemPrompt} limit={2000} />
          ) : (
            <span className="text-[11px] text-muted-foreground">（未记录或为空）</span>
          )}
        </div>
      </details>

      <details className="rounded border border-border bg-card" open={false}>
        <summary className="cursor-pointer px-2 py-1 text-[11px] font-medium">
          请求参数
        </summary>
        <div className="border-t border-border p-2">
          <JsonView value={snapshot.requestParameters ?? (meta.requestParameters ?? {})} maxHeight={220} />
        </div>
      </details>

      <details className="rounded border border-border bg-card" open={false}>
        <summary className="cursor-pointer px-2 py-1 text-[11px] font-medium">
          工具定义（{tools.length}）
        </summary>
        <div className="space-y-1 border-t border-border p-2">
          {tools.length === 0 && <span className="text-[11px] text-muted-foreground">（未记录）</span>}
          {tools.map((tool, index) => {
            const t = (tool ?? {}) as Record<string, unknown>;
            return (
              <details key={index} className="rounded border border-border bg-muted/20 px-2 py-1">
                <summary className="cursor-pointer text-[11px]">
                  <span className="font-mono font-medium">{String(t.name ?? `tool-${index}`)}</span>
                  <span className="ml-2 text-muted-foreground">
                    {typeof t.description === 'string' ? t.description.slice(0, 80) : ''}
                  </span>
                </summary>
                <div className="mt-1">
                  <JsonView value={t} maxHeight={220} />
                </div>
              </details>
            );
          })}
        </div>
      </details>

      <div>
        <div className="mb-1 flex items-center justify-between gap-2">
          <div className="text-[11px] font-medium">消息（{messages.length}）</div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索消息…"
              className="h-6 w-32 rounded border border-border bg-background pl-6 pr-1.5 text-[10px] outline-none focus:border-primary"
            />
          </div>
        </div>
        <div className="space-y-1.5">
          {filtered.length === 0 && (
            <div className="rounded border border-dashed border-border p-2 text-center text-[11px] text-muted-foreground">
              {messages.length === 0 ? '未记录消息载荷（保存开关关闭或不可用）' : '没有匹配的消息'}
            </div>
          )}
          {filtered.map(({ message, index }) => (
            <MessageCard
              key={index}
              message={message}
              index={index}
              changed={addedIndices.has(index)}
            />
          ))}
        </div>
      </div>

      {typeof meta.modelCost === 'object' && meta.modelCost !== null && (
        <details className="rounded border border-border bg-card">
          <summary className="cursor-pointer px-2 py-1 text-[11px] text-muted-foreground">
            模型目录价格（估算依据，单位 USD / 1M tokens）
          </summary>
          <div className="border-t border-border p-2">
            <JsonView value={meta.modelCost} maxHeight={140} />
          </div>
        </details>
      )}

      <JsonView
        value={snapshot}
        collapsible
        summary="上下文快照原始 JSON（请求侧完整记录）"
        maxHeight={420}
      />
    </div>
  );
}

export function tokenSummaryLine(snapshot: ContextSnapshot): string {
  const usage = snapshot.tokenUsage;
  if (!usage) return `估算 ${snapshot.estimatedTokenCount ?? '—'} tokens`;
  const parts = [`输入 ${fmtNum(usage.inputTokens)}`, `输出 ${fmtNum(usage.outputTokens)}`];
  if (usage.cacheReadTokens) parts.push(`缓存读 ${fmtNum(usage.cacheReadTokens)}`);
  const ttft = snapshot.metadata?.ttftMs;
  if (typeof ttft === 'number') parts.push(`TTFT ${fmtMs(ttft)}`);
  return parts.join(' · ');
}
