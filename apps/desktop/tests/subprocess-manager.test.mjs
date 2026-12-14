/**
 * Host-managed child processes (protocol 12).
 *
 * The manager is the trust boundary: a plugin may only start the processes its
 * manifest declares, only from its own root or the system PATH, and disabling
 * the plugin must take every session down with it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProcessManager } from '../src/main/processes/manager.ts';

const pluginId = 'test.processes';

function manifest(processes) {
  return {
    id: pluginId,
    name: 'Processes',
    version: '0.0.0',
    apiVersion: 12,
    backend: './backend.mjs',
    contributes: { processes },
  };
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-subprocess-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  writeFileSync(
    join(root, 'server.mjs'),
    [
      "process.stdout.write('hello-世界');",
      "process.stdin.on('data', (chunk) => process.stdout.write('echo:' + chunk));",
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  const events = [];
  const pm = new ProcessManager({
    send: (_pluginId, event, data) => events.push({ event, data }),
    resolveWorkspaceRoot: async (id) => (id === '/ws' ? root : null),
  });
  t.after(() => pm.dispose());
  return { root, pm, events };
}

function waitFor(events, event, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const found = events.find((entry) => entry.event === event);
      if (found) {
        clearInterval(timer);
        resolve(found.data);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${event}`));
      }
    }, 10);
  });
}

test('only manifest-declared processes may start', async (t) => {
  const { root, pm } = fixture(t);
  const m = manifest([{ id: 'server', command: 'node', entry: 'server.mjs' }]);
  await assert.rejects(
    pm.spawn(pluginId, root, m, { processId: 'not-declared' }),
    /not declared/,
  );
});

test('a missing system executable is reported, not spawned', async (t) => {
  const { root, pm } = fixture(t);
  const m = manifest([
    { id: 'ghost', command: 'system', executable: 'piwork-no-such-binary-xyz' },
  ]);
  await assert.rejects(
    pm.spawn(pluginId, root, m, { processId: 'ghost' }),
    /process-unavailable/,
  );
  assert.equal(pm.list(pluginId).sessions.length, 0);
});

test('a node entry cannot escape the plugin root', async (t) => {
  const { root, pm } = fixture(t);
  const m = manifest([{ id: 'bad', command: 'node', entry: '../escape.mjs' }]);
  await assert.rejects(pm.spawn(pluginId, root, m, { processId: 'bad' }), /escapes/);
});

test('node processes relay stdout and die with their plugin', async (t) => {
  const { root, pm, events } = fixture(t);
  const m = manifest([{ id: 'server', command: 'node', entry: 'server.mjs' }]);

  const started = await pm.spawn(pluginId, root, m, { processId: 'server' });
  assert.ok(started.pid > 0);
  assert.equal(pm.list(pluginId).sessions.length, 1);

  // UTF-8 survives the base64 relay.
  const stdout = await waitFor(events, 'subprocess.stdout');
  assert.equal(Buffer.from(stdout.dataB64, 'base64').toString('utf8'), 'hello-世界');

  // Input reaches the child.
  pm.write(pluginId, started.sessionId, Buffer.from('ping', 'utf8').toString('base64'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const echoed = events
    .filter((entry) => entry.event === 'subprocess.stdout')
    .map((entry) => Buffer.from(entry.data.dataB64, 'base64').toString('utf8'))
    .join('');
  assert.ok(echoed.includes('echo:ping'));

  pm.killPlugin(pluginId);
  assert.equal(pm.list(pluginId).sessions.length, 0);
  const exit = await waitFor(events, 'subprocess.exit');
  assert.equal(exit.sessionId, started.sessionId);
});

test('releases the instance slot when a child exits on its own', async (t) => {
  const { root, pm, events } = fixture(t);
  writeFileSync(join(root, 'once.mjs'), "process.stdout.write('done');");
  const m = manifest([
    { id: 'once', command: 'node', entry: 'once.mjs', maxInstances: 1 },
  ]);

  await pm.spawn(pluginId, root, m, { processId: 'once' });
  await waitFor(events, 'subprocess.exit');

  // The slot is free again once the process is gone.
  const again = await pm.spawn(pluginId, root, m, { processId: 'once' });
  assert.ok(again.sessionId);
  pm.killPlugin(pluginId);
});

test('maxInstances is enforced per plugin and process', async (t) => {
  const { root, pm } = fixture(t);
  const m = manifest([
    { id: 'server', command: 'node', entry: 'server.mjs', maxInstances: 1 },
  ]);

  await pm.spawn(pluginId, root, m, { processId: 'server' });
  await assert.rejects(
    pm.spawn(pluginId, root, m, { processId: 'server' }),
    /instance limit/,
  );
  pm.killPlugin(pluginId);
});

test('write refuses unknown sessions and oversized frames', async (t) => {
  const { root, pm } = fixture(t);
  const m = manifest([{ id: 'server', command: 'node', entry: 'server.mjs' }]);
  assert.throws(() => pm.write(pluginId, 'no-such-session', ''), /unknown session/);

  const started = await pm.spawn(pluginId, root, m, { processId: 'server' });
  const huge = Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64');
  assert.throws(() => pm.write(pluginId, started.sessionId, huge), /frame too large/);
  pm.killPlugin(pluginId);
});

test('workspace cwd is resolved and unknown workspaces are refused', async (t) => {
  const { root, pm } = fixture(t);
  const m = manifest([
    { id: 'server', command: 'node', entry: 'server.mjs', cwd: 'workspace', maxInstances: 1 },
  ]);

  await assert.rejects(
    pm.spawn(pluginId, root, m, { processId: 'server' }),
    /requires a workspace/,
  );
  await assert.rejects(
    pm.spawn(pluginId, root, m, { processId: 'server', workspaceId: '/nope' }),
    /unknown workspace/,
  );
  const started = await pm.spawn(pluginId, root, m, { processId: 'server', workspaceId: '/ws' });
  assert.equal(started.command, process.execPath);
  pm.killPlugin(pluginId);
});
