/**
 * README source resolution for the plugin center's details view.
 *
 * A market entry has no document of its own; the only place it exists is the
 * GitHub repository at the release tag the entry's download URL already
 * points at. The derivation has to be strict — a mirror or a local path must
 * fall back to the description, not to a guessed URL — and the installed
 * copy reads from its own root with a language fallback.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseGithubReleaseUrl, readLocalReadme } from '@main/plugins/readme';

test('parses a GitHub release asset URL into owner/repo/tag', () => {
  assert.deepEqual(
    parseGithubReleaseUrl(
      'https://github.com/PiWorkAgent/PiWork-Plugin-Browser/releases/download/v0.16.4/com.pi.browser-0.16.4.zip',
    ),
    { owner: 'PiWorkAgent', repo: 'PiWork-Plugin-Browser', tag: 'v0.16.4' },
  );
});

test('decodes an encoded tag', () => {
  assert.equal(
    parseGithubReleaseUrl(
      'https://github.com/o/r/releases/download/v1.0.0%2Bbuild/thing.zip',
    )?.tag,
    'v1.0.0+build',
  );
});

test('rejects URLs whose repository and tag are not derivable', () => {
  assert.equal(parseGithubReleaseUrl('file:///tmp/market/thing.zip'), null);
  assert.equal(
    parseGithubReleaseUrl('https://mirror.example.com/o/r/releases/download/v1/x.zip'),
    null,
  );
  assert.equal(parseGithubReleaseUrl('https://github.com/o/r/archive/v1.zip'), null);
});

test('reads the language-preferred README and falls back to the other one', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-readme-'));
  try {
    writeFileSync(join(root, 'README.en.md'), '# English');
    assert.equal(readLocalReadme(root, 'en').file, 'README.en.md');
    // zh prefers README.md; with only the English file present it falls back.
    assert.equal(readLocalReadme(root, 'zh').file, 'README.en.md');

    writeFileSync(join(root, 'README.md'), '# 中文');
    assert.equal(readLocalReadme(root, 'zh').file, 'README.md');
    // English still prefers its own file.
    assert.equal(readLocalReadme(root, 'en').file, 'README.en.md');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reports missing documentation instead of throwing', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-readme-empty-'));
  try {
    const result = readLocalReadme(root, 'zh');
    assert.equal(result.ok, false);
    assert.ok(result.error);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
