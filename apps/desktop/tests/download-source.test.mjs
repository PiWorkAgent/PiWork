/**
 * Download source: normalising mirror prefixes and routing GitHub URLs
 * exclusively through the configured source.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_DOWNLOAD_SOURCE_SETTINGS,
  DownloadSourceService,
  GITCODE_UPDATE_MANIFEST_URL,
  downloadUrls,
  gitcodeUrl,
  isGithubUrl,
  normalizeMirrorPrefix,
  readDownloadSourceSettings,
  rewriteGithubUrl,
  sanitizeDownloadSourceSettings,
  writeDownloadSourceSettings,
} from '../src/main/network/download-source.ts';

const GITHUB = { mode: 'github', mirror: '' };
const GITCODE = { mode: 'gitcode', mirror: '' };
const MIRROR = { mode: 'mirror', mirror: 'https://ghfast.top' };

test('normalizeMirrorPrefix accepts http(s) prefixes only', () => {
  assert.equal(normalizeMirrorPrefix('https://ghfast.top/'), 'https://ghfast.top');
  assert.equal(normalizeMirrorPrefix('  https://ghfast.top  '), 'https://ghfast.top');
  assert.equal(normalizeMirrorPrefix('https://example.com/gh/'), 'https://example.com/gh');
  assert.equal(normalizeMirrorPrefix('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');

  assert.equal(normalizeMirrorPrefix(''), null);
  assert.equal(normalizeMirrorPrefix('ghfast.top'), null);
  assert.equal(normalizeMirrorPrefix('ftp://ghfast.top'), null);
  assert.equal(normalizeMirrorPrefix('https://user:pass@ghfast.top'), null);
  assert.equal(normalizeMirrorPrefix('https://ghfast.top/?x=1'), null);
});

test('a mirror choice needs a usable prefix', () => {
  assert.deepEqual(sanitizeDownloadSourceSettings({ mode: 'mirror', mirror: 'https://ghfast.top/' }, GITHUB), {
    mode: 'mirror',
    mirror: 'https://ghfast.top',
  });
  assert.throws(() => sanitizeDownloadSourceSettings({ mode: 'mirror' }, GITHUB), /请填一个镜像地址/);
  assert.throws(
    () => sanitizeDownloadSourceSettings({ mode: 'mirror', mirror: 'not a url' }, GITHUB),
    /看不懂/,
  );
  assert.throws(() => sanitizeDownloadSourceSettings({ mode: 'cdn' }, GITHUB), /不认识的下载源/);
});

test('switching back to GitHub keeps the mirror for next time', () => {
  assert.deepEqual(sanitizeDownloadSourceSettings({ mode: 'github' }, MIRROR), {
    mode: 'github',
    mirror: 'https://ghfast.top',
  });
  assert.deepEqual(sanitizeDownloadSourceSettings({}, MIRROR), MIRROR);
  // GitCode is a built-in source and needs no mirror address.
  assert.deepEqual(sanitizeDownloadSourceSettings({ mode: 'gitcode' }, GITHUB), GITCODE);
});

test('gitcodeUrl maps PiWorkAgent URLs to the GitCode mirror', () => {
  assert.equal(
    gitcodeUrl(
      'https://github.com/PiWorkAgent/PiWork-Plugin-Files/releases/download/v0.6.3/com.pi.files-0.6.3.zip',
    ),
    'https://gitcode.com/PiWorkAgent/PiWork-Plugin-Files/releases/download/v0.6.3/com.pi.files-0.6.3.zip',
  );
  // The registry index lives on the channel release, not a release tag.
  assert.equal(
    gitcodeUrl('https://github.com/PiWorkAgent/PiWork-Registry/releases/latest/download/index.json'),
    'https://gitcode.com/PiWorkAgent/PiWork-Registry/releases/download/channel/index.json',
  );
  assert.equal(
    gitcodeUrl('https://raw.githubusercontent.com/PiWorkAgent/PiWork-Plugin-Browser/v0.16.5/README.md'),
    'https://api.gitcode.com/api/v5/repos/PiWorkAgent/PiWork-Plugin-Browser/contents/README.md?ref=v0.16.5',
  );
  // Third-party URLs and the GitHub API are not mirrored.
  assert.equal(gitcodeUrl('https://github.com/someone/else/releases/download/v1/x.zip'), null);
  assert.equal(gitcodeUrl('https://api.github.com/repos/PiWorkAgent/PiWork/releases/latest'), null);
});

test('downloadUrls uses only GitCode for mirrored installer and plugin assets', () => {
  assert.deepEqual(
    downloadUrls(
      'https://github.com/PiWorkAgent/PiWork/releases/download/v0.4.14/PiWork-0.4.14-arm64.dmg',
      GITCODE,
    ),
    [
      'https://gitcode.com/PiWorkAgent/PiWork/releases/download/v0.4.14/PiWork-0.4.14-arm64.dmg',
    ],
  );
  assert.deepEqual(
    downloadUrls('https://github.com/PiWorkAgent/PiWork-Plugin-Files/releases/download/v1/files.zip', GITCODE),
    ['https://gitcode.com/PiWorkAgent/PiWork-Plugin-Files/releases/download/v1/files.zip'],
  );
  assert.deepEqual(downloadUrls('https://github.com/someone/else/releases/download/v1/x.zip', GITCODE), []);
  assert.deepEqual(downloadUrls('https://cdn.example.com/x.zip', GITCODE), ['https://cdn.example.com/x.zip']);
});

test('checkUrls uses only the chosen source and preserves non-GitHub overrides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'piwork-download-source-'));
  const file = join(dir, 'download-source.json');
  try {
    const service = new DownloadSourceService(file);
    const api = 'https://api.github.com/repos/PiWorkAgent/PiWork/releases/latest';
    assert.deepEqual(service.checkUrls(api), [api]);

    service.update({ mode: 'mirror', mirror: 'https://ghfast.top' });
    assert.deepEqual(service.checkUrls(api), [`https://ghfast.top/${api}`]);

    service.update({ mode: 'gitcode' });
    assert.deepEqual(service.checkUrls(api), [GITCODE_UPDATE_MANIFEST_URL]);
    const privateApi = 'https://releases.example.com/repos/owner/repo/releases/latest';
    assert.deepEqual(service.checkUrls(privateApi), [privateApi]);
    assert.equal(
      GITCODE_UPDATE_MANIFEST_URL,
      'https://gitcode.com/PiWorkAgent/PiWork/releases/download/channel/latest.json',
    );
    service.update({ mode: 'github' });
    assert.deepEqual(service.checkUrls(api), [api]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rewriteGithubUrl prefixes GitHub URLs and leaves others alone', () => {
  assert.equal(isGithubUrl('https://github.com/a/b/releases/download/v1/x.dmg'), true);
  assert.equal(isGithubUrl('https://api.github.com/repos/a/b/releases/latest'), true);
  assert.equal(isGithubUrl('https://raw.githubusercontent.com/a/b/main/x.json'), true);
  assert.equal(isGithubUrl('https://cdn.example.com/a.zip'), false);
  assert.equal(isGithubUrl('not a url'), false);

  assert.equal(
    rewriteGithubUrl('https://github.com/a/b/releases/download/v1/x.dmg', MIRROR),
    'https://ghfast.top/https://github.com/a/b/releases/download/v1/x.dmg',
  );
  assert.equal(
    rewriteGithubUrl('https://github.com/a/b/releases/download/v1/x.dmg', GITHUB),
    'https://github.com/a/b/releases/download/v1/x.dmg',
  );
  assert.equal(rewriteGithubUrl('https://cdn.example.com/a.zip', MIRROR), 'https://cdn.example.com/a.zip');
});

test('downloadUrls uses the custom mirror without a GitHub fallback', () => {
  assert.deepEqual(downloadUrls('https://github.com/a/b/x.dmg', MIRROR), [
    'https://ghfast.top/https://github.com/a/b/x.dmg',
  ]);
  assert.deepEqual(downloadUrls('https://github.com/a/b/x.dmg', GITHUB), [
    'https://github.com/a/b/x.dmg',
  ]);
  assert.deepEqual(downloadUrls('https://cdn.example.com/x.zip', MIRROR), [
    'https://cdn.example.com/x.zip',
  ]);
});

test('the settings file round-trips and bad input leaves the saved choice active', () => {
  const dir = mkdtempSync(join(tmpdir(), 'piwork-download-source-'));
  const file = join(dir, 'download-source.json');
  try {
    assert.deepEqual(readDownloadSourceSettings(file), DEFAULT_DOWNLOAD_SOURCE_SETTINGS);

    const service = new DownloadSourceService(file);
    assert.equal(service.state().error, null);

    const saved = service.update({ mode: 'mirror', mirror: 'https://ghfast.top/' });
    assert.equal(saved.error, null);
    assert.deepEqual(saved.settings, MIRROR);
    assert.deepEqual(readDownloadSourceSettings(file), MIRROR);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).mirror, 'https://ghfast.top');

    const rejected = service.update({ mode: 'mirror', mirror: 'bad' });
    assert.match(rejected.error ?? '', /看不懂/);
    assert.deepEqual(rejected.settings, MIRROR);
    assert.deepEqual(readDownloadSourceSettings(file), MIRROR);

    writeDownloadSourceSettings(file, GITHUB);
    assert.deepEqual(readDownloadSourceSettings(file), GITHUB);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
