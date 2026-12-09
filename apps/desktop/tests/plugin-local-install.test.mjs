/**
 * Local plugin package import.
 *
 * The marketplace path fetches a zip and checks it against the catalog's
 * sha256; a local import has no catalog, so the package's own manifest is the
 * only description there is — and the only thing standing between an arbitrary
 * zip and the plugins root. What is tested here is the reading of that
 * manifest in place and the identity/protocol checks that refuse a bad one
 * before anything is written.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import { PluginMarketplace, readManifestFromZip, validateManifestForHost } from '../src/main/plugins/marketplace.ts';
import { PluginRegistry } from '../src/main/plugins/registry.ts';

const MANIFEST = { id: 'com.pi.demo', name: 'Demo', version: '1.2.3' };

/** Build a package in memory; entries are added as given. */
function zipWith(files) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.from(content));
  }
  return zip.toBuffer();
}

function manifestZip(overrides = {}) {
  return zipWith({
    'manifest.json': JSON.stringify({ ...MANIFEST, ...overrides }),
    'dist/main.js': 'export {}',
  });
}

/** A temp agent dir with a real package on disk. */
async function withPackage(bytes, run) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-local-install-'));
  try {
    const file = join(dir, 'demo-1.2.3.zip');
    writeFileSync(file, bytes);
    return await run({
      dir,
      file,
      marketplace: new PluginMarketplace(new PluginRegistry({ agentDir: dir, appVersion: '0.4.10' })),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a package manifest is read in place, at the root or under one wrapper dir', () => {
  const flat = readManifestFromZip(manifestZip());
  assert.equal(flat.root, '');
  assert.equal(flat.manifest.id, MANIFEST.id);

  const wrapped = readManifestFromZip(zipWith({ 'demo/manifest.json': JSON.stringify(MANIFEST) }));
  assert.equal(wrapped.root, 'demo');
  assert.equal(wrapped.manifest.version, MANIFEST.version);

  // Finder adds a __MACOSX sidecar; it is not a second plugin root.
  const withSidecar = readManifestFromZip(
    zipWith({
      'manifest.json': JSON.stringify(MANIFEST),
      '__MACOSX/manifest.json': '{}',
    }),
  );
  assert.equal(withSidecar.root, '');
});

test('a package without exactly one manifest is refused', () => {
  assert.throws(() => readManifestFromZip(zipWith({ 'readme.md': 'hi' })), /没有 manifest\.json/);
  assert.throws(
    () =>
      readManifestFromZip(
        zipWith({
          'manifest.json': JSON.stringify(MANIFEST),
          'demo/manifest.json': JSON.stringify(MANIFEST),
        }),
      ),
    /多个 manifest\.json/,
  );
  assert.throws(() => readManifestFromZip(zipWith({ 'manifest.json': '{not json' })), /不是合法的 JSON/);
});

test('identity is path-safe and protocol/engine ranges are enforced', () => {
  assert.doesNotThrow(() => validateManifestForHost(MANIFEST, '0.4.10'));
  // The id becomes a directory name in the plugins root.
  assert.throws(() => validateManifestForHost({ ...MANIFEST, id: '../../evil' }, '0.4.10'), /id 不合法/);
  assert.throws(() => validateManifestForHost({ ...MANIFEST, version: '../1.2.3' }, '0.4.10'), /version 不合法/);
  assert.throws(
    () => validateManifestForHost({ ...MANIFEST, apiVersion: 999 }, '0.4.10'),
    /targets protocol 999/,
  );
  assert.throws(
    () => validateManifestForHost({ ...MANIFEST, engines: { 'pi-desktop': '^99.0.0' } }, '0.4.10'),
    /requires pi-desktop/,
  );
});

test('inspect describes the package without installing anything', async () => {
  const bytes = zipWith({
    'manifest.json': JSON.stringify({ ...MANIFEST, permissions: ['storage', 'storage', 'notify'] }),
    'dist/main.js': 'export {}',
  });
  await withPackage(bytes, ({ file, marketplace }) => {
    const info = marketplace.inspectLocalPackage(file);
    assert.equal(info.id, MANIFEST.id);
    assert.equal(info.name, MANIFEST.name);
    assert.equal(info.version, MANIFEST.version);
    // Consent shows each permission once; the manifest repeated `storage`.
    assert.deepEqual(info.permissions, ['storage', 'notify']);
    assert.equal(info.installedVersion, null);
  });
});

test('a package referencing a backend that is not in it is refused', async () => {
  const bytes = zipWith({
    'manifest.json': JSON.stringify({ ...MANIFEST, backend: 'dist/missing.js' }),
    'dist/main.js': 'export {}',
  });
  await withPackage(bytes, ({ file, marketplace }) => {
    assert.throws(() => marketplace.inspectLocalPackage(file), /不在包里/);
  });
});

test('staging extracts to a fresh directory and returns the manifest', async () => {
  await withPackage(manifestZip(), async ({ dir, file, marketplace }) => {
    const { stagedDir, manifest } = await marketplace.stageInstallLocal(file);
    assert.equal(manifest.id, MANIFEST.id);
    assert.ok(stagedDir.startsWith(join(dir, 'plugins', '.staging')));
    assert.ok(existsSync(join(stagedDir, 'manifest.json')));
    assert.ok(existsSync(join(stagedDir, 'dist', 'main.js')));
  });
});

test('a non-zip or missing path is refused with a message the UI can show', async () => {
  await withPackage(manifestZip(), ({ dir, marketplace }) => {
    assert.throws(() => marketplace.inspectLocalPackage(join(dir, 'nope.zip')), /找不到插件包/);
    assert.throws(() => marketplace.inspectLocalPackage(dir), /请选择 \.zip 插件包/);
    const txt = join(dir, 'plugin.txt');
    writeFileSync(txt, 'hi');
    assert.throws(() => marketplace.inspectLocalPackage(txt), /只支持 \.zip/);
  });
});
