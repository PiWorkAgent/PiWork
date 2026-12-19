/**
 * Plugin market: where the catalog comes from and when an installed plugin
 * counts as updatable.
 *
 * The install path itself (download → sha256 → extract → validate → atomic
 * replace) is exercised through the plugin center and the registry tooling;
 * what is tested here is the part that is silently wrong: resolving a
 * release's relative asset names, and comparing versions when a catalog can
 * be older than the installed copy.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dirname, join, resolve } from 'node:path';
import { net } from 'electron';
import { comparePluginVersions } from '@pi/types';
import { downloadUrls } from '../src/main/network/download-source.ts';
import {
  DEFAULT_REGISTRY_URL,
  PluginMarketplace,
  isRetryableNetworkError,
  resolveEntryUrl,
  undeclaredPermissions,
} from '../src/main/plugins/marketplace.ts';
import { shouldAutoRollback } from '../src/main/plugins/install-policy.ts';
import { isSafePluginId, isSafePluginVersion } from '../src/main/plugins/registry.ts';

test('catalog id/version cannot escape the staging directory', () => {
  // These become `<id>-<version>` under `.staging` before the zip's manifest
  // is trusted, so the catalog index itself is the trust boundary.
  assert.equal(isSafePluginId('com.pi.files'), true);
  assert.equal(isSafePluginId('../../evil'), false);
  assert.equal(isSafePluginId('a/b'), false);
  assert.equal(isSafePluginId('..'), false);
  assert.equal(isSafePluginId(''), false);

  assert.equal(isSafePluginVersion('0.6.0'), true);
  assert.equal(isSafePluginVersion('1.0.0-beta.1+build'), true);
  assert.equal(isSafePluginVersion('../0.1'), false);
  assert.equal(isSafePluginVersion('0.1/0.2'), false);
  assert.equal(isSafePluginVersion('0..1'), false);
});

test('the default registry is the latest release index of the plugins repo', () => {
  assert.match(DEFAULT_REGISTRY_URL, /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/latest\/download\/index\.json$/);
});

test('switching sources bypasses the cached catalog and a failure never retries on GitHub', async (t) => {
  const assetUrl = 'https://github.com/PiWorkAgent/PiWork-Plugin-Files/releases/download/v1/files.zip';
  const gitcodeIndex = 'https://gitcode.com/PiWorkAgent/PiWork-Registry/releases/download/channel/index.json';
  const gitcodeAsset = 'https://gitcode.com/PiWorkAgent/PiWork-Plugin-Files/releases/download/v1/files.zip';
  const entry = { id: 'com.pi.files', version: '1.0.0', url: assetUrl };
  const attempted = [];
  let gitcodeAvailable = false;
  t.mock.method(net, 'fetch', async (url) => {
    attempted.push(url);
    if (url === DEFAULT_REGISTRY_URL || (gitcodeAvailable && url === gitcodeIndex)) {
      return Response.json({ plugins: [entry] });
    }
    return new Response(null, { status: 503 });
  });
  const settings = { mode: 'github', mirror: '' };
  const market = new PluginMarketplace({ loadState() {} }, {
    resolveUrls: (url) => downloadUrls(url, settings),
  });

  await market.catalog();
  await market.catalog(); // same source still uses the cache
  assert.deepEqual(attempted, [DEFAULT_REGISTRY_URL]);

  settings.mode = 'gitcode';
  await assert.rejects(market.catalog(), /HTTP 503/);
  assert.deepEqual(attempted, [DEFAULT_REGISTRY_URL, gitcodeIndex]);

  gitcodeAvailable = true;
  const [mirroredEntry] = await market.catalog();
  assert.equal(market.activeRegistryUrl, gitcodeIndex);
  assert.equal(mirroredEntry.url, assetUrl);
  await assert.rejects(market.stageInstall(mirroredEntry), /HTTP 503/);
  assert.deepEqual(attempted, [DEFAULT_REGISTRY_URL, gitcodeIndex, gitcodeIndex, gitcodeAsset]);
});

test('relative catalog entries resolve beside the index they came from', () => {
  const index = 'https://github.com/owner/plugins/releases/latest/download/index.json';
  assert.equal(
    resolveEntryUrl(index, 'com.pi.files-0.6.0.zip'),
    'https://github.com/owner/plugins/releases/latest/download/com.pi.files-0.6.0.zip',
  );
  assert.equal(
    resolveEntryUrl(index, './com.pi.files-0.6.0.zip'),
    'https://github.com/owner/plugins/releases/latest/download/com.pi.files-0.6.0.zip',
  );
});

test('absolute URLs and paths pass through untouched', () => {
  // Build the paths with `path`, not literals: `/opt/...` is not absolute on
  // Windows, so the assertion would exercise the join branch instead.
  const index = resolve('/home/me/market/index.json');
  const outside = resolve('/opt/zips/a.zip');
  assert.equal(resolveEntryUrl(index, outside), outside);
  assert.equal(
    resolveEntryUrl(index, 'https://cdn.example.com/a.zip'),
    'https://cdn.example.com/a.zip',
  );
  assert.equal(resolveEntryUrl(index, 'a.zip'), join(dirname(index), 'a.zip'));
});

test('versions order like semver, not like strings', () => {
  assert.equal(comparePluginVersions('0.10.0', '0.9.0'), 1);
  assert.equal(comparePluginVersions('0.9.0', '0.10.0'), -1);
  assert.equal(comparePluginVersions('1.0.0', '1.0.0'), 0);
  // Stamped dev builds sort below the release they are built from.
  assert.equal(comparePluginVersions('0.9.31-dev.20261119', '0.9.31'), -1);
  // Unparseable versions never read as an update.
  assert.equal(comparePluginVersions('nightly', '0.9.0'), 0);
});

test('a package may not declare permissions the catalog left out', () => {
  // The normal case: entry generated from the same manifest.
  assert.deepEqual(undeclaredPermissions(['network', 'storage'], ['network', 'storage']), []);
  // Under-reported catalog: the package asks for more than the user saw.
  assert.deepEqual(undeclaredPermissions(['network'], ['network', 'filesystem']), ['filesystem']);
  // No catalog permissions at all is the worst case, not a free pass.
  assert.deepEqual(undeclaredPermissions(undefined, ['network', 'filesystem']), [
    'filesystem',
    'network',
  ]);
  // Over-reporting in the catalog is harmless: the user consents to more.
  assert.deepEqual(undeclaredPermissions(['network', 'storage'], ['network']), []);
  // Scoped and unscoped grants are different permissions.
  assert.deepEqual(undeclaredPermissions(['network'], ['network:api.example.com']), [
    'network:api.example.com',
  ]);
  // Duplicates in a hand-written manifest collapse.
  assert.deepEqual(undeclaredPermissions([], ['network', 'network']), ['network']);
});

test('only a dead connection is worth downloading twice', () => {
  // A stuck edge (accepted the socket, sent nothing) and transport failures
  // are retried on a fresh connection.
  assert.equal(isRetryableNetworkError(new Error('net::ERR_CONNECTION_RESET')), true);
  assert.equal(
    isRetryableNetworkError(new Error('download stalled: https://x/y.zip sent no data for 30s')),
    true,
  );
  // The server answered — repeating the request only repeats the wait.
  assert.equal(isRetryableNetworkError(new Error('fetch https://x/y.zip failed: HTTP 404')), false);
  assert.equal(isRetryableNetworkError(new Error('integrity check failed for a (sha256 mismatch)')), false);
  assert.equal(isRetryableNetworkError('not an error'), false);
});

test('a failed update rolls back only when there is a working copy to return to', () => {
  const base = {
    previousVersion: '1.0.0',
    attemptedVersion: '2.0.0',
    state: 'error',
    hasPreviousCopy: true,
  };
  // The case this exists for: an update that installs but cannot start.
  assert.equal(shouldAutoRollback(base), true);
  assert.equal(shouldAutoRollback({ ...base, state: 'crashed' }), true);
  // It started — later crashes are the crash-restart path, not a bad package.
  assert.equal(shouldAutoRollback({ ...base, state: 'active' }), false);
  // First install: nothing to go back to.
  assert.equal(shouldAutoRollback({ ...base, previousVersion: null }), false);
  // Same-version reinstall: restoring an unrelated older copy would be wrong.
  assert.equal(shouldAutoRollback({ ...base, attemptedVersion: '1.0.0' }), false);
  // The outgoing copy is gone (or was never kept) — do not promise a rollback.
  assert.equal(shouldAutoRollback({ ...base, hasPreviousCopy: false }), false);
});
