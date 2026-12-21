import { IGNORED_DIR_NAMES } from '@pi/sdk-wrapper';
import type { FileEntry } from '@pi/sdk-wrapper';

export type MentionTarget = 'workspace' | 'session' | 'file' | 'folder' | 'code';

export interface MentionItem {
  id: string;
  type: MentionTarget;
  label: string;
  description?: string;
  /** Workspace-relative POSIX path. Set for file/folder entries. */
  path?: string;
}

/**
 * Fixed group order for the mention menu. Grouping by type keeps the keyboard
 * highlight index and the rendered rows in step.
 */
const TYPE_ORDER: MentionTarget[] = ['workspace', 'session', 'folder', 'file', 'code'];

export interface ParsedMentionQuery {
  /** Workspace-relative directory being browsed; ends with `/` or is empty. */
  dir: string;
  /** Text after the last `/`, matched against the entries in `dir`. */
  filter: string;
  /** True once the query contains `/`, i.e. the user is inside a folder. */
  browsing: boolean;
}

/**
 * Split the text after `@` into the directory being browsed and the filter for
 * its children, following the `@folder/sub` convention used by editors.
 * A leading `/` means the workspace root (`@/src/` === `@src/`).
 */
export function parseMentionQuery(query: string): ParsedMentionQuery {
  const normalized = query.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  if (slash === -1) return { dir: '', filter: normalized, browsing: false };
  const dir = normalized
    .slice(0, slash + 1)
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/');
  return { dir, filter: normalized.slice(slash + 1), browsing: true };
}

/**
 * Resolve a workspace-relative directory to the absolute path `file.list`
 * expects. Returns null for traversal attempts so the UI never asks the host
 * to list something outside the workspace.
 */
export function resolveMentionDir(workspaceRoot: string, dir: string): string | null {
  if (!dir) return workspaceRoot;
  const segments = dir.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..' || s.includes('\0'))) return null;
  const sep = workspaceRoot.includes('\\') && !workspaceRoot.includes('/') ? '\\' : '/';
  const root = workspaceRoot.replace(/[/\\]+$/, '');
  return `${root}${sep}${segments.join(sep)}`;
}

/**
 * Score how well `query` matches `label` (case-insensitive):
 * exact > prefix > substring > subsequence, with bonuses for word starts and
 * consecutive characters. Returns null when there is no match.
 */
export function mentionMatchScore(label: string, query: string): number | null {
  if (!query) return 0;
  const text = label.toLowerCase();
  const needle = query.toLowerCase();

  if (text === needle) return 1000;
  const idx = text.indexOf(needle);
  if (idx === 0) return 800 - Math.min(text.length - needle.length, 200);
  if (idx > 0) return 600 - Math.min(idx, 100) - Math.min(text.length - needle.length, 200);

  let ti = 0;
  let last = -2;
  let streak = 0;
  let score = 0;
  for (let qi = 0; qi < needle.length; qi++) {
    const ch = needle[qi];
    let found = -1;
    while (ti < text.length) {
      if (text[ti] === ch) {
        found = ti;
        break;
      }
      ti++;
    }
    if (found === -1) return null;

    const prev = found > 0 ? label[found - 1] : '';
    const cur = label[found];
    const boundary =
      found === 0 ||
      /[\s/\\\-_.]/.test(prev) ||
      (prev === prev.toLowerCase() && prev !== prev.toUpperCase() &&
        cur === cur.toUpperCase());
    streak = found === last + 1 ? streak + 1 : 0;
    score += 10 + streak * 6 + (boundary ? 12 : 0);
    last = found;
    ti = found + 1;
  }
  return 100 + score - Math.min(text.length, 200) * 0.1;
}

/** Turn a directory listing into mention items for that directory. */
export function buildFileMentionItems(entries: FileEntry[], dir: string): MentionItem[] {
  const prefix = dir ? (dir.endsWith('/') ? dir : `${dir}/`) : '';
  const visible = entries
    .filter(
      (e) =>
        e.name !== '.DS_Store' &&
        !(e.type === 'directory' && IGNORED_DIR_NAMES.has(e.name)),
    )
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });

  return visible.map((e) => {
    const path = `${prefix}${e.name}`;
    return {
      id: `file-${path}`,
      type: e.type === 'directory' ? 'folder' : 'file',
      label: e.name,
      path,
      description: e.type === 'file' && e.size ? `${Math.round(e.size / 1024)} KB` : undefined,
    };
  });
}

/**
 * Filter mention items by the query's filter segment, then order them into the
 * grouped order the menu renders (fixed group order, best match first inside a
 * group). Keyboard navigation indexes into this list, so it must stay in sync
 * with what is on screen — otherwise Enter selects a different item than the
 * highlighted row.
 */
export function getVisibleMentionItems(items: MentionItem[], query: string): MentionItem[] {
  const { filter } = parseMentionQuery(query);
  const scored: { item: MentionItem; score: number; order: number }[] = [];
  items.forEach((item, order) => {
    const score = mentionMatchScore(item.label, filter);
    if (score !== null) scored.push({ item, score, order });
  });
  if (filter) {
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
  }

  const grouped = new Map<MentionTarget, MentionItem[]>();
  for (const { item } of scored) {
    const group = grouped.get(item.type);
    if (group) group.push(item);
    else grouped.set(item.type, [item]);
  }
  const result: MentionItem[] = [];
  for (const type of TYPE_ORDER) {
    const group = grouped.get(type);
    if (group) result.push(...group);
  }
  return result;
}
