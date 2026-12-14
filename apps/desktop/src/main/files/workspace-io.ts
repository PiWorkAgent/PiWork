import { existsSync, readFileSync, statSync } from 'node:fs';
import type {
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
import { assertInsideWorkspace } from './path-utils.js';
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
