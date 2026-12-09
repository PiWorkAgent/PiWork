/**
 * README source resolution for the plugin center's details view.
 *
 * A market entry has no document of its own. It is either declared by the
 * index (the only source a non-GitHub market has) or derived from the GitHub
 * repository at the release tag the entry's download URL already points at.
 * The derivation has to be strict — a mirror or a local path must fall back
 * to the description, not to a guessed URL — and the installed copy reads
 * from its own root with a language fallback.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseGithubReleaseUrl, readLocalReadme, readmeCandidates } from '@main/plugins/readme';

/** A market entry as the registry serves it; overrides reshape one field. */
function marketEntry(overrides = {}) {
  return {
    id: 'com.pi.demo',
    name: 'Demo',
    version: '1.2.3',
    url: 'https://github.com/o/r/releases/download/v1.2.3/com.pi.demo-1.2.3.zip',
    sha256: '0'.repeat(64),
    ...overrides,
  };
}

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

test('a declared README URL is tried before the GitHub derivation', () => {
  const entry = marketEntry({
    readme: {
      zh: 'https://mirror.example.com/docs/demo.zh.md',
      en: 'https://mirror.example.com/docs/demo.en.md',
    },
  });
  const zh = readmeCandidates(entry, 'zh');
  assert.equal(zh[0].url, 'https://mirror.example.com/docs/demo.zh.md');
  assert.equal(zh[0].file, 'demo.zh.md');
  // The derivation still follows, so a dead declared URL does not hide it.
  assert.ok(
    zh.some((c) => c.url === 'https://raw.githubusercontent.com/o/r/v1.2.3/README.md'),
    'derived candidates follow the declared one',
  );
  assert.equal(readmeCandidates(entry, 'en')[0].url, 'https://mirror.example.com/docs/demo.en.md');
});

test('a declared raw URL opens as a browsable GitHub blob page', () => {
  const entry = marketEntry({
    readme: { zh: 'https://raw.githubusercontent.com/o/r/v1.2.3/README.md' },
  });
  const [first] = readmeCandidates(entry, 'zh');
  assert.equal(first.link, 'https://github.com/o/r/blob/v1.2.3/README.md');
});

test('an identical declared and derived URL is only tried once', () => {
  const entry = marketEntry({
    readme: { zh: 'https://raw.githubusercontent.com/o/r/v1.2.3/README.md' },
  });
  const urls = readmeCandidates(entry, 'zh').map((c) => c.url);
  assert.equal(urls.filter((u) => u.endsWith('/v1.2.3/README.md')).length, 1);
});

test('a missing language falls back to the other declared one', () => {
  const entry = marketEntry({ readme: { en: 'https://example.com/readme.en.md' } });
  assert.equal(readmeCandidates(entry, 'zh')[0].url, 'https://example.com/readme.en.md');
});

test('a non-GitHub market has no candidates unless the index declares them', () => {
  const local = marketEntry({ url: 'file:///tmp/market/demo.zip' });
  assert.deepEqual(readmeCandidates(local, 'zh'), []);

  const declared = marketEntry({
    url: 'file:///tmp/market/demo.zip',
    readme: { zh: 'file:///tmp/market/demo.md' },
  });
  assert.deepEqual(
    readmeCandidates(declared, 'zh').map((c) => c.url),
    ['file:///tmp/market/demo.md'],
  );
});

test('an empty or malformed readme field is ignored', () => {
  const entry = marketEntry({ readme: { zh: '   ' } });
  assert.equal(readmeCandidates(entry, 'zh')[0].url.includes('raw.githubusercontent.com'), true);
});
