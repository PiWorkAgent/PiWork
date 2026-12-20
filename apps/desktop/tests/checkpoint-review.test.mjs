/**
 * Keep/undo review state (protocol 15).
 *
 * A file the agent touched is pending while it differs from its baseline:
 * the content before the agent's FIRST edit in the conversation, or what the
 * user last kept. Keep moves the baseline, undo writes it back. Tested
 * against real snapshot directories, the same ones per-call reverts use.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { finishSnapshot, takeSnapshot } from '../src/main/checkpoints/store.ts';
import {
  keepReviewFile,
  listPendingChanges,
  setReviewBaseline,
  undoReviewFile,
} from '../src/main/checkpoints/review.ts';

function withWorkspace(run) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'pi-review-')));
  const cwd = join(base, 'ws');
  const sessionDir = join(base, 'session');
  mkdirSync(cwd, { recursive: true });
  let clock = Date.UTC(2026, 0, 1);
  /** Simulate one agent edit/write call: snapshot, write, finish. */
  const agentWrite = (callId, path, content) => {
    takeSnapshot({
      sessionDir,
      callId,
      sessionKey: 's1',
      toolName: 'edit',
      path,
      cwd,
      now: new Date((clock += 1000)),
    });
    writeFileSync(path, content);
    finishSnapshot({ sessionDir, callId, path });
  };
  try {
    return run({ cwd, sessionDir, agentWrite });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test('the baseline is the content before the first agent edit', () => {
  withWorkspace(({ cwd, sessionDir, agentWrite }) => {
    const file = join(cwd, 'a.ts');
    writeFileSync(file, 'one\n');
    agentWrite('c1', file, 'two\n');
    agentWrite('c2', file, 'three\n');

    const pending = listPendingChanges(sessionDir);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].path, file);
    assert.equal(pending[0].baseline, 'one\n');
    assert.equal(pending[0].current, 'three\n');
  });
});

test('a file edited back to its baseline is no longer pending', () => {
  withWorkspace(({ cwd, sessionDir, agentWrite }) => {
    const file = join(cwd, 'a.ts');
    writeFileSync(file, 'one\n');
    agentWrite('c1', file, 'two\n');
    writeFileSync(file, 'one\n');
    assert.deepEqual(listPendingChanges(sessionDir), []);
  });
});

test('keep moves the baseline; a later agent edit is pending again', () => {
  withWorkspace(({ cwd, sessionDir, agentWrite }) => {
    const file = join(cwd, 'a.ts');
    writeFileSync(file, 'one\n');
    agentWrite('c1', file, 'two\n');

    assert.equal(setReviewBaseline(sessionDir, file, 'two\n').ok, true);
    assert.deepEqual(listPendingChanges(sessionDir), []);

    agentWrite('c2', file, 'three\n');
    const pending = listPendingChanges(sessionDir);
    assert.equal(pending[0].baseline, 'two\n');
    assert.equal(pending[0].current, 'three\n');

    // A partial keep: the baseline becomes the merged text, not the file.
    setReviewBaseline(sessionDir, file, 'two-and-a-half\n');
    assert.equal(listPendingChanges(sessionDir)[0].baseline, 'two-and-a-half\n');
  });
});

test('undo writes the baseline back, and deletes a file the agent created', () => {
  withWorkspace(({ cwd, sessionDir, agentWrite }) => {
    const edited = join(cwd, 'a.ts');
    const created = join(cwd, 'new', 'b.ts');
    writeFileSync(edited, 'one\n');
    agentWrite('c1', edited, 'two\n');
    mkdirSync(join(cwd, 'new'));
    agentWrite('c2', created, 'fresh\n');

    const pending = listPendingChanges(sessionDir);
    assert.deepEqual(
      pending.map((p) => [p.path, p.baseline, p.current]),
      [
        [edited, 'one\n', 'two\n'],
        [created, null, 'fresh\n'],
      ],
    );

    assert.equal(undoReviewFile(sessionDir, edited).ok, true);
    assert.equal(readFileSync(edited, 'utf8'), 'one\n');
    assert.equal(undoReviewFile(sessionDir, created).ok, true);
    assert.equal(existsSync(created), false);
    assert.deepEqual(listPendingChanges(sessionDir), []);
  });
});

test('only files the agent touched can be kept or undone', () => {
  withWorkspace(({ cwd, sessionDir }) => {
    const other = join(cwd, 'other.ts');
    writeFileSync(other, 'x\n');
    assert.deepEqual(setReviewBaseline(sessionDir, other, ''), { ok: false, error: 'not-tracked' });
    assert.deepEqual(undoReviewFile(sessionDir, other), { ok: false, error: 'not-tracked' });
    assert.equal(readFileSync(other, 'utf8'), 'x\n');
  });
});

test('binary files are listed without their contents', () => {
  withWorkspace(({ cwd, sessionDir, agentWrite }) => {
    const file = join(cwd, 'a.bin');
    writeFileSync(file, Buffer.from([1, 2, 3]));
    agentWrite('c1', file, Buffer.from([1, 0, 3]));
    const [entry] = listPendingChanges(sessionDir);
    assert.equal(entry.omitted, 'binary');
    assert.equal(entry.baseline, null);
    assert.equal(entry.current, null);

    // Keeping takes the bytes on disk, so binary files can be kept too.
    assert.equal(keepReviewFile(sessionDir, file).ok, true);
    assert.deepEqual(listPendingChanges(sessionDir), []);
    agentWrite('c2', file, Buffer.from([9, 0, 9]));
    assert.equal(undoReviewFile(sessionDir, file).ok, true);
    assert.deepEqual([...readFileSync(file)], [1, 0, 3]);
  });
});

test('keeping a file the agent deleted accepts its absence', () => {
  withWorkspace(({ cwd, sessionDir, agentWrite }) => {
    const file = join(cwd, 'a.ts');
    writeFileSync(file, 'one\n');
    agentWrite('c1', file, 'two\n');
    rmSync(file);
    assert.equal(listPendingChanges(sessionDir)[0].current, null);
    assert.equal(keepReviewFile(sessionDir, file).ok, true);
    assert.deepEqual(listPendingChanges(sessionDir), []);
  });
});
