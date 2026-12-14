import { join, isAbsolute } from 'node:path';
import type { AgentEdit, AgentFileChanges, Message } from '@pi/types';

/**
 * What the agent changed in one conversation, grouped per file.
 *
 * The renderer used to compute this from the conversation it had loaded; the
 * review surface is now a plugin panel (protocol 13), so main computes it
 * once from the same transcript and hands the plugin only the per-file
 * result — the full message list is neither needed nor sent across.
 *
 * `edit` carries a display diff in its result details; `write` does not, so a
 * successful write becomes an all-additions view of its arguments. A failed
 * call contributes nothing. Calls and results are scanned in two passes
 * because a result can precede its call in a message folded from several
 * persisted entries.
 */

interface CallInfo {
  name?: string;
  path?: string;
  content?: string;
}

interface ResultInfo {
  isError?: boolean;
  diff?: string;
  firstChangedLine?: number;
}

/** pi's `edit` display diff: `+12   added`, `-12   removed`, `  12   context`. */
function countDisplayDiff(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.slice(1).trim() === '...') continue;
    const marker = line.charAt(0);
    if (marker === '+') added += 1;
    else if (marker === '-') removed += 1;
  }
  return { added, removed };
}

/** A brand-new file's content, in the line-numbered display diff format. */
function createFileDisplayDiff(content: string): string {
  const lines = content.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return '';
  const width = String(lines.length).length;
  return lines
    .map((line, index) => `+${String(index + 1).padStart(width, ' ')} ${line}`)
    .join('\n');
}

export function collectAgentChanges(
  messages: readonly Message[],
  workspaceRoot?: string | null,
): AgentFileChanges[] {
  const calls = new Map<string, CallInfo>();
  const results = new Map<string, ResultInfo>();

  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.type === 'tool_call') {
        const args = block.args ?? {};
        calls.set(block.toolCallId ?? '', {
          name: block.toolName,
          path: typeof args.path === 'string' ? args.path : undefined,
          content: typeof args.content === 'string' ? args.content : undefined,
        });
      } else if (block.type === 'tool_result') {
        results.set(block.toolCallId ?? '', {
          isError: block.isError,
          diff: block.details?.diff,
          firstChangedLine: block.details?.firstChangedLine,
        });
      }
    }
  }

  const byPath = new Map<string, AgentFileChanges>();
  const addEdit = (path: string, edit: AgentEdit) => {
    const file = byPath.get(path) ?? {
      path,
      ...(workspaceRoot && !isAbsolute(path)
        ? { absPath: join(workspaceRoot, path) }
        : isAbsolute(path)
          ? { absPath: path }
          : {}),
      added: 0,
      removed: 0,
      edits: [],
    };
    file.added += edit.added;
    file.removed += edit.removed;
    file.edits.push(edit);
    byPath.set(path, file);
  };

  for (const [callId, call] of calls) {
    if (!call.path) continue;
    const result = results.get(callId);

    if (call.name === 'edit' && result?.diff) {
      const stats = countDisplayDiff(result.diff);
      addEdit(call.path, {
        callId,
        diff: result.diff,
        added: stats.added,
        removed: stats.removed,
        firstChangedLine: result.firstChangedLine,
        kind: 'edit',
      });
      continue;
    }

    // A successful write created or replaced the file. No diff exists, so
    // show the written content as additions.
    if (call.name === 'write' && call.content !== undefined && result && !result.isError) {
      const diff = createFileDisplayDiff(call.content);
      if (!diff) continue;
      const added = call.content
        .split('\n')
        .filter((line, index, lines) => index < lines.length - 1 || line !== '').length;
      addEdit(call.path, {
        callId,
        diff,
        added,
        removed: 0,
        firstChangedLine: 1,
        kind: 'create',
      });
    }
  }

  return [...byPath.values()];
}
