import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { CheckpointEntry, CheckpointRevertResult } from '@pi/types';

/**
 * Pre-edit snapshots on disk, one directory per tool call.
 *
 * The point is to make "undo this edit" honest: a reverse patch can conflict
 * with whatever the file looks like now, so we store the bytes the file had
 * before the call and refuse to restore over changes made after it. Shell
 * commands are out of scope — only the agent's own file tools are snapshotted.
 */

/** Larger files are not snapshotted; reverting them is refused explicitly. */
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
/** Newest-first; older call snapshots are pruned beyond this. */
const MAX_SNAPSHOTS_PER_SESSION = 300;
const ABSENT = 'absent';

export interface CheckpointMeta {
  version: 1;
  callId: string;
  sessionKey: string;
  toolName: string;
  /** Absolute path at snapshot time. */
  path: string;
  /** Workspace root; revert refuses a path outside it. */
  cwd: string;
  createdAt: string;
  existed: boolean;
  size: number;
  beforeHash: string;
  /** Hash after the call finished; absent while the call is still running. */
  afterHash?: string;
  skipped?: 'too-large' | 'unreadable';
  reverted?: boolean;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Content hash for a file that may not exist. */
function hashFile(path: string): string {
  try {
    return sha256(readFileSync(path));
  } catch {
    return ABSENT;
  }
}

export function sessionDirFor(baseDir: string, sessionKey: string): string {
  return join(baseDir, sha256(sessionKey).slice(0, 24));
}

function callDirFor(sessionDir: string, callId: string): string {
  return join(sessionDir, sha256(callId).slice(0, 16));
}

export function isInside(cwd: string, path: string): boolean {
  const root = resolve(cwd);
  const target = resolve(path);
  const rel = relative(root, target);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function writeMeta(dir: string, meta: CheckpointMeta): void {
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
}

function readMeta(dir: string): CheckpointMeta | null {
  try {
    return JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf-8')) as CheckpointMeta;
  } catch {
    return null;
  }
}

function prune(sessionDir: string): void {
  let names: string[];
  try {
    names = readdirSync(sessionDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return;
  }
  if (names.length <= MAX_SNAPSHOTS_PER_SESSION) return;
  const byTime = names
    .map((name) => {
      try {
        return { name, at: statSync(join(sessionDir, name)).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((item): item is { name: string; at: number } => item !== null)
    .sort((a, b) => a.at - b.at);
  for (const item of byTime.slice(0, names.length - MAX_SNAPSHOTS_PER_SESSION)) {
    try {
      rmSync(join(sessionDir, item.name), { recursive: true, force: true });
    } catch {
      // A snapshot we cannot delete is not worth failing the edit over.
    }
  }
}

export interface TakeSnapshotInput {
  sessionDir: string;
  callId: string;
  sessionKey: string;
  toolName: string;
  /** Absolute path the tool will write. */
  path: string;
  cwd: string;
  now?: Date;
}

/**
 * Snapshot a file before a tool writes it. Returns null when the path is
 * outside the workspace (nothing to do) — the call still runs.
 */
export function takeSnapshot(input: TakeSnapshotInput): CheckpointMeta | null {
  const { sessionDir, callId, sessionKey, toolName, path, cwd } = input;
  if (!isInside(cwd, path)) return null;

  const dir = callDirFor(sessionDir, callId);
  mkdirSync(dir, { recursive: true });

  const meta: CheckpointMeta = {
    version: 1,
    callId,
    sessionKey,
    toolName,
    path: resolve(path),
    cwd: resolve(cwd),
    createdAt: (input.now ?? new Date()).toISOString(),
    existed: false,
    size: 0,
    beforeHash: ABSENT,
  };

  try {
    const stat = statSync(path);
    if (!stat.isFile()) {
      meta.skipped = 'unreadable';
    } else if (stat.size > MAX_SNAPSHOT_BYTES) {
      meta.size = stat.size;
      meta.skipped = 'too-large';
    } else {
      const content = readFileSync(path);
      meta.existed = true;
      meta.size = stat.size;
      meta.beforeHash = sha256(content);
      writeFileSync(join(dir, 'content.bin'), content);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      // The tool is about to create it; reverting deletes it again.
      meta.existed = false;
      meta.beforeHash = ABSENT;
    } else {
      meta.skipped = 'unreadable';
    }
  }

  writeMeta(dir, meta);
  prune(sessionDir);
  return meta;
}

/** Record what the write left behind, so a later revert can detect interference. */
export function finishSnapshot(input: {
  sessionDir: string;
  callId: string;
  path: string;
}): void {
  const dir = callDirFor(input.sessionDir, input.callId);
  const meta = readMeta(dir);
  if (!meta) return;
  meta.afterHash = hashFile(resolve(input.path));
  writeMeta(dir, meta);
}

function toEntry(meta: CheckpointMeta): CheckpointEntry {
  return {
    callId: meta.callId,
    path: meta.path,
    toolName: meta.toolName,
    createdAt: meta.createdAt,
    existed: meta.existed,
    reverted: meta.reverted === true,
    ...(meta.skipped ? { skipped: meta.skipped } : {}),
  };
}

/** Every snapshot of a session with its directory, in no particular order. */
export function listSnapshotMetas(sessionDir: string): Array<{ dir: string; meta: CheckpointMeta }> {
  if (!existsSync(sessionDir)) return [];
  const out: Array<{ dir: string; meta: CheckpointMeta }> = [];
  for (const name of readdirSync(sessionDir)) {
    const dir = join(sessionDir, name);
    const meta = readMeta(dir);
    if (meta) out.push({ dir, meta });
  }
  return out;
}

/** The pre-edit bytes a snapshot captured. */
export function readSnapshotContent(dir: string): Buffer {
  return readFileSync(join(dir, 'content.bin'));
}

/** Newest first. */
export function listCheckpoints(sessionDir: string): CheckpointEntry[] {
  if (!existsSync(sessionDir)) return [];
  const entries: CheckpointMeta[] = [];
  for (const name of readdirSync(sessionDir)) {
    const meta = readMeta(join(sessionDir, name));
    if (meta) entries.push(meta);
  }
  return entries
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((meta) => toEntry(meta));
}

/**
 * Restore the bytes captured before `callId`.
 *
 * Refuses when the file no longer matches what that call left behind unless
 * `force` is set: the caller is about to overwrite whatever came after.
 */
export function revertCheckpoint(input: {
  sessionDir: string;
  callId: string;
  force?: boolean;
}): CheckpointRevertResult {
  const dir = callDirFor(input.sessionDir, input.callId);
  const meta = readMeta(dir);
  if (!meta) return { ok: false, error: 'not-found' };
  if (meta.skipped) return { ok: false, error: 'snapshot-unavailable' };
  if (!isInside(meta.cwd, meta.path)) return { ok: false, error: 'outside-workspace' };

  const currentHash = hashFile(meta.path);
  if (currentHash === meta.beforeHash) {
    // Already back to the pre-edit state (a previous revert, or the write never
    // landed). Mark it so the panel stops offering the action.
    if (!meta.reverted) {
      meta.reverted = true;
      writeMeta(dir, meta);
    }
    return { ok: true, reverted: true, path: meta.path };
  }
  if (meta.afterHash && currentHash !== meta.afterHash && !input.force) {
    return { ok: false, conflict: true };
  }

  try {
    if (meta.existed) {
      const content = readFileSync(join(dir, 'content.bin'));
      writeFileSync(meta.path, content);
    } else if (existsSync(meta.path)) {
      unlinkSync(meta.path);
    }
  } catch {
    return { ok: false, error: 'snapshot-unavailable' };
  }

  meta.reverted = true;
  meta.afterHash = meta.beforeHash;
  writeMeta(dir, meta);
  return { ok: true, reverted: true, path: meta.path };
}
