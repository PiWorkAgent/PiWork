/**
 * Pre-edit snapshots must make "revert this edit" safe.
 *
 * The rules pinned here:
 *   - reverting restores the bytes from before the call
 *   - a revert refuses to clobber changes made AFTER the call (unless forced)
 *   - reverting a newly created file deletes it
 *   - paths outside the workspace are never snapshotted
 *   - oversized files are recorded as skipped, not silently unrevertable
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  finishSnapshot,
  listCheckpoints,
  revertCheckpoint,
  sessionDirFor,
  takeSnapshot,
} from '../src/main/checkpoints/store.ts';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-checkpoints-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const sessionDir = sessionDirFor(join(root, 'checkpoints'), 'session-1');
  return { root, cwd, sessionDir };
}

function snapshot(sessionDir, cwd, callId, path) {
  return takeSnapshot({
    sessionDir,
    callId,
    sessionKey: 'session-1',
    toolName: 'edit',
    path,
    cwd,
  });
}

test('revert restores the pre-edit bytes', (t) => {
  const { cwd, sessionDir } = fixture(t);
  const file = join(cwd, 'a.ts');
  writeFileSync(file, 'old');

  const meta = snapshot(sessionDir, cwd, 'c1', file);
  assert.equal(meta?.existed, true);

  writeFileSync(file, 'new');
  finishSnapshot({ sessionDir, callId: 'c1', path: file });

  const result = revertCheckpoint({ sessionDir, callId: 'c1' });
  assert.equal(result.ok, true);
  assert.equal(readFileSync(file, 'utf-8'), 'old');

  const [entry] = listCheckpoints(sessionDir);
  assert.equal(entry.callId, 'c1');
  assert.equal(entry.reverted, true);
  assert.equal(entry.existed, true);
});

test('a later change is a conflict unless forced', (t) => {
  const { cwd, sessionDir } = fixture(t);
  const file = join(cwd, 'a.ts');
  writeFileSync(file, 'base');

  snapshot(sessionDir, cwd, 'c1', file);
  writeFileSync(file, 'agent');
  finishSnapshot({ sessionDir, callId: 'c1', path: file });
  writeFileSync(file, 'user');

  const conflicted = revertCheckpoint({ sessionDir, callId: 'c1' });
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.conflict, true);
  assert.equal(readFileSync(file, 'utf-8'), 'user');

  const forced = revertCheckpoint({ sessionDir, callId: 'c1', force: true });
  assert.equal(forced.ok, true);
  assert.equal(readFileSync(file, 'utf-8'), 'base');
});

test('reverting a file the tool created deletes it', (t) => {
  const { cwd, sessionDir } = fixture(t);
  const file = join(cwd, 'new.ts');

  const meta = snapshot(sessionDir, cwd, 'c1', file);
  assert.equal(meta?.existed, false);

  writeFileSync(file, 'created by the agent');
  finishSnapshot({ sessionDir, callId: 'c1', path: file });

  const result = revertCheckpoint({ sessionDir, callId: 'c1' });
  assert.equal(result.ok, true);
  assert.equal(existsSync(file), false);
});

test('paths outside the workspace are not snapshotted', (t) => {
  const { root, cwd, sessionDir } = fixture(t);
  const outside = join(root, 'elsewhere.ts');
  writeFileSync(outside, 'secret');

  assert.equal(snapshot(sessionDir, cwd, 'c1', outside), null);
  assert.deepEqual(listCheckpoints(sessionDir), []);
});

test('oversized files are recorded as skipped', (t) => {
  const { cwd, sessionDir } = fixture(t);
  const file = join(cwd, 'huge.log');
  writeFileSync(file, 'x'.repeat(9 * 1024 * 1024));

  const meta = snapshot(sessionDir, cwd, 'c1', file);
  assert.equal(meta?.skipped, 'too-large');
  assert.equal(revertCheckpoint({ sessionDir, callId: 'c1' }).error, 'snapshot-unavailable');
});
