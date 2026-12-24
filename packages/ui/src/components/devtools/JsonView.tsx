import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { cn } from '@/lib/utils';

export function CopyButton({
  value,
  label = '复制',
  compact = false,
  title,
}: {
  value: unknown;
  label?: string;
  /** Icon-only button (for compact ID chips). */
  compact?: boolean;
  title?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title={title ?? (copied ? '已复制到剪贴板' : '复制到剪贴板')}
      aria-label={title ?? label}
      className={cn(
        'inline-flex items-center gap-1 rounded text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground',
        compact ? 'p-0.5' : 'px-1.5 py-0.5',
      )}
      onClick={(event) => {
        event.stopPropagation();
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        void navigator.clipboard?.writeText(text ?? '').then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {!compact && (copied ? '已复制' : label)}
    </button>
  );
}

/**
 * Compact internal ID display: first 8 chars in monospace, full value in the
 * hover tooltip, and a one-click copy of the complete ID.
 */
export function ShortId({ value, className }: { value: string; className?: string }) {
  const short = value.length > 8 ? value.slice(0, 8) : value;
  return (
    <span className={cn('inline-flex items-center gap-0.5', className)} title={value}>
      <span className="font-mono text-[10px]">{short}</span>
      <CopyButton value={value} compact title={`复制完整 ID：${value}`} />
    </span>
  );
}

export function JsonView({
  value,
  className,
  maxHeight = 320,
  collapsible = false,
  summary,
}: {
  value: unknown;
  className?: string;
  maxHeight?: number;
  collapsible?: boolean;
  summary?: string;
}) {
  const text = (() => {
    try {
      return JSON.stringify(value ?? null, null, 2);
    } catch {
      return String(value);
    }
  })();
  const body = (
    <pre
      className={cn(
        'overflow-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-[10px] leading-relaxed text-foreground/90',
        className,
      )}
      style={{ maxHeight }}
    >
      {text}
    </pre>
  );
  if (!collapsible) {
    return (
      <div className="relative">
        <div className="absolute right-1 top-1 z-10">
          <CopyButton value={value} />
        </div>
        {body}
      </div>
    );
  }
  return (
    <details className="rounded-md border border-border bg-muted/20">
      <summary className="flex cursor-pointer items-center justify-between gap-2 px-2 py-1 text-[11px] text-muted-foreground">
        <span>{summary ?? '原始 JSON'}</span>
      </summary>
      <div className="p-1.5 pt-0">{body}</div>
    </details>
  );
}
