#!/usr/bin/env node
/**
 * Mirror the PiWorkAgent GitHub org to GitCode (github.com/PiWorkAgent/* →
 * gitcode.com/PiWorkAgent/*).
 *
 * What is synced:
 *   - code: every branch and tag of each public, non-fork repository;
 *   - releases: the *latest* release of each repository — release notes and
 *     all assets (installers, plugin zips, index.json). Older releases are
 *     deliberately not moved;
 *   - channel files, as assets on a release tagged `channel` in the GitCode
 *     repo:
 *       PiWork           latest.json  — updater manifest
 *       PiWork-Registry  index.json   — plugin market index
 *
 * The channel files exist because GitCode has no tag-less
 * `releases/latest/download` endpoint, its releases API differs from
 * GitHub's, and raw.gitcode.com refuses to serve text/json previews. The
 * desktop app reads them from the stable release asset URLs.
 *
 * Run from GitHub Actions (see .github/workflows/sync-gitcode.yml) or
 * locally with GITCODE_TOKEN + GH_TOKEN set:
 *
 *   node .github/scripts/sync-gitcode.mjs --scope=all
 *   node .github/scripts/sync-gitcode.mjs --scope=releases --repo=PiWork
 *   node .github/scripts/sync-gitcode.mjs --scope=all --dry-run
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const GH_OWNER = process.env.GITHUB_OWNER ?? 'PiWorkAgent';
const GC_OWNER = process.env.GITCODE_OWNER ?? 'PiWorkAgent';
const GC_API = (process.env.GITCODE_API_URL ?? 'https://api.gitcode.com/api/v5').replace(/\/+$/, '');
const GH_API = 'https://api.github.com';
const CHANNEL_TAG = 'channel';
const TOKEN = (process.env.GITCODE_TOKEN ?? '').trim();
const GH_TOKEN = (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim();

function arg(name, fallback = '') {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const scope = arg('scope', 'all');
const onlyRepo = arg('repo', '');
const dryRun = process.argv.includes('--dry-run');

function log(...args) {
  console.log(`[sync-gitcode]`, ...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

// ── GitHub ──────────────────────────────────────────────────────────────

async function ghJson(path) {
  const res = await fetch(path.startsWith('http') ? path : `${GH_API}${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'PiWork-sync',
      ...(GH_TOKEN ? { Authorization: `Bearer ${GH_TOKEN}` } : {}),
    },
  });
  if (res.status === 404) return { status: 404, data: null };
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return { status: res.status, data: await res.json() };
}

async function listRepos() {
  let res = await ghJson(`/orgs/${GH_OWNER}/repos?per_page=100&type=public`);
  if (res.status === 404) {
    res = await ghJson(`/users/${GH_OWNER}/repos?per_page=100&type=owner`);
  }
  if (!Array.isArray(res.data)) throw new Error(`could not list repositories of ${GH_OWNER}`);
  return res.data
    .filter((repo) => repo && !repo.fork)
    .map((repo) => ({
      name: repo.name,
      defaultBranch: repo.default_branch || 'main',
      description: repo.description ?? '',
      homepage: repo.homepage ?? '',
    }));
}

// ── GitCode API ─────────────────────────────────────────────────────────

async function gcFetch(path, init = {}, attempts = 5) {
  const url = path.startsWith('http') ? path : `${GC_API}${path}`;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let res;
    try {
      res = await fetch(url, {
        ...init,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'PiWork-sync',
          Authorization: `Bearer ${TOKEN}`,
          ...(init.headers ?? {}),
        },
      });
    } catch (err) {
      lastError = err;
      if (attempt < attempts) await sleep(2000 * attempt);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      const text = await res.text().catch(() => '');
      lastError = new Error(`GitCode ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
      if (attempt < attempts) await sleep(2000 * attempt);
      continue;
    }
    return res;
  }
  throw lastError;
}

function gitcodeBasicAuth() {
  return `Authorization: Basic ${Buffer.from(`oauth2:${TOKEN}`).toString('base64')}`;
}

function gitEnv(extra = {}) {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'PiWork sync',
    GIT_AUTHOR_EMAIL: 'pi@example.com',
    GIT_COMMITTER_NAME: 'PiWork sync',
    GIT_COMMITTER_EMAIL: 'pi@example.com',
    ...extra,
  };
}

async function ensureRepo(meta) {
  if (dryRun) {
    log(`[dry-run] would ensure GitCode repo ${GC_OWNER}/${meta.name}`);
    return;
  }
  const res = await gcFetch(`/orgs/${GC_OWNER}/repos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      name: meta.name,
      path: meta.name,
      description: meta.description,
      homepage: meta.homepage,
      public: 1,
      auto_init: false,
    }),
  });
  if (res.ok) {
    log(`created GitCode repo ${GC_OWNER}/${meta.name}`);
    return;
  }
  const text = await res.text().catch(() => '');
  if (res.status === 422 || res.status === 409 || /already exists|same name|已存在/i.test(text)) {
    log(`GitCode repo ${GC_OWNER}/${meta.name} already exists`);
    return;
  }
  throw new Error(`ensure repo ${meta.name} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
}

// ── Code mirror ─────────────────────────────────────────────────────────

function syncCode(repo) {
  if (dryRun) {
    log(`[dry-run] would mirror all branches + tags of ${repo}`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), `piwork-git-${repo}-`));
  try {
    log(`${repo}: cloning from GitHub (mirror)`);
    execFileSync('git', ['clone', '--mirror', `https://github.com/${GH_OWNER}/${repo}.git`, dir], {
      stdio: 'inherit',
      env: gitEnv(),
    });
    log(`${repo}: pushing branches + tags to GitCode`);
    // Explicit refspecs instead of --mirror: --mirror would prune GitCode-only
    // branches such as `channel`, which the release sync maintains.
    execFileSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        `http.extraHeader=${gitcodeBasicAuth()}`,
        'push',
        '--force',
        `https://gitcode.com/${GC_OWNER}/${repo}.git`,
        '+refs/heads/*:refs/heads/*',
        '+refs/tags/*:refs/tags/*',
      ],
      { stdio: 'inherit', env: gitEnv() },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── Release mirror ──────────────────────────────────────────────────────

async function latestRelease(repo) {
  const res = await ghJson(`/repos/${GH_OWNER}/${repo}/releases/latest`);
  return res.data;
}

async function getGitCodeRelease(repo, tag) {
  const res = await gcFetch(
    `/repos/${GC_OWNER}/${repo}/releases/${encodeURIComponent(tag)}`,
  );
  const text = await res.text().catch(() => '');
  if (res.status === 404) return null;
  if (!res.ok) {
    if (res.status === 400 && /not found|不存在|没有/i.test(text)) return null;
    throw new Error(`get release ${repo}@${tag}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

async function ensureGitCodeRelease(repo, gh, defaultBranch) {
  const tag = gh.tag_name;
  if (dryRun) {
    log(`[dry-run] would create/update GitCode release ${repo}@${tag}`);
    return null;
  }
  let existing = await getGitCodeRelease(repo, tag);
  const payload = {
    tag_name: tag,
    name: typeof gh.name === 'string' && gh.name ? gh.name : tag,
    body: typeof gh.body === 'string' ? gh.body : '',
  };
  if (!existing) {
    const res = await gcFetch(`/repos/${GC_OWNER}/${repo}/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        ...payload,
        target_commitish: defaultBranch,
        release_status: gh.prerelease ? 'pre' : 'latest',
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // A concurrent run may have created it between our GET and POST.
      existing = await getGitCodeRelease(repo, tag);
      if (!existing) {
        throw new Error(`create release ${repo}@${tag}: HTTP ${res.status} ${text.slice(0, 300)}`);
      }
      log(`${repo}: release ${tag} was created concurrently`);
      return existing;
    }
    log(`${repo}: created GitCode release ${tag}`);
    return (await getGitCodeRelease(repo, tag)) ?? { tag_name: tag, assets: [] };
  }
  const res = await gcFetch(
    `/repos/${GC_OWNER}/${repo}/releases/${encodeURIComponent(tag)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    log(`${repo}: WARN updating release notes for ${tag} failed: HTTP ${res.status}`);
    return existing;
  }
  return (await getGitCodeRelease(repo, tag)) ?? existing;
}

async function downloadAsset(asset, dest) {
  const url = asset.browser_download_url || asset.url;
  if (!url) throw new Error(`asset ${asset.name} has no download URL`);
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'PiWork-sync',
      ...(url.startsWith(GH_API) ? { Accept: 'application/octet-stream' } : {}),
    },
    signal: AbortSignal.timeout(30 * 60 * 1000),
  });
  if (!res.ok || !res.body) {
    throw new Error(`download ${asset.name}: HTTP ${res.status}`);
  }
  const hash = createHash('sha256');
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(dest));
  const size = statSync(dest).size;
  if (typeof asset.size === 'number' && asset.size > 0 && size !== asset.size) {
    throw new Error(`download ${asset.name}: size ${size} ≠ expected ${asset.size}`);
  }
  const expected =
    typeof asset.digest === 'string' ? asset.digest.replace(/^sha256:/i, '').toLowerCase() : '';
  if (expected && expected !== hash.digest('hex')) {
    throw new Error(`download ${asset.name}: sha256 mismatch`);
  }
  return size;
}

async function uploadAsset(repo, tag, filePath, fileName) {
  const size = statSync(filePath).size;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const infoRes = await gcFetch(
        `/repos/${GC_OWNER}/${repo}/releases/${encodeURIComponent(tag)}/upload_url?file_name=${encodeURIComponent(fileName)}`,
      );
      if (!infoRes.ok) {
        throw new Error(`upload_url HTTP ${infoRes.status}: ${(await infoRes.text()).slice(0, 200)}`);
      }
      const info = await infoRes.json();
      if (!info?.url || !info?.headers) {
        throw new Error('upload_url response is missing url or headers');
      }
      // The OBS presigned PUT must carry the returned headers unchanged. The
      // callback header embeds a token, so neither the headers nor the URL
      // are ever logged.
      const res = await fetch(info.url, {
        method: 'PUT',
        headers: { ...info.headers, 'Content-Length': String(size) },
        body: Readable.toWeb(createReadStream(filePath)),
        duplex: 'half',
        signal: AbortSignal.timeout(45 * 60 * 1000),
      });
      if (res.ok) return;
      throw new Error(`PUT HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    } catch (err) {
      lastError = err;
      log(`${repo}: upload ${fileName} attempt ${attempt}/3 failed: ${errorText(err)}`);
      if (attempt < 3) await sleep(3000 * attempt);
    }
  }
  throw lastError ?? new Error(`upload ${fileName} failed`);
}

async function syncChannelAsset(repo, fileName, content, defaultBranch) {
  if (dryRun) {
    log(`[dry-run] would update channel release asset ${repo}@${CHANNEL_TAG}/${fileName} (${content.length} bytes)`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), `piwork-channel-${repo}-`));
  try {
    const filePath = join(dir, fileName);
    writeFileSync(filePath, content, 'utf8');
    const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;

    let release = await getGitCodeRelease(repo, CHANNEL_TAG);
    if (!release) {
      const res = await gcFetch(`/repos/${GC_OWNER}/${repo}/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          tag_name: CHANNEL_TAG,
          name: '同步清单（自动维护）',
          body: '由 GitHub Actions 同步任务自动维护；应用从这里读取更新清单 / 插件市场索引。',
          target_commitish: defaultBranch,
          release_status: 'pre',
        }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        release = await getGitCodeRelease(repo, CHANNEL_TAG);
        if (!release) {
          throw new Error(`create channel release ${repo}: HTTP ${res.status} ${text.slice(0, 300)}`);
        }
      } else {
        log(`${repo}: created ${CHANNEL_TAG} release`);
        release = await getGitCodeRelease(repo, CHANNEL_TAG);
      }
    }

    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const existing = assets.find((asset) => asset && asset.name === fileName && asset.type !== 'source');
    if (existing && typeof existing.digest === 'string' && existing.digest.toLowerCase() === digest) {
      log(`${repo}: ${CHANNEL_TAG}/${fileName} up to date`);
      return;
    }
    if (existing && typeof existing.id === 'number') {
      const res = await gcFetch(
        `/repos/${GC_OWNER}/${repo}/releases/${CHANNEL_TAG}/attach_files/${existing.id}`,
        { method: 'DELETE' },
      );
      if (!res.ok && res.status !== 404) {
        log(`${repo}: WARN deleting old ${fileName} failed: HTTP ${res.status}`);
        return;
      }
      log(`${repo}: removed old ${CHANNEL_TAG}/${fileName}`);
    }
    await uploadAsset(repo, CHANNEL_TAG, filePath, fileName);
    log(`${repo}: updated ${CHANNEL_TAG}/${fileName}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function syncReleases(meta) {
  const repo = meta.name;
  const gh = await latestRelease(repo);
  if (!gh) {
    log(`${repo}: no GitHub release — skipping`);
    return;
  }
  const assets = Array.isArray(gh.assets) ? gh.assets.filter((a) => a && typeof a.name === 'string') : [];
  log(`${repo}: latest GitHub release ${gh.tag_name} (${assets.length} assets)`);

  const gcRelease = await ensureGitCodeRelease(repo, gh, meta.defaultBranch);
  const existingNames = new Set(
    (Array.isArray(gcRelease?.assets) ? gcRelease.assets : [])
      .map((asset) => asset?.name)
      .filter((name) => typeof name === 'string'),
  );

  const workDir = mkdtempSync(join(tmpdir(), `piwork-release-${repo}-`));
  try {
    for (const asset of assets) {
      if (existingNames.has(asset.name)) {
        log(`${repo}: ${asset.name} already on GitCode`);
        continue;
      }
      if (dryRun) {
        log(`[dry-run] would upload ${repo}: ${asset.name} (${asset.size ?? '?'} bytes)`);
        continue;
      }
      const dest = join(workDir, asset.name.replace(/[^\w.@+-]/g, '_'));
      log(`${repo}: downloading ${asset.name} (${asset.size ?? '?'} bytes)`);
      await downloadAsset(asset, dest);
      log(`${repo}: uploading ${asset.name} to GitCode`);
      await uploadAsset(repo, gh.tag_name, dest, asset.name);
      existingNames.add(asset.name);
      rmSync(dest, { force: true });
    }

    if (repo === 'PiWork') {
      const manifest = {
        version: String(gh.tag_name).replace(/^v/i, ''),
        tag: gh.tag_name,
        name: typeof gh.name === 'string' && gh.name ? gh.name : gh.tag_name,
        body: typeof gh.body === 'string' ? gh.body : '',
        publishedAt: typeof gh.published_at === 'string' ? gh.published_at : null,
        prerelease: Boolean(gh.prerelease),
        releaseUrl: `https://gitcode.com/${GC_OWNER}/${repo}/releases`,
        assets: assets.map((asset) => ({
          name: asset.name,
          size: typeof asset.size === 'number' ? asset.size : 0,
          sha256:
            typeof asset.digest === 'string'
              ? asset.digest.replace(/^sha256:/i, '').toLowerCase()
              : null,
          url: asset.browser_download_url ?? asset.url ?? '',
        })),
      };
      await syncChannelAsset(repo, 'latest.json', `${JSON.stringify(manifest, null, 2)}\n`, meta.defaultBranch);
    }

    if (repo === 'PiWork-Registry') {
      const indexAsset = assets.find((asset) => asset.name === 'index.json');
      if (!indexAsset) {
        log(`${repo}: WARN release has no index.json asset`);
      } else if (dryRun) {
        log(`[dry-run] would update channel release asset ${repo}@${CHANNEL_TAG}/index.json`);
      } else {
        const res = await fetch(indexAsset.browser_download_url || indexAsset.url, {
          headers: { 'User-Agent': 'PiWork-sync' },
        });
        if (!res.ok) throw new Error(`download registry index.json: HTTP ${res.status}`);
        await syncChannelAsset(repo, 'index.json', await res.text(), meta.defaultBranch);
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// ── Entry ───────────────────────────────────────────────────────────────

async function main() {
  if (!['all', 'code', 'releases'].includes(scope)) {
    throw new Error(`unknown --scope=${scope} (expected all | code | releases)`);
  }
  if (!TOKEN && !dryRun) {
    throw new Error('GITCODE_TOKEN is required (add it as a GitHub Actions secret)');
  }
  const repos = await listRepos();
  const selected = onlyRepo ? repos.filter((repo) => repo.name === onlyRepo) : repos;
  if (selected.length === 0) {
    throw new Error(`no repository matched ${onlyRepo || `${GH_OWNER}/*`}`);
  }
  log(
    `GitHub ${GH_OWNER} → GitCode ${GC_OWNER}; scope=${scope}; dryRun=${dryRun}; ` +
      `repos=${selected.map((repo) => repo.name).join(', ')}`,
  );

  const failures = [];
  for (const meta of selected) {
    try {
      if (scope === 'all' || scope === 'code') {
        await ensureRepo(meta);
        syncCode(meta.name);
      }
      if (scope === 'all' || scope === 'releases') {
        await ensureRepo(meta);
        await syncReleases(meta);
      }
    } catch (err) {
      const msg = errorText(err);
      console.error(`[sync-gitcode] FAILED ${meta.name}: ${msg}`);
      failures.push(`${meta.name}: ${msg}`);
    }
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} repo(s) failed:\n - ${failures.join('\n - ')}`);
    process.exitCode = 1;
  } else {
    log('done');
  }
}

main().catch((err) => {
  console.error(`[sync-gitcode] ${errorText(err)}`);
  process.exit(1);
});
