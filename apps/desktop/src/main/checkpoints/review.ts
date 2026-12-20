import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { PendingFileChange, ReviewActionResult } from '@pi/types';
import { isInside, listSnapshotMetas, readSnapshotContent, type CheckpointMeta } from './store.js';

/**
 * Review state of one conversation (protocol 15): which agent changes the
 * user has not kept or undone yet.
 *
 * Each file the agent touched has a BASELINE — what it held before the
 * agent's first edit in the conversation (the oldest snapshot), or the
 * content the user last kept. A file is pending while it differs from its
 * baseline. Keeping moves the baseline (whole file or a partial accept);
 * undoing writes the baseline back. Nothing here touches the snapshots
 * themselves, so per-call reverts keep working alongside.
 */

/** Larger files are listed but not diffed. */
const MAX_REVIEW_BYTES = 2 * 1024 * 1024;
const REVIEW_FILE = 'review.json';

interface KeptBaseline {
  exists: boolean;
  /** File name of the kept bytes inside the session directory. */
  file?: string;
}

interface ReviewState {
  version: 1;
  kept: Record<string, KeptBaseline>;
}

interface TrackedFile {
  path: string;
  cwd: string;
  oldest: { dir: string; meta: CheckpointMeta };
}

function readState(sessionDir: string): ReviewState {
  try {
    const state = JSON.parse(readFileSync(join(sessionDir, REVIEW_FILE), 'utf-8')) as ReviewState;
    if (state?.version === 1 && state.kept && typeof state.kept === 'object') return state;
  } catch {
    // Missing or corrupt: nothing kept yet.
  }
  return { version: 1, kept: {} };
}

function writeState(sessionDir: string, state: ReviewState): void {
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, REVIEW_FILE), JSON.stringify(state, null, 2), 'utf-8');
}

/** Files the agent wrote through its own tools, keyed by absolute path. */
function trackedFiles(sessionDir: string): Map<string, TrackedFile> {
  const files = new Map<string, TrackedFile>();
  for (const entry of listSnapshotMetas(sessionDir)) {
    const path = resolve(entry.meta.path);
    if (!isInside(entry.meta.cwd, path)) continue;
    const known = files.get(path);
    if (!known || entry.meta.createdAt < known.oldest.meta.createdAt) {
      files.set(path, { path, cwd: entry.meta.cwd, oldest: entry });
    }
  }
  return files;
}

/** Baseline bytes, `null` for "did not exist", `undefined` when unknown. */
function baselineBytes(
  sessionDir: string,
  state: ReviewState,
  file: TrackedFile,
): Buffer | null | undefined {
  const kept = state.kept[file.path];
  if (kept) {
    if (!kept.exists) return null;
    try {
      return readFileSync(join(sessionDir, kept.file ?? ''));
    } catch {
      return undefined;
    }
  }
  const { dir, meta } = file.oldest;
  if (meta.skipped) return undefined;
  if (!meta.existed) return null;
  try {
    return readSnapshotContent(dir);
  } catch {
    return undefined;
  }
}

function currentBytes(path: string): Buffer | null {
  try {
    if (!statSync(path).isFile()) return null;
    return readFileSync(path);
  } catch {
    return null;
  }
}

function sameBytes(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null || b === null) return a === b;
  return a.equals(b);
}

function isBinary(bytes: Buffer | null): boolean {
  return bytes !== null && bytes.subarray(0, 8000).includes(0);
}

/** Files that still differ from their baseline, in first-edit order. */
export function listPendingChanges(sessionDir: string): PendingFileChange[] {
  const state = readState(sessionDir);
  const out: PendingFileChange[] = [];
  for (const file of trackedFiles(sessionDir).values()) {
    const baseline = baselineBytes(sessionDir, state, file);
    if (baseline === undefined) continue;
    const current = currentBytes(file.path);
    if (sameBytes(baseline, current)) continue;
    const entry: PendingFileChange = {
      path: file.path,
      baseline: null,
      current: null,
      firstEditedAt: file.oldest.meta.createdAt,
    };
    if ((baseline?.length ?? 0) > MAX_REVIEW_BYTES || (current?.length ?? 0) > MAX_REVIEW_BYTES) {
      entry.omitted = 'too-large';
    } else if (isBinary(baseline) || isBinary(current)) {
      entry.omitted = 'binary';
    } else {
      entry.baseline = baseline === null ? null : baseline.toString('utf-8');
      entry.current = current === null ? null : current.toString('utf-8');
    }
    out.push(entry);
  }
  return out.sort((a, b) => a.firstEditedAt.localeCompare(b.firstEditedAt));
}

/**
 * Move a file's baseline: `content` is the whole file the user now accepts
 * (the current text for "keep file", the merged original for a partial keep),
 * `null` accepts that the file does not exist. Only files the agent touched
 * in this conversation can be reviewed.
 */
export function setReviewBaseline(
  sessionDir: string,
  path: string,
  content: string | null,
): ReviewActionResult {
  const target = resolve(path);
  if (!trackedFiles(sessionDir).has(target)) return { ok: false, error: 'not-tracked' };
  return storeBaseline(sessionDir, target, content === null ? null : Buffer.from(content, 'utf-8'));
}

/**
 * Keep a file as it is on disk right now — byte for byte, so binary and
 * oversized files (listed without texts) can be kept too.
 */
export function keepReviewFile(sessionDir: string, path: string): ReviewActionResult {
  const target = resolve(path);
  if (!trackedFiles(sessionDir).has(target)) return { ok: false, error: 'not-tracked' };
  return storeBaseline(sessionDir, target, currentBytes(target));
}

function storeBaseline(
  sessionDir: string,
  target: string,
  bytes: Buffer | null,
): ReviewActionResult {
  const state = readState(sessionDir);
  if (bytes === null) {
    state.kept[target] = { exists: false };
  } else {
    const file = `kept-${createHash('sha256').update(target).digest('hex').slice(0, 16)}.bin`;
    try {
      writeFileSync(join(sessionDir, file), bytes);
    } catch {
      return { ok: false, error: 'write-failed' };
    }
    state.kept[target] = { exists: true, file };
  }
  writeState(sessionDir, state);
  return { ok: true, path: target };
}

/** Write a file's baseline back to disk (delete it when it did not exist). */
export function undoReviewFile(sessionDir: string, path: string): ReviewActionResult {
  const target = resolve(path);
  const file = trackedFiles(sessionDir).get(target);
  if (!file) return { ok: false, error: 'not-tracked' };
  if (!isInside(file.cwd, target)) return { ok: false, error: 'outside-workspace' };
  const baseline = baselineBytes(sessionDir, readState(sessionDir), file);
  if (baseline === undefined) return { ok: false, error: 'baseline-unavailable' };
  try {
    if (baseline === null) {
      if (existsSync(target)) unlinkSync(target);
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, baseline);
    }
  } catch {
    return { ok: false, error: 'write-failed' };
  }
  return { ok: true, path: target };
}
