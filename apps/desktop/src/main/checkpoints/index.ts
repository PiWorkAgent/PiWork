import { ipcMain } from 'electron';
import type {
  CheckpointEntry,
  CheckpointRevertResult,
  PendingFileChange,
  ReviewActionResult,
} from '@pi/types';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { join, resolve } from 'node:path';
import { publishFileChanged } from '@main/files/changed';
import { assertHostWindow } from '../ipc/guard.js';
import {
  finishSnapshot,
  listCheckpoints,
  revertCheckpoint,
  sessionDirFor,
  takeSnapshot,
} from './store.js';
import {
  keepReviewFile,
  listPendingChanges,
  setReviewBaseline,
  undoReviewFile,
} from './review.js';

/** The built-in tools that write files. `bash` is deliberately not covered. */
const SNAPSHOT_TOOLS = new Set(['edit', 'write']);

function checkpointBaseDir(): string {
  return join(getAgentDir(), 'checkpoints');
}

function pathArgument(args: unknown): string | undefined {
  const path = (args as { path?: unknown } | undefined)?.path;
  return typeof path === 'string' && path ? path : undefined;
}

/**
 * Snapshot every file an `edit`/`write` call is about to touch, and record
 * what the call left behind.
 *
 * Installed after the permission gate: the gate runs first, so a blocked call
 * is never snapshotted. (Our wrapper awaits `prev`, so the order is gate →
 * snapshot → execute.) Shell commands are not tracked; the transcript marks
 * them as outside the checkpoint boundary.
 */
export function installCheckpointHook(
  session: AgentSession,
  sessionKey: string,
  cwd: string,
  notifyFileChanged: (path: string) => void,
): void {
  const sessionDir = sessionDirFor(checkpointBaseDir(), sessionKey);
  // callId → absolute path, for calls that actually got a snapshot.
  const pending = new Map<string, string>();

  const previousBefore = session.agent.beforeToolCall;
  session.agent.beforeToolCall = async (context, signal) => {
    const verdict = await previousBefore?.(context, signal);
    if (verdict?.block) return verdict;

    const name = context.toolCall.name;
    const rawPath = pathArgument(context.args);
    if (SNAPSHOT_TOOLS.has(name) && rawPath) {
      const absolute = resolve(cwd, rawPath);
      try {
        const meta = takeSnapshot({
          sessionDir,
          callId: context.toolCall.id,
          sessionKey,
          toolName: name,
          path: absolute,
          cwd,
        });
        if (meta) pending.set(context.toolCall.id, absolute);
      } catch (error) {
        console.warn(
          `[checkpoints] snapshot failed for ${context.toolCall.id}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
    return verdict;
  };

  const previousAfter = session.agent.afterToolCall;
  session.agent.afterToolCall = async (context, signal) => {
    const result = await previousAfter?.(context, signal);
    const tracked = pending.get(context.toolCall.id);
    if (tracked) {
      pending.delete(context.toolCall.id);
      try {
        finishSnapshot({
          sessionDir,
          callId: context.toolCall.id,
          path: tracked,
        });
      } catch {
        // Without an afterHash a revert still works; it just cannot detect
        // later interference as sharply.
      }
      if (!context.isError) notifyFileChanged(tracked);
    }
    return result;
  };
}

/** The revertable calls of one conversation, for the review surface. */
export function listSessionCheckpoints(sessionId: string): CheckpointEntry[] {
  return listCheckpoints(sessionDirFor(checkpointBaseDir(), sessionId));
}

/**
 * Undo one agent edit and announce the write.
 *
 * Shared by the host IPC and the `changes.revert` plugin capability
 * (protocol 13) so the two paths cannot drift: a revert must always publish
 * `file.changed`, or open editors keep showing the post-edit buffer.
 */
export function revertSessionCheckpoint(
  sessionId: string,
  callId: string,
  force: boolean,
): CheckpointRevertResult {
  const result = revertCheckpoint({
    sessionDir: sessionDirFor(checkpointBaseDir(), sessionId),
    callId,
    force,
  });
  if (result.ok && result.path) {
    // Open editors reload (or raise their conflict bar) on this; the same
    // event reaches editor plugins through the file-change bus.
    publishFileChanged({
      workspaceId: null,
      path: result.path,
      kind: 'change',
      source: 'revert',
    });
  }
  return result;
}

const reviewListeners = new Set<(sessionId: string) => void>();

/**
 * Told whenever a conversation's review state moves without a file write
 * (a keep). Undo also reports here, after its `file.changed`.
 */
export function onReviewChanged(listener: (sessionId: string) => void): () => void {
  reviewListeners.add(listener);
  return () => reviewListeners.delete(listener);
}

function notifyReviewChanged(sessionId: string): void {
  for (const listener of reviewListeners) {
    try {
      listener(sessionId);
    } catch {
      // One broken subscriber must not stop the others.
    }
  }
}

/** Agent changes of one conversation the user has not kept or undone. */
export function listSessionPendingChanges(sessionId: string): PendingFileChange[] {
  return listPendingChanges(sessionDirFor(checkpointBaseDir(), sessionId));
}

/** Keep a file's change as it is on disk now. */
export function keepSessionFileCurrent(sessionId: string, path: string): ReviewActionResult {
  const result = keepReviewFile(sessionDirFor(checkpointBaseDir(), sessionId), path);
  if (result.ok) notifyReviewChanged(sessionId);
  return result;
}

/** Keep part of a file's change: its baseline becomes `content` (null: absent). */
export function keepSessionFile(
  sessionId: string,
  path: string,
  content: string | null,
): ReviewActionResult {
  const result = setReviewBaseline(sessionDirFor(checkpointBaseDir(), sessionId), path, content);
  if (result.ok) notifyReviewChanged(sessionId);
  return result;
}

/** Undo a file's pending change: write its baseline back and announce it. */
export function undoSessionFile(sessionId: string, path: string): ReviewActionResult {
  const result = undoReviewFile(sessionDirFor(checkpointBaseDir(), sessionId), path);
  if (result.ok && result.path) {
    publishFileChanged({
      workspaceId: null,
      path: result.path,
      kind: 'change',
      source: 'revert',
    });
    notifyReviewChanged(sessionId);
  }
  return result;
}

export function registerCheckpointIpc(): void {
  ipcMain.handle('pi:checkpoint:list', (event, payload: unknown) => {
    assertHostWindow(event);
    const sessionId = (payload as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return { entries: [] };
    return { entries: listSessionCheckpoints(sessionId) };
  });

  ipcMain.handle('pi:checkpoint:revert', (event, payload: unknown) => {
    assertHostWindow(event);
    const p = payload as { sessionId?: unknown; callId?: unknown; force?: unknown } | undefined;
    if (typeof p?.sessionId !== 'string' || !p.sessionId || typeof p.callId !== 'string' || !p.callId) {
      return { ok: false, error: 'bad-request' };
    }
    return revertSessionCheckpoint(p.sessionId, p.callId, p.force === true);
  });
}
