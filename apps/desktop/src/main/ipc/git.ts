import { execFile } from 'node:child_process';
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
  /** `git diff --no-color` output, working tree against the last commit. */
  diff?: string;
  truncated?: boolean;
  error?: 'not-a-repo' | 'git-failed' | 'workspace-not-found' | 'bad-request';
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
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
    let diff: string;
    try {
      // Against the last commit: includes staged and unstaged changes, which
      // is what "uncommitted" means to the reader.
      diff = await runGit(cwd, ['diff', '--no-color', 'HEAD', '--']);
    } catch {
      // A repository with no commits has no HEAD; the index diff still works.
      diff = await runGit(cwd, ['diff', '--no-color', '--']);
    }
    const truncated = diff.length > MAX_DIFF_CHARS;
    return {
      ok: true,
      diff: truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff,
      truncated,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: /not a git repository/i.test(message) ? 'not-a-repo' : 'git-failed',
    };
  }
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
