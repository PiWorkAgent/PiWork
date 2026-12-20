import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  WorkspaceDirEntry,
  WorkspaceDirListParams,
  WorkspaceDirListResult,
  WorkspaceFileDeleteParams,
  WorkspaceFileDeleteResult,
  WorkspaceFileReadParams,
  WorkspaceFileReadResult,
  WorkspaceFileStatParams,
  WorkspaceFileStatResult,
  WorkspaceFileWriteParams,
  WorkspaceFileWriteResult,
} from '@pi/types';
import { isTextPath } from '@pi/types';
import {
  deleteFileWithMtimeGuard,
  writeFileWithMtimeGuard,
} from '@pi/sdk-wrapper/adapters';
import { assertInsideWorkspace, resolveWorkspacePath } from './path-utils.js';
import { publishFileChanged } from './changed.js';

const DEFAULT_READ_BYTES = 2 * 1024 * 1024;
const HARD_READ_BYTES = 8 * 1024 * 1024;

/**
 * The workspace-scoped file API an editor plugin uses (protocol 11).
 *
 * Every path is resolved and confined to the workspace — lexically and through
 * symlinks — before it is touched. Writes reuse the same mtime guard as the
 * host's other file paths, so a stale editor buffer gets the same
 * `conflict:` error the core editor does.
 */

export function readWorkspaceFile(
  root: string,
  params: WorkspaceFileReadParams,
): WorkspaceFileReadResult {
  const path = assertInsideWorkspace(root, params.path);
  if (!isTextPath(path)) {
    throw new Error('workspace.file: binary files are not readable through this API');
  }
  const stat = statSync(path);
  const limit = Math.min(
    Math.max(params.maxBytes ?? DEFAULT_READ_BYTES, 1),
    HARD_READ_BYTES,
  );
  if (stat.size > limit) {
    throw new Error(`workspace.file: file too large (${stat.size} bytes, limit ${limit})`);
  }
  const content = readFileSync(path, 'utf-8');
  return {
    path,
    content,
    encoding: 'utf-8',
    size: stat.size,
    mtime: stat.mtimeMs,
    eol: content.includes('\r\n') ? 'CRLF' : 'LF',
    binary: false,
  };
}

export function writeWorkspaceFile(
  root: string,
  params: WorkspaceFileWriteParams,
): WorkspaceFileWriteResult {
  const path = assertInsideWorkspace(root, params.path);
  if (typeof params.content !== 'string') {
    throw new Error('workspace.file: write requires a string content');
  }
  const created = !existsSync(path);
  const written = writeFileWithMtimeGuard(path, params.content, params.expectedMtime);
  publishFileChanged({
    workspaceId: root,
    path,
    kind: created ? 'create' : 'change',
    source: params.source ?? 'plugin',
    mtime: written.mtime,
    size: written.size,
  });
  return {
    path: written.path,
    size: written.size,
    mtime: written.mtime,
    created,
  };
}

export function statWorkspaceFile(
  root: string,
  params: WorkspaceFileStatParams,
): WorkspaceFileStatResult {
  const path = assertInsideWorkspace(root, params.path);
  const stat = statSync(path);
  return {
    path,
    size: stat.size,
    mtime: stat.mtimeMs,
    isFile: stat.isFile(),
    isDirectory: stat.isDirectory(),
  };
}

const MAX_DIR_ENTRIES = 2000;
/** Never useful in a picker, and `.git` can hold many thousands of entries. */
const HIDDEN_ENTRIES = new Set(['.git', '.DS_Store', 'Thumbs.db']);

export function listWorkspaceDir(
  root: string,
  params: WorkspaceDirListParams,
): WorkspaceDirListResult {
  const raw = params.path ?? '';
  const path = raw === '' || resolveWorkspacePath(root, raw) === resolve(root)
    ? resolve(root)
    : assertInsideWorkspace(root, raw);
  if (!statSync(path).isDirectory()) {
    throw new Error(`workspace.dir: not a directory: ${raw}`);
  }
  const entries: WorkspaceDirEntry[] = [];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (HIDDEN_ENTRIES.has(entry.name)) continue;
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      // Only links that stay inside the workspace are listed; their kind is the target's.
      try {
        const target = assertInsideWorkspace(root, join(path, entry.name));
        isDir = statSync(target).isDirectory();
      } catch {
        continue;
      }
    } else if (!isDir && !entry.isFile()) {
      continue;
    }
    entries.push({ name: entry.name, path: join(path, entry.name), kind: isDir ? 'dir' : 'file' });
  }
  entries.sort((a, b) =>
    a.kind !== b.kind
      ? a.kind === 'dir' ? -1 : 1
      : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
  );
  return {
    path,
    entries: entries.slice(0, MAX_DIR_ENTRIES),
    truncated: entries.length > MAX_DIR_ENTRIES,
  };
}

export function deleteWorkspaceFile(
  root: string,
  params: WorkspaceFileDeleteParams,
): WorkspaceFileDeleteResult {
  const path = assertInsideWorkspace(root, params.path);
  const result = deleteFileWithMtimeGuard(path, params.expectedMtime);
  if (result.deleted) {
    publishFileChanged({
      workspaceId: root,
      path,
      kind: 'delete',
      source: 'plugin',
    });
  }
  return result;
}
