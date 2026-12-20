import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ipcMain } from 'electron';
import type { WorkspaceService } from '@pi/sdk-wrapper';
import { assertHostWindow } from './guard.js';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 15_000;
/** The panel renders text; a multi-megabyte diff would just stall it. */
const MAX_DIFF_CHARS = 400_000;

export interface GitDiffResult {
  ok: boolean;
  /** `git diff --no-color` output, working tree against the last commit, untracked files included. */
  diff?: string;
  truncated?: boolean;
  error?: 'not-a-repo' | 'git-failed' | 'workspace-not-found' | 'bad-request';
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  // Paths verbatim: by default git octal-escapes and quotes non-ASCII names,
  // so a Chinese file name would reach the panel as "\346\226\207...".
  const { stdout } = await execFileAsync('git', ['-C', cwd, '-c', 'core.quotePath=false', ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

/** Untracked files are listed but not read past this size. */
const MAX_UNTRACKED_BYTES = 512 * 1024;
const MAX_UNTRACKED_FILES = 500;

/**
 * New files git does not track yet (honouring .gitignore), as "new file"
 * sections in `git diff` format. `git diff HEAD` leaves them out, yet a file
 * the agent just created is exactly what the reader wants to see.
 */
async function untrackedDiff(cwd: string, budget: number): Promise<string> {
  if (budget <= 0) return '';
  let listing: string;
  try {
    listing = await runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  } catch {
    return '';
  }
  const paths = listing.split('\0').filter(Boolean).slice(0, MAX_UNTRACKED_FILES);
  let out = '';
  for (const path of paths) {
    if (out.length >= budget) break;
    const header = `diff --git a/${path} b/${path}\nnew file mode 100644\n`;
    let bytes: Buffer;
    try {
      const stat = statSync(join(cwd, path));
      if (!stat.isFile()) continue;
      if (stat.size > MAX_UNTRACKED_BYTES) {
        out += `${header}Binary files /dev/null and b/${path} differ\n`;
        continue;
      }
      bytes = readFileSync(join(cwd, path));
    } catch {
      continue;
    }
    if (bytes.subarray(0, 8000).includes(0)) {
      out += `${header}Binary files /dev/null and b/${path} differ\n`;
      continue;
    }
    const text = bytes.toString('utf-8');
    if (text === '') {
      out += header;
      continue;
    }
    const lines = text.split('\n');
    const endsWithNewline = lines[lines.length - 1] === '';
    if (endsWithNewline) lines.pop();
    out += `${header}--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n`;
    out += lines.map((line) => `+${line}\n`).join('');
    if (!endsWithNewline) out += '\\ No newline at end of file\n';
  }
  return out;
}

function capped(diff: string): Pick<GitDiffResult, 'diff' | 'truncated'> {
  const truncated = diff.length > MAX_DIFF_CHARS;
  return { diff: truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff, truncated };
}

async function uncommittedDiff(cwd: string): Promise<GitDiffResult> {
  let diff: string;
  try {
    // Against the last commit: includes staged and unstaged changes, which
    // is what "uncommitted" means to the reader.
    diff = await runGit(cwd, ['diff', '--no-color', 'HEAD', '--']);
  } catch {
    // A repository with no commits has no HEAD; the index diff still works.
    diff = await runGit(cwd, ['diff', '--no-color', '--']);
  }
  diff += await untrackedDiff(cwd, MAX_DIFF_CHARS - diff.length);
  return { ok: true, ...capped(diff) };
}

export async function readWorkspaceDiff(
  workspaceService: WorkspaceService,
  workspaceId: string,
): Promise<GitDiffResult> {
  let cwd: string;
  try {
    cwd = (await workspaceService.get(workspaceId)).path;
  } catch {
    return { ok: false, error: 'workspace-not-found' };
  }

  try {
    return await uncommittedDiff(cwd);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: /not a git repository/i.test(message) ? 'not-a-repo' : 'git-failed',
    };
  }
}

// ── Commit / push (protocol 15, permission `workspace.git`) ──

/** What the plugin system needs from git beyond diffs. */
export interface HostGit {
  status(workspaceId: string): Promise<GitStatusResult>;
  commit(workspaceId: string, message: string): Promise<GitActionResult>;
  push(workspaceId: string): Promise<GitActionResult>;
  pull(workspaceId: string): Promise<GitActionResult>;
  log(workspaceId: string, limit?: number): Promise<GitLogResult>;
  branches(workspaceId: string): Promise<GitBranchesResult>;
  switchBranch(
    workspaceId: string,
    target: { branch?: string; remote?: string; create?: boolean },
  ): Promise<GitActionResult>;
}

export interface GitLogResult {
  ok: boolean;
  /** The current branch's latest commits, newest first. */
  commits?: { hash: string; subject: string }[];
  error?: 'not-a-repo' | 'git-failed' | 'workspace-not-found';
}

export interface GitBranchesResult {
  ok: boolean;
  /** Null when HEAD is detached. */
  current?: string | null;
  /** Local branches, most recently committed first. */
  local?: { name: string; upstream: string | null }[];
  /** Remote branches with no local branch of the same name (`origin/feature`). */
  remote?: string[];
  error?: 'not-a-repo' | 'git-failed' | 'workspace-not-found';
}

export interface GitStatusResult {
  ok: boolean;
  /** Current branch; null when HEAD is detached. */
  branch?: string | null;
  upstream?: string | null;
  /** Commits not pushed to / not pulled from the upstream. */
  ahead?: number;
  behind?: number;
  /** Changed paths in the working tree and index, untracked included. */
  changed?: number;
  /** Whether a remote exists to push to (`origin` or any). */
  hasRemote?: boolean;
  error?: 'not-a-repo' | 'git-failed' | 'workspace-not-found';
}

export interface GitActionResult {
  ok: boolean;
  /** `commit`: short hash of the new commit. */
  commit?: string;
  /** `push`: the ref pushed to, e.g. `origin/feature`. */
  pushedTo?: string;
  /** `pull`: how many commits came in, and from where. */
  pulled?: number;
  pulledFrom?: string;
  error?:
    | 'not-a-repo'
    | 'invalid-branch'
    | 'branch-exists'
    | 'dirty'
    | 'empty-message'
    | 'nothing-to-commit'
    | 'no-remote'
    | 'rejected'
    | 'no-upstream'
    | 'diverged'
    | 'auth-failed'
    | 'busy'
    | 'git-failed'
    | 'workspace-not-found';
  /** git's own words for a failure, trimmed, for the reader. */
  detail?: string;
}

const PUSH_TIMEOUT_MS = 60_000;
/** One write at a time per repository: a double click must not commit twice. */
const busyRepos = new Set<string>();

/** Like runGit, but never prompts (no terminal behind it) and keeps stderr. */
async function runGitWrite(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  return stdout;
}

function gitStderr(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr : String(error);
  return text.trim().slice(-600);
}

function failure(error: unknown): GitActionResult {
  const detail = gitStderr(error);
  if (/not a git repository/i.test(detail)) return { ok: false, error: 'not-a-repo', detail };
  if (/would be overwritten|commit your changes or stash/i.test(detail)) {
    return { ok: false, error: 'dirty', detail };
  }
  if (/already exists/i.test(detail)) return { ok: false, error: 'branch-exists', detail };
  if (/not possible to fast-forward|diverg/i.test(detail)) return { ok: false, error: 'diverged', detail };
  if (/rejected|non-fast-forward|fetch first/i.test(detail)) return { ok: false, error: 'rejected', detail };
  if (
    /authentication failed|could not read (username|password)|permission denied|terminal prompts disabled|access denied|403/i.test(
      detail,
    )
  ) {
    return { ok: false, error: 'auth-failed', detail };
  }
  return { ok: false, error: 'git-failed', detail };
}

async function workspacePath(
  workspaceService: WorkspaceService,
  workspaceId: string,
): Promise<string | null> {
  try {
    return (await workspaceService.get(workspaceId)).path;
  } catch {
    return null;
  }
}

async function withRepoLock(
  cwd: string,
  run: () => Promise<GitActionResult>,
): Promise<GitActionResult> {
  if (busyRepos.has(cwd)) return { ok: false, error: 'busy' };
  busyRepos.add(cwd);
  try {
    return await run();
  } catch (error) {
    return failure(error);
  } finally {
    busyRepos.delete(cwd);
  }
}

export async function readGitStatus(
  workspaceService: WorkspaceService,
  workspaceId: string,
): Promise<GitStatusResult> {
  const cwd = await workspacePath(workspaceService, workspaceId);
  if (!cwd) return { ok: false, error: 'workspace-not-found' };
  try {
    const [status, remotes] = await Promise.all([
      runGit(cwd, ['status', '--porcelain=v2', '--branch']),
      runGit(cwd, ['remote']),
    ]);
    let branch: string | null = null;
    let upstream: string | null = null;
    let ahead = 0;
    let behind = 0;
    let changed = 0;
    for (const line of status.split('\n')) {
      if (!line) continue;
      if (line.startsWith('# branch.head ')) {
        const head = line.slice('# branch.head '.length);
        branch = head === '(detached)' ? null : head;
      } else if (line.startsWith('# branch.upstream ')) {
        upstream = line.slice('# branch.upstream '.length);
      } else if (line.startsWith('# branch.ab ')) {
        const match = /\+(\d+) -(\d+)/.exec(line);
        ahead = Number(match?.[1] ?? 0);
        behind = Number(match?.[2] ?? 0);
      } else if (!line.startsWith('#')) {
        changed += 1;
      }
    }
    return {
      ok: true,
      branch,
      upstream,
      ahead,
      behind,
      changed,
      hasRemote: remotes.trim().length > 0,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: /not a git repository/i.test(message) ? 'not-a-repo' : 'git-failed' };
  }
}

/** Stage everything (untracked included, .gitignore honoured) and commit it. */
export async function commitWorkspace(
  workspaceService: WorkspaceService,
  workspaceId: string,
  message: string,
): Promise<GitActionResult> {
  const cwd = await workspacePath(workspaceService, workspaceId);
  if (!cwd) return { ok: false, error: 'workspace-not-found' };
  const text = message.trim();
  if (!text) return { ok: false, error: 'empty-message' };
  return withRepoLock(cwd, async () => {
    await runGitWrite(cwd, ['add', '-A']);
    try {
      await runGitWrite(cwd, ['diff', '--cached', '--quiet']);
      return { ok: false, error: 'nothing-to-commit' };
    } catch {
      // Exit 1: something is staged.
    }
    await runGitWrite(cwd, ['commit', '-q', '-m', text]);
    const commit = (await runGitWrite(cwd, ['rev-parse', '--short', 'HEAD'])).trim();
    return { ok: true, commit };
  });
}

/**
 * Push the current branch. A branch without an upstream is published to
 * `origin` (or the only remote) and starts tracking it. Never forces.
 */
export async function pushWorkspace(
  workspaceService: WorkspaceService,
  workspaceId: string,
): Promise<GitActionResult> {
  const cwd = await workspacePath(workspaceService, workspaceId);
  if (!cwd) return { ok: false, error: 'workspace-not-found' };
  return withRepoLock(cwd, async () => {
    let upstream: string | null = null;
    try {
      upstream = (
        await runGitWrite(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
      ).trim();
    } catch {
      // Not tracking anything yet.
    }
    if (upstream) {
      await runGitWrite(cwd, ['push', '--quiet'], PUSH_TIMEOUT_MS);
      return { ok: true, pushedTo: upstream };
    }
    const remotes = (await runGitWrite(cwd, ['remote'])).split('\n').filter(Boolean);
    const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
    if (!remote) return { ok: false, error: 'no-remote' };
    const branch = (await runGitWrite(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (branch === 'HEAD') return { ok: false, error: 'git-failed', detail: 'HEAD is detached' };
    await runGitWrite(cwd, ['push', '--quiet', '-u', remote, branch], PUSH_TIMEOUT_MS);
    return { ok: true, pushedTo: `${remote}/${branch}` };
  });
}

/**
 * Fast-forward the current branch to its upstream. Never merges or rebases:
 * a branch that diverged is refused (`diverged`), and git itself refuses to
 * overwrite uncommitted changes (`dirty`), so nothing local is ever lost.
 */
export async function pullWorkspace(
  workspaceService: WorkspaceService,
  workspaceId: string,
): Promise<GitActionResult> {
  const cwd = await workspacePath(workspaceService, workspaceId);
  if (!cwd) return { ok: false, error: 'workspace-not-found' };
  return withRepoLock(cwd, async () => {
    let upstream = '';
    try {
      upstream = (
        await runGitWrite(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
      ).trim();
    } catch {
      return { ok: false, error: 'no-upstream' };
    }
    const before = (await runGitWrite(cwd, ['rev-parse', 'HEAD'])).trim();
    await runGitWrite(
      cwd,
      ['-c', 'pull.rebase=false', 'pull', '--ff-only', '--quiet'],
      PUSH_TIMEOUT_MS,
    );
    const pulled = Number(
      (await runGitWrite(cwd, ['rev-list', '--count', `${before}..HEAD`])).trim() || 0,
    );
    return { ok: true, pulled, pulledFrom: upstream };
  });
}

const MAX_LOG = 30;

/** Recent commit subjects — what a commit-message writer matches the style of. */
export async function readGitLog(
  workspaceService: WorkspaceService,
  workspaceId: string,
  limit = 10,
): Promise<GitLogResult> {
  const cwd = await workspacePath(workspaceService, workspaceId);
  if (!cwd) return { ok: false, error: 'workspace-not-found' };
  const count = Math.max(1, Math.min(MAX_LOG, Math.floor(limit) || 10));
  try {
    const out = await runGit(cwd, ['log', '--no-color', '--format=%h%x1f%s', '-n', String(count)]);
    const commits = out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash = '', subject = ''] = line.split('\x1f');
        return { hash, subject };
      });
    return { ok: true, commits };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not a git repository/i.test(message)) return { ok: false, error: 'not-a-repo' };
    // A repository without commits has no log yet.
    if (/does not have any commits|bad default revision/i.test(message)) return { ok: true, commits: [] };
    return { ok: false, error: 'git-failed' };
  }
}

export async function listBranches(
  workspaceService: WorkspaceService,
  workspaceId: string,
): Promise<GitBranchesResult> {
  const cwd = await workspacePath(workspaceService, workspaceId);
  if (!cwd) return { ok: false, error: 'workspace-not-found' };
  try {
    const [head, refs] = await Promise.all([
      runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'HEAD'),
      runGit(cwd, [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname)%1f%(refname:short)%1f%(upstream:short)',
        'refs/heads',
        'refs/remotes',
      ]),
    ]);
    const local: { name: string; upstream: string | null }[] = [];
    const remote: string[] = [];
    for (const line of refs.split('\n')) {
      if (!line) continue;
      const [full = '', short = '', upstream = ''] = line.split('\x1f');
      if (full.startsWith('refs/heads/')) local.push({ name: short, upstream: upstream || null });
      else if (full.startsWith('refs/remotes/') && !full.endsWith('/HEAD')) remote.push(short);
    }
    const localNames = new Set(local.map((branch) => branch.name));
    const tracked = new Set(local.map((branch) => branch.upstream).filter(Boolean));
    const current = head.trim();
    return {
      ok: true,
      current: current === 'HEAD' ? null : current,
      local,
      remote: remote.filter(
        (ref) => !tracked.has(ref) && !localNames.has(ref.slice(ref.indexOf('/') + 1)),
      ),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: /not a git repository/i.test(message) ? 'not-a-repo' : 'git-failed' };
  }
}

/**
 * Switch branches without ever discarding work: `git switch` refuses when
 * uncommitted changes would be overwritten. `create` starts a new branch at
 * HEAD; `remote` (`origin/feature`) checks out a local branch tracking it.
 */
export async function switchBranch(
  workspaceService: WorkspaceService,
  workspaceId: string,
  target: { branch?: string; remote?: string; create?: boolean },
): Promise<GitActionResult> {
  const cwd = await workspacePath(workspaceService, workspaceId);
  if (!cwd) return { ok: false, error: 'workspace-not-found' };
  return withRepoLock(cwd, async () => {
    if (target.remote) {
      const remotes = (await runGitWrite(cwd, ['branch', '-r', '--format=%(refname:short)']))
        .split('\n')
        .filter(Boolean);
      if (!remotes.includes(target.remote)) return { ok: false, error: 'invalid-branch' };
      await runGitWrite(cwd, ['switch', '--quiet', '--track', target.remote]);
      return { ok: true };
    }
    const name = (target.branch ?? '').trim();
    try {
      await runGitWrite(cwd, ['check-ref-format', '--branch', name]);
    } catch {
      return { ok: false, error: 'invalid-branch' };
    }
    if (name.startsWith('-')) return { ok: false, error: 'invalid-branch' };
    await runGitWrite(cwd, target.create ? ['switch', '--quiet', '-c', name] : ['switch', '--quiet', name]);
    return { ok: true };
  });
}

/**
 * Read-only `git diff` for the review panel. Runs in main because the workspace
 * lives there; the renderer only ever names the workspace, never a path.
 */
export function registerGitIpc(workspaceService: WorkspaceService): void {
  ipcMain.handle('pi:git:diff', async (event, payload: unknown) => {
    assertHostWindow(event);
    const workspaceId = (payload as { workspaceId?: unknown } | undefined)?.workspaceId;
    if (typeof workspaceId !== 'string' || !workspaceId) {
      return { ok: false, error: 'bad-request' } satisfies GitDiffResult;
    }
    return readWorkspaceDiff(workspaceService, workspaceId);
  });
}
