/**
 * Pure helpers for the display-oriented diff pi's `edit` tool emits.
 *
 * The format is `+12   added`, `-12   removed`, `  12   context`, plus a
 * ` ...` marker where a run of unchanged lines was skipped. It is not a
 * unified patch — there are no hunk headers — so the first character is the
 * whole grammar. Kept free of React so the transcript and the review panel can
 * share it and it can be unit tested without a DOM.
 */

export type DiffLineKind = 'added' | 'removed' | 'context' | 'skip' | 'hunk';

export interface DiffLine {
  kind: DiffLineKind;
  /** The full line, marker included, so copying the block keeps it. */
  text: string;
}

/** One file's section of a standard unified diff (`git diff`). */
export interface UnifiedFileChange {
  /** Workspace-relative path from the `b/` side. */
  path: string;
  added: number;
  removed: number;
  lines: DiffLine[];
}

export function parseDisplayDiff(diff: string): DiffLine[] {
  const lines = diff.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => {
    const marker = line.charAt(0);
    const body = line.slice(1);
    if (body.trim() === '...') return { kind: 'skip', text: line };
    if (marker === '+') return { kind: 'added', text: line };
    if (marker === '-') return { kind: 'removed', text: line };
    return { kind: 'context', text: line };
  });
}

export function countDiffLines(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === 'added') added += 1;
    else if (line.kind === 'removed') removed += 1;
  }
  return { added, removed };
}

/**
 * Split a standard unified diff (`git diff --no-color`) into files.
 *
 * Header lines (`index`, `---`, `+++`, mode/rename/binary lines) are dropped;
 * hunk headers are kept as 'hunk' so the reader can see where a section
 * starts. This is the git-baseline counterpart of `parseDisplayDiff`, which
 * handles pi's line-numbered format.
 */
export function parseUnifiedDiff(diff: string): UnifiedFileChange[] {
  const files: UnifiedFileChange[] = [];
  let current: UnifiedFileChange | null = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.*?) b\/(.*)$/.exec(line);
      current = {
        path: match ? match[2] : line.slice('diff --git '.length),
        added: 0,
        removed: 0,
        lines: [],
      };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) {
      current.lines.push({ kind: 'hunk', text: line });
      continue;
    }
    if (
      line.startsWith('+++') ||
      line.startsWith('---') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode') ||
      line.startsWith('deleted file mode') ||
      line.startsWith('similarity index') ||
      line.startsWith('rename from') ||
      line.startsWith('rename to') ||
      line.startsWith('Binary files ') ||
      line.startsWith('\\ No newline')
    ) {
      continue;
    }
    if (line.startsWith('+')) {
      current.added += 1;
      current.lines.push({ kind: 'added', text: line });
    } else if (line.startsWith('-')) {
      current.removed += 1;
      current.lines.push({ kind: 'removed', text: line });
    } else if (line.startsWith(' ')) {
      current.lines.push({ kind: 'context', text: line });
    }
  }
  return files;
}
