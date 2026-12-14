import { useMemo } from 'react';
import { cn } from '@/lib/utils';
import { useI18n } from '@/i18n';
import { parseDisplayDiff, type DiffLine, type DiffLineKind } from '@/lib/diff-display';

const LINE_CLASS: Record<DiffLineKind, string> = {
  added: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  removed: 'bg-red-500/10 text-red-700 dark:text-red-300',
  context: 'text-muted-foreground',
  skip: 'text-muted-foreground/50',
  hunk: 'bg-muted/40 text-muted-foreground/70',
};

/** Already-parsed lines, shared by the transcript and the review panel. */
export function DiffLines({
  lines,
  className,
}: {
  lines: readonly DiffLine[];
  className?: string;
}) {
  return (
    <div className={cn('overflow-auto font-mono text-[0.6875rem] leading-relaxed', className)}>
      {lines.map((line, index) => (
        <div key={index} className={cn('whitespace-pre px-2.5', LINE_CLASS[line.kind])}>
          {line.text}
        </div>
      ))}
    </div>
  );
}

/**
 * A line-numbered diff block for the transcript. `maxLines` folds a long diff
 * in the collapsed card; full review (file list, side-by-side, git baseline)
 * belongs to the right-panel review surface, not here.
 */
export function DiffView({
  diff,
  maxLines,
  className,
}: {
  diff: string;
  maxLines?: number;
  className?: string;
}) {
  const { t } = useI18n();
  const lines = useMemo(() => parseDisplayDiff(diff), [diff]);
  const shown = maxLines == null ? lines : lines.slice(0, maxLines);
  const hidden = lines.length - shown.length;
  return (
    <div>
      <DiffLines lines={shown} className={className} />
      {hidden > 0 && (
        <div className="px-2.5 py-1 text-[0.6875rem] text-muted-foreground/60">
          {t('还有 {count} 行，展开查看', { count: String(hidden) })}
        </div>
      )}
    </div>
  );
}
