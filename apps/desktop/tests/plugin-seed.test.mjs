/**
 * First-party plugin seeding.
 *
 * The installer ships the first-party plugins as directories under
 * `<resources>/plugin-seed/<id>` and main copies each into the USER plugins
 * root on launch. The copy must behave like a market install:
 *
 *   - it happens once — an existing directory is the user's copy, at whatever
 *     version their updates left it;
 *   - it respects a deliberate uninstall — `_state.json#uninstalled` wins over
 *     the seed, and only 恢复默认插件 clears it;
 *   - it records the seeded version for display/debugging.
 *
 * None of this is visible on screen until something goes wrong, so it is
 * tested against real directories.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PluginRegistry } from '../src/main/plugins/registry.ts';
import { listBundledSeeds, seedCandidates, seedBundledPlugins } from '../src/main/plugins/seed.ts';

const EDITOR_ID = 'com.pi.editor';

function withDirs(run) {
  const root = mkdtempSync(join(tmpdir(), 'pi-seed-'));
  const agentDir = join(root, 'agent');
  const seedRoot = join(root, 'seed');
  mkdirSync(agentDir, { recursive: true });
  try {
    return run({
      root,
      agentDir,
      seedRoot,
      registry: new PluginRegistry({ agentDir, appVersion: '1.0.0' }),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** A minimal seed plugin: manifest, backend and one UI file. */
function writeSeed(seedRoot, { id = EDITOR_ID, version = '0.3.0' } = {}) {
  const dir = join(seedRoot, id);
  mkdirSync(join(dir, 'dist'), { recursive: true });
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: 'Editor',
      version,
      engines: { 'pi-desktop': '>=0.4.0' },
      contributes: {
        panels: [
          {
            id: 'editor',
            title: 'Editor',
            entry: 'ui/index.html',
            region: 'right',
            scope: 'global',
            multiInstance: true,
          },
        ],
        editors: [{ id: 'code', panel: 'editor', match: ['*'] }],
      },
    }),
  );
  writeFileSync(join(dir, 'dist', 'backend.mjs'), 'export {};\n');
  mkdirSync(join(dir, 'ui'), { recursive: true });
  writeFileSync(join(dir, 'ui', 'index.html'), '<html></html>');
  return dir;
}

test('a missing plugin is seeded, recorded and then left alone', () => {
  withDirs(({ seedRoot, registry }) => {
    writeSeed(seedRoot, { version: '0.3.0' });

    const first = seedBundledPlugins(registry, seedRoot);
    assert.deepEqual(first.seeded, [EDITOR_ID]);
    assert.deepEqual(first.skipped, []);
    assert.ok(existsSync(join(registry.pluginsRoot, EDITOR_ID, 'manifest.json')));
    assert.equal(registry.seededVersion(EDITOR_ID), '0.3.0');

    const saved = JSON.parse(readFileSync(join(registry.pluginsRoot, '_state.json'), 'utf8'));
    assert.equal(saved.seeded[EDITOR_ID], '0.3.0');

    // The seed ships a newer version now, but the user's copy is not ours to
    // overwrite — market updates own that directory after the first launch.
    writeSeed(seedRoot, { version: '0.9.9' });
    const second = seedBundledPlugins(registry, seedRoot);
    assert.deepEqual(second.seeded, []);
    assert.deepEqual(second.skipped, [{ id: EDITOR_ID, reason: 'installed' }]);
    const manifest = JSON.parse(
      readFileSync(join(registry.pluginsRoot, EDITOR_ID, 'manifest.json'), 'utf8'),
    );
    assert.equal(manifest.version, '0.3.0');
  });
});

test('an uninstalled plugin is not resurrected by the next launch', () => {
  withDirs(({ seedRoot, registry }) => {
    writeSeed(seedRoot);
    seedBundledPlugins(registry, seedRoot);

    registry.markUninstalled(EDITOR_ID, '0.3.0');
    rmSync(join(registry.pluginsRoot, EDITOR_ID), { recursive: true, force: true });

    const outcome = seedBundledPlugins(registry, seedRoot);
    assert.deepEqual(outcome.seeded, []);
    assert.deepEqual(outcome.skipped, [{ id: EDITOR_ID, reason: 'uninstalled' }]);
    assert.equal(existsSync(join(registry.pluginsRoot, EDITOR_ID)), false);

    // 恢复默认插件 clears the record, then the same function seeds it.
    registry.clearUninstalled(EDITOR_ID);
    const restored = seedBundledPlugins(registry, seedRoot);
    assert.deepEqual(restored.seeded, [EDITOR_ID]);
    assert.ok(existsSync(join(registry.pluginsRoot, EDITOR_ID, 'manifest.json')));
  });
});

test('seeding runs before the first scan, so it reads state from disk', () => {
  withDirs(({ seedRoot, agentDir }) => {
    writeSeed(seedRoot);
    // A fresh process: nothing has called scan() yet, and `_state.json` already
    // records both a preference and a deliberate uninstall.
    mkdirSync(join(agentDir, 'plugins'), { recursive: true });
    writeFileSync(
      join(agentDir, 'plugins', '_state.json'),
      JSON.stringify({ uninstalled: { [EDITOR_ID]: { version: '0.2.0' } } }),
    );

    const registry = new PluginRegistry({ agentDir, appVersion: '1.0.0' });
    const outcome = seedBundledPlugins(registry, seedRoot);
    assert.deepEqual(outcome.seeded, []);
    assert.deepEqual(outcome.skipped, [{ id: EDITOR_ID, reason: 'uninstalled' }]);
  });
});

test('the seeded directory scans as a registered plugin', () => {
  withDirs(({ seedRoot, registry }) => {
    writeSeed(seedRoot);
    seedBundledPlugins(registry, seedRoot);

    registry.scan();
    const plugin = registry.get(EDITOR_ID);
    assert.equal(plugin.state, 'registered');
    assert.equal(plugin.source, 'user');
    assert.deepEqual(plugin.manifest.contributes.editors, [
      { id: 'code', panel: 'editor', match: ['*'] },
    ]);
  });
});

test('a single-plugin root and a directory of plugins both work', () => {
  withDirs(({ root, agentDir, seedRoot, registry }) => {
    writeSeed(seedRoot);
    assert.deepEqual(seedCandidates(seedRoot), [join(seedRoot, EDITOR_ID)]);
    assert.deepEqual(
      listBundledSeeds(seedRoot).map((s) => [s.id, s.version]),
      [[EDITOR_ID, '0.3.0']],
    );

    // A flat seed root (manifest at the top) is a single-plugin dev override.
    const flat = join(root, 'flat');
    mkdirSync(join(flat, 'dist'), { recursive: true });
    writeFileSync(
      join(flat, 'manifest.json'),
      JSON.stringify({ id: EDITOR_ID, name: 'Editor', version: '0.4.0' }),
    );
    assert.deepEqual(seedCandidates(flat), [flat]);
    assert.deepEqual(
      listBundledSeeds(flat).map((s) => s.version),
      ['0.4.0'],
    );

    // `only` keeps the run to one plugin when several are bundled.
    writeSeed(seedRoot, { id: 'com.pi.files', version: '1.0.0' });
    const outcome = seedBundledPlugins(registry, seedRoot, { only: 'com.pi.files' });
    assert.deepEqual(outcome.seeded, ['com.pi.files']);
    assert.equal(registry.seededVersion(EDITOR_ID), undefined);
    assert.ok(existsSync(join(agentDir, 'plugins', 'com.pi.files', 'manifest.json')));
  });
});

test('an unsafe seed manifest is skipped, not copied', () => {
  withDirs(({ seedRoot, registry }) => {
    const dir = join(seedRoot, 'evil');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ id: '../etc', version: '1.0.0' }));

    const outcome = seedBundledPlugins(registry, seedRoot);
    assert.deepEqual(outcome.seeded, []);
    assert.equal(outcome.skipped[0].reason, 'invalid');
    assert.equal(existsSync(join(registry.pluginsRoot, '..', 'etc')), false);
    assert.equal(existsSync(join(registry.pluginsRoot, 'evil')), false);
  });
});

test('no seed root means no work and no error', () => {
  withDirs(({ registry }) => {
    assert.deepEqual(listBundledSeeds(null), []);
    assert.deepEqual(seedBundledPlugins(registry, null), { seeded: [], skipped: [] });
  });
});
