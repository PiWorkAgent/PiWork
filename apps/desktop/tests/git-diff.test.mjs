/**
 * The workspace diff behind the 变更 panel's Git view: uncommitted changes
 * against HEAD, including files git does not track yet — a file the agent
 * just created must show up.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  commitWorkspace,
  listBranches,
  pullWorkspace,
  pushWorkspace,
  readGitLog,
  readGitStatus,
  readWorkspaceDiff,
  switchBranch,
} from '../src/main/ipc/git.ts';

function git(cwd, ...args) {
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    stdio: 'ignore',
  });
}

async function withRepo(run) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pi-git-diff-')));
  const service = { get: async () => ({ path: cwd }) };
  try {
    return await run({
      cwd,
      diff: () => readWorkspaceDiff(service, 'ws'),
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('untracked files appear as new-file sections; ignored ones do not', async () => {
  await withRepo(async ({ cwd, diff }) => {
    git(cwd, 'init', '-q');
    writeFileSync(join(cwd, 'a.ts'), 'one\n');
    writeFileSync(join(cwd, '.gitignore'), 'dist/\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-q', '-m', 'init');

    writeFileSync(join(cwd, 'a.ts'), 'two\n');
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'new.ts'), 'x\ny');
    mkdirSync(join(cwd, 'dist'));
    writeFileSync(join(cwd, 'dist', 'out.js'), 'built\n');
    writeFileSync(join(cwd, 'blob.bin'), Buffer.from([1, 0, 2]));

    const result = await diff();
    assert.equal(result.ok, true);
    assert.match(result.diff, /diff --git a\/a\.ts b\/a\.ts[\s\S]*-one\n\+two\n/);
    assert.match(
      result.diff,
      /diff --git a\/src\/new\.ts b\/src\/new\.ts\nnew file mode 100644\n--- \/dev\/null\n\+\+\+ b\/src\/new\.ts\n@@ -0,0 \+1,2 @@\n\+x\n\+y\n\\ No newline at end of file\n/,
    );
    assert.match(result.diff, /Binary files \/dev\/null and b\/blob\.bin differ/);
    assert.doesNotMatch(result.diff, /dist\/out\.js/);
  });
});

test('non-ASCII paths come through verbatim, not octal-escaped', async () => {
  await withRepo(async ({ cwd, diff }) => {
    git(cwd, 'init', '-q');
    writeFileSync(join(cwd, '说明.md'), 'one\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-q', '-m', 'init');
    writeFileSync(join(cwd, '说明.md'), 'two\n');

    const result = await diff();
    assert.equal(result.ok, true);
    assert.match(result.diff, /^diff --git a\/说明\.md b\/说明\.md$/m);
    assert.match(result.diff, /^\+\+\+ b\/说明\.md$/m);
  });
});

test('a folder that is not a repository says so', async () => {
  await withRepo(async ({ diff }) => {
    const result = await diff();
    assert.equal(result.ok, false);
    assert.equal(result.error, 'not-a-repo');
  });
});

// ── commit / push ──

function serviceFor(path) {
  return { get: async () => ({ path }) };
}

function initRepo(cwd) {
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.name', 't');
  git(cwd, 'config', 'user.email', 't@t');
  writeFileSync(join(cwd, 'a.ts'), 'one\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', 'init');
}

test('commit stages everything, untracked included, and refuses empty work', async () => {
  await withRepo(async ({ cwd }) => {
    initRepo(cwd);
    const service = serviceFor(cwd);
    assert.deepEqual(await commitWorkspace(service, 'ws', '  '), { ok: false, error: 'empty-message' });
    assert.deepEqual(await commitWorkspace(service, 'ws', 'nothing'), {
      ok: false,
      error: 'nothing-to-commit',
    });

    writeFileSync(join(cwd, 'a.ts'), 'two\n');
    writeFileSync(join(cwd, 'new.ts'), 'n\n');
    const status = await readGitStatus(service, 'ws');
    assert.equal(status.ok, true);
    assert.equal(status.branch, 'main');
    assert.equal(status.changed, 2);
    assert.equal(status.hasRemote, false);

    const result = await commitWorkspace(service, 'ws', 'update a, add new');
    assert.equal(result.ok, true);
    assert.match(result.commit, /^[0-9a-f]{4,}$/);
    assert.equal((await readGitStatus(service, 'ws')).changed, 0);
    const subject = execFileSync('git', ['-C', cwd, 'log', '-1', '--format=%s'], { encoding: 'utf8' });
    assert.equal(subject.trim(), 'update a, add new');
  });
});

test('push publishes a new branch, then reports a rejected push', async () => {
  await withRepo(async ({ cwd }) => {
    const remote = join(cwd, 'remote.git');
    const repo = join(cwd, 'repo');
    const other = join(cwd, 'other');
    git(cwd, 'init', '-q', '--bare', '-b', 'main', remote);
    mkdirSync(repo);
    initRepo(repo);
    const service = serviceFor(repo);
    assert.deepEqual(await pushWorkspace(service, 'ws'), { ok: false, error: 'no-remote' });

    git(repo, 'remote', 'add', 'origin', remote);
    const first = await pushWorkspace(service, 'ws');
    assert.deepEqual(first, { ok: true, pushedTo: 'origin/main' });
    let status = await readGitStatus(service, 'ws');
    assert.equal(status.upstream, 'origin/main');
    assert.equal(status.ahead, 0);

    writeFileSync(join(repo, 'a.ts'), 'two\n');
    await commitWorkspace(service, 'ws', 'two');
    status = await readGitStatus(service, 'ws');
    assert.equal(status.ahead, 1);
    assert.equal((await pushWorkspace(service, 'ws')).ok, true);

    // Someone else pushes first: ours is rejected, never forced.
    git(cwd, 'clone', '-q', remote, other);
    writeFileSync(join(other, 'b.ts'), 'b\n');
    git(other, 'add', '.');
    git(other, 'commit', '-q', '-m', 'theirs');
    git(other, 'push', '-q');
    writeFileSync(join(repo, 'a.ts'), 'three\n');
    await commitWorkspace(service, 'ws', 'three');
    const rejected = await pushWorkspace(service, 'ws');
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, 'rejected');
  });
});

test('log: recent subjects newest first, capped; empty for a fresh repository', async () => {
  await withRepo(async ({ cwd }) => {
    const service = serviceFor(cwd);
    git(cwd, 'init', '-q', '-b', 'main');
    assert.deepEqual(await readGitLog(service, 'ws'), { ok: true, commits: [] });
    initRepo(cwd);
    writeFileSync(join(cwd, 'a.ts'), 'two\n');
    git(cwd, 'commit', '-q', '-am', 'feat(a): 第二版');
    const result = await readGitLog(service, 'ws', 1);
    assert.equal(result.ok, true);
    assert.deepEqual(result.commits.map((c) => c.subject), ['feat(a): 第二版']);
  });
});

test('pull fast-forwards only: no upstream, behind, dirty in the way, diverged', async () => {
  await withRepo(async ({ cwd }) => {
    const remote = join(cwd, 'remote.git');
    const repo = join(cwd, 'repo');
    const other = join(cwd, 'other');
    git(cwd, 'init', '-q', '--bare', '-b', 'main', remote);
    mkdirSync(repo);
    initRepo(repo);
    const service = serviceFor(repo);
    assert.deepEqual(await pullWorkspace(service, 'ws'), { ok: false, error: 'no-upstream' });

    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', '-u', 'origin', 'main');
    git(cwd, 'clone', '-q', remote, other);
    git(other, 'config', 'user.name', 't');
    git(other, 'config', 'user.email', 't@t');
    const theirs = (file, text, message) => {
      writeFileSync(join(other, file), text);
      git(other, 'add', '.');
      git(other, 'commit', '-q', '-m', message);
      git(other, 'push', '-q');
    };

    theirs('b.ts', 'b\n', 'add b');
    theirs('c.ts', 'c\n', 'add c');
    // Unrelated local edits do not stand in the way of a fast-forward.
    writeFileSync(join(repo, 'a.ts'), 'mine\n');
    assert.deepEqual(await pullWorkspace(service, 'ws'), {
      ok: true,
      pulled: 2,
      pulledFrom: 'origin/main',
    });
    assert.equal(execFileSync('git', ['-C', repo, 'show', 'HEAD:c.ts'], { encoding: 'utf8' }), 'c\n');

    // Their change touches the file edited here: refused, the edit kept.
    theirs('a.ts', 'theirs\n', 'edit a');
    const dirty = await pullWorkspace(service, 'ws');
    assert.equal(dirty.ok, false);
    assert.equal(dirty.error, 'dirty');
    assert.equal(readFileSync(join(repo, 'a.ts'), 'utf8'), 'mine\n');

    // Both sides committed: refused rather than merged.
    git(repo, 'commit', '-q', '-am', 'mine');
    const diverged = await pullWorkspace(service, 'ws');
    assert.equal(diverged.ok, false);
    assert.equal(diverged.error, 'diverged');
    const parents = execFileSync('git', ['-C', repo, 'log', '-1', '--format=%P'], { encoding: 'utf8' });
    assert.equal(parents.trim().split(' ').length, 1);
  });
});

test('branches: list, switch, create, track a remote, refuse to lose work', async () => {
  await withRepo(async ({ cwd }) => {
    const remote = join(cwd, 'remote.git');
    const repo = join(cwd, 'repo');
    const other = join(cwd, 'other');
    git(cwd, 'init', '-q', '--bare', '-b', 'main', remote);
    mkdirSync(repo);
    initRepo(repo);
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', '-u', 'origin', 'main');
    // A branch that only exists on the remote.
    git(cwd, 'clone', '-q', remote, other);
    git(other, 'checkout', '-q', '-b', 'theirs');
    git(other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    git(other, 'push', '-q', 'origin', 'theirs');
    git(repo, 'fetch', '-q');
    const service = serviceFor(repo);

    let list = await listBranches(service, 'ws');
    assert.equal(list.current, 'main');
    assert.deepEqual(list.local, [{ name: 'main', upstream: 'origin/main' }]);
    assert.deepEqual(list.remote, ['origin/theirs']);

    assert.deepEqual(await switchBranch(service, 'ws', { branch: 'bad name' }), {
      ok: false,
      error: 'invalid-branch',
    });
    assert.deepEqual(await switchBranch(service, 'ws', { branch: 'feature', create: true }), { ok: true });
    assert.equal((await listBranches(service, 'ws')).current, 'feature');
    assert.equal((await switchBranch(service, 'ws', { branch: 'main', create: true })).error, 'branch-exists');

    // Uncommitted work that the other branch would overwrite: refused, kept.
    writeFileSync(join(repo, 'a.ts'), 'feature\n');
    await commitWorkspace(service, 'ws', 'feature edit');
    writeFileSync(join(repo, 'a.ts'), 'unsaved\n');
    const refused = await switchBranch(service, 'ws', { branch: 'main' });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'dirty');
    assert.equal((await listBranches(service, 'ws')).current, 'feature');
    git(repo, 'checkout', '-q', '--', 'a.ts');

    assert.deepEqual(await switchBranch(service, 'ws', { remote: 'origin/theirs' }), { ok: true });
    list = await listBranches(service, 'ws');
    assert.equal(list.current, 'theirs');
    assert.deepEqual(list.remote, []);
    assert.equal((await switchBranch(service, 'ws', { remote: 'origin/nope' })).error, 'invalid-branch');
  });
});
