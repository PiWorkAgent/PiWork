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
import { listWorkspaceDir } from '../src/main/files/workspace-io.ts';
import { serveWorkspacePath } from '../src/main/plugins/protocol.ts';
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

test('workspace.dir.list lists one folder, folders first, and stays inside', (t) => {
  const { ws } = fixture(t);
  mkdirSync(join(ws, 'src'));
  mkdirSync(join(ws, '.git'));
  writeFileSync(join(ws, 'b.ts'), '');
  writeFileSync(join(ws, 'a10.ts'), '');
  writeFileSync(join(ws, 'a9.ts'), '');
  writeFileSync(join(ws, 'src', 'main.ts'), '');
  symlinkSync(join(ws, 'src'), join(ws, 'linked'));

  const top = listWorkspaceDir(ws, { workspaceId: ws });
  assert.equal(top.path, resolve(ws));
  assert.equal(top.truncated, false);
  // `.git` is hidden; the escaping link is dropped, the inner one is a folder.
  assert.deepEqual(
    top.entries.map((entry) => `${entry.kind}:${entry.name}`),
    ['dir:linked', 'dir:src', 'file:a9.ts', 'file:a10.ts', 'file:b.ts'],
  );
  assert.deepEqual(
    listWorkspaceDir(ws, { workspaceId: ws, path: 'src' }).entries.map((entry) => entry.path),
    [join(ws, 'src', 'main.ts')],
  );
  assert.equal(listWorkspaceDir(ws, { workspaceId: ws, path: ws }).path, resolve(ws));
  assert.throws(() => listWorkspaceDir(ws, { workspaceId: ws, path: '..' }), /escapes/);
  assert.throws(() => listWorkspaceDir(ws, { workspaceId: ws, path: 'escape' }), /symlink/);
  assert.throws(() => listWorkspaceDir(ws, { workspaceId: ws, path: 'b.ts' }), /not a directory/);
});

test('pi-plugin://<id>/__ws/ serves workspace files by path, confined and sandboxed', async (t) => {
  const { ws } = fixture(t);
  mkdirSync(join(ws, 'site'));
  writeFileSync(join(ws, 'site', 'index.html'), '<p>hi</p>');
  writeFileSync(join(ws, 'site', 'app.css'), 'p{}');
  const plugins = {
    'com.pi.editor': { manifest: { permissions: ['workspace.files'] } },
    'com.other': { manifest: { permissions: [] } },
  };
  const registry = { get: (id) => plugins[id] };
  const resolveRoot = async (id) => (id === ws ? ws : null);
  const get = (host, rest) =>
    serveWorkspacePath(registry, resolveRoot, new URL(`pi-plugin://${host}/__ws/${encodeURIComponent(ws)}/${rest}`));

  const css = await get('com.pi.editor', 'site/app.css');
  assert.equal(css.status, 200);
  assert.equal(await css.text(), 'p{}');
  assert.match(css.headers.get('content-type'), /text\/css/);

  // The user's HTML never runs with the plugin page's origin.
  const html = await get('com.pi.editor', 'site/index.html');
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-security-policy'), /^sandbox /);

  assert.equal((await get('com.other', 'site/app.css')).status, 403);
  assert.equal((await get('com.pi.editor', 'site/missing.css')).status, 404);
  assert.equal((await get('com.pi.editor', 'escape/secret.txt')).status, 403);
  // The URL parser may fold an encoded `..` before we see it; either way it is refused.
  assert.ok((await get('com.pi.editor', '%2E%2E/outside/secret.txt')).status >= 400);
  assert.equal((await get('com.pi.editor', `${encodeURIComponent('../outside/secret.txt')}`)).status, 403);
  const unknown = await serveWorkspacePath(
    registry,
    resolveRoot,
    new URL(`pi-plugin://com.pi.editor/__ws/${encodeURIComponent('/elsewhere')}/a.css`),
  );
  assert.equal(unknown.status, 404);
});

test('the protocol advertises editors and workspace files at version 11 or later', () => {
  // 11 introduced editors + workspace.file.*; 12 added contributes.processes
  // and subprocess.*. The floor stays at 3 so old plugins keep loading.
  assert.ok(PLUGIN_PROTOCOL_VERSION >= 11);
  assert.equal(MIN_SUPPORTED_API_VERSION, 3);
});
