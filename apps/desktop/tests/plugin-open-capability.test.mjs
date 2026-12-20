/**
 * Protocol 15 capabilities: `workspace.file.open` and `changes.show` let the
 * editor and the 改动 panel live in separate plugins and still link to each
 * other. Neither needs a permission, but a file open stays inside the
 * workspace — a plugin must not pop arbitrary paths in front of the user.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CapabilityHub } from '../src/main/plugins/capability-hub.ts';

const PLUGIN = 'com.pi.changes';

async function withHub(run) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'pi-open-cap-')));
  const root = join(base, 'ws');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.ts'), 'export {};\n');
  writeFileSync(join(base, 'secret.txt'), 'nope\n');
  const events = [];
  const hub = new CapabilityHub({
    registry: {
      get: (id) => ({
        manifest: { id, name: 'Changes', version: '1.0.0', apiVersion: 15, permissions: [] },
      }),
      getDataDir: () => join(base, 'data'),
    },
    emitEvent: (event) => events.push(event),
    resolveWorkspaceRoot: (id) => (id === 'w1' ? root : null),
  });
  try {
    return await run({ base, root, hub, events });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test('workspace.file.open routes a workspace file to the renderer', async () => {
  await withHub(async ({ root, hub, events }) => {
    const res = await hub.dispatch(PLUGIN, 'workspace.file.open', {
      workspaceId: 'w1',
      path: join(root, 'src', 'a.ts'),
      line: 12.7,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(events, [
      { type: 'file-open', pluginId: PLUGIN, path: join(root, 'src', 'a.ts'), line: 12 },
    ]);

    // A relative path resolves against the workspace root; no line, no field.
    events.length = 0;
    await hub.dispatch(PLUGIN, 'workspace.file.open', { workspaceId: 'w1', path: 'src/a.ts' });
    assert.deepEqual(events, [
      { type: 'file-open', pluginId: PLUGIN, path: join(root, 'src', 'a.ts') },
    ]);
  });
});

test('workspace.file.open refuses paths outside the workspace', async () => {
  await withHub(async ({ base, root, hub, events }) => {
    await assert.rejects(
      hub.dispatch(PLUGIN, 'workspace.file.open', {
        workspaceId: 'w1',
        path: join(base, 'secret.txt'),
      }),
      /escapes the workspace/,
    );
    symlinkSync(join(base, 'secret.txt'), join(root, 'link.txt'));
    await assert.rejects(
      hub.dispatch(PLUGIN, 'workspace.file.open', { workspaceId: 'w1', path: 'link.txt' }),
      /symlink escapes the workspace/,
    );
    await assert.rejects(
      hub.dispatch(PLUGIN, 'workspace.file.open', { workspaceId: 'nope', path: 'src/a.ts' }),
      /unknown workspace/,
    );
    assert.deepEqual(events, []);
  });
});

test('changes.show asks the renderer for the 改动 panel', async () => {
  await withHub(async ({ hub, events }) => {
    await hub.dispatch('com.pi.editor', 'changes.show', {});
    await hub.dispatch('com.pi.editor', 'changes.show', { file: '/w/src/a.ts' });
    assert.deepEqual(events, [
      { type: 'changes-open', pluginId: 'com.pi.editor' },
      { type: 'changes-open', pluginId: 'com.pi.editor', file: '/w/src/a.ts' },
    ]);
  });
});
