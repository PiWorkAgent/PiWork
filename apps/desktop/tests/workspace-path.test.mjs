/**
 * The `workspace.file.*` trust boundary (protocol 11): a plugin may read and
 * write inside its workspace, never outside it — lexically (`..`) or through a
 * symlinked ancestor.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  assertInsideWorkspace,
  isWithin,
  resolveWorkspacePath,
} from '../src/main/files/path-utils.ts';
import {
  MIN_SUPPORTED_API_VERSION,
  PLUGIN_PROTOCOL_VERSION,
} from '../../../packages/types/src/plugin/manifest.ts';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-workspace-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const ws = join(root, 'ws');
  const outside = join(root, 'outside');
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  symlinkSync(outside, join(ws, 'escape'));
  return { root, ws, outside };
}

test('isWithin understands both separators and the prefix trap', () => {
  assert.equal(isWithin('/ws/a.ts', '/ws'), true);
  assert.equal(isWithin('/ws', '/ws'), true);
  assert.equal(isWithin('/ws-evil/a.ts', '/ws'), false);
  assert.equal(isWithin('/other/a.ts', '/ws'), false);
});

test('relative paths resolve against the workspace', () => {
  // Build the expected value with the platform's own path rules: on Windows
  // `/ws` resolves onto the current drive and uses backslashes.
  assert.equal(resolveWorkspacePath('/ws', 'src/a.ts'), resolve('/ws', 'src/a.ts'));
  assert.equal(resolveWorkspacePath('/ws', '/abs/a.ts'), resolve('/abs/a.ts'));
});

test('inside paths pass, including files that do not exist yet', (t) => {
  const { ws } = fixture(t);
  assert.equal(assertInsideWorkspace(ws, 'src/a.ts'), join(ws, 'src/a.ts'));
  assert.equal(assertInsideWorkspace(ws, join(ws, 'b.ts')), join(ws, 'b.ts'));
});

test('lexical escapes are refused', (t) => {
  const { ws } = fixture(t);
  assert.throws(() => assertInsideWorkspace(ws, '../outside/secret.txt'), /escapes/);
  assert.throws(() => assertInsideWorkspace(ws, '/etc/passwd'), /escapes/);
  assert.throws(() => assertInsideWorkspace(ws, '.'), /escapes/);
});

test('a symlinked ancestor cannot escape the workspace', (t) => {
  const { ws } = fixture(t);
  assert.throws(() => assertInsideWorkspace(ws, 'escape/secret.txt'), /symlink/);
});

test('the protocol advertises editors and workspace files at version 11 or later', () => {
  // 11 introduced editors + workspace.file.*; 12 added contributes.processes
  // and subprocess.*. The floor stays at 3 so old plugins keep loading.
  assert.ok(PLUGIN_PROTOCOL_VERSION >= 11);
  assert.equal(MIN_SUPPORTED_API_VERSION, 3);
});
