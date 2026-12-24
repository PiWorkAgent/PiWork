/**
 * Resolve the user's login-shell environment on macOS/Linux.
 *
 * Apps launched from Finder/Dock/Spotlight are started by launchd, not by a
 * shell, so they inherit a minimal PATH (`/usr/bin:/bin:/usr/sbin:/sbin`) and
 * never read `~/.zprofile` / `~/.zshrc`. Commands the agent runs (bash tool,
 * plugin backends) would then miss Homebrew/nvm/pyenv binaries such as `node`
 * or `pnpm`, even though the same command works when the app is started from a
 * terminal.
 *
 * VS Code and other Electron apps solve this the same way: run the user's
 * login shell once, ask for its environment, and merge the result into the
 * main process. We only fill in variables the process does not already have
 * and merge PATH entries (shell entries first, existing extras after), so an
 * app launched from a terminal keeps its own choices and a Finder launch gains
 * the user's PATH.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter } from 'node:path';

const START_MARKER = '__PI_SHELL_ENV_START__';
const END_MARKER = '__PI_SHELL_ENV_END__';
const DEFAULT_TIMEOUT_MS = 2_000;
const MAX_OUTPUT_BYTES = 1_048_576;
/** Shell state that must not leak into the app's environment. */
const SKIP_VARS = new Set(['PATH', 'PWD', 'OLDPWD', 'SHLVL', '_', 'TERM']);

export interface ShellEnvResult {
  shell: string;
  path: string;
  env: Record<string, string>;
}

/** Merge two PATH values: shell entries first, current-only entries after. */
export function mergeShellPath(
  currentPath: string | undefined,
  shellPath: string | undefined,
  separator: string = delimiter,
): string {
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const value of [shellPath ?? '', currentPath ?? '']) {
    for (const raw of value.split(separator)) {
      const entry = raw.trim();
      if (!entry || seen.has(entry)) continue;
      seen.add(entry);
      entries.push(entry);
    }
  }
  return entries.join(separator);
}

/**
 * Extract the `env -0` block between our markers. Output before the start
 * marker is shell startup noise (motd, plugin warnings) and is ignored.
 */
export function parseDelimitedEnv(output: string): Record<string, string> {
  const start = output.indexOf(START_MARKER);
  const end = output.lastIndexOf(END_MARKER);
  if (start < 0 || end <= start) return {};
  const body = output.slice(start + START_MARKER.length, end);
  const env: Record<string, string> = {};
  for (const entry of body.split('\0')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

function resolveShell(): string | undefined {
  if (process.platform === 'win32') return undefined;
  const fromEnv = process.env.SHELL?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates =
    process.platform === 'darwin'
      ? ['/bin/zsh', '/bin/bash', '/bin/sh']
      : ['/bin/bash', '/usr/bin/bash', '/bin/sh'];
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * Run the login shell once and read its environment. Resolves null on timeout,
 * spawn failure or missing markers — callers fall back to the inherited env.
 */
export function resolveLoginShellEnv(
  options: { shell?: string; timeoutMs?: number } = {},
): Promise<ShellEnvResult | null> {
  const shell = options.shell ?? resolveShell();
  if (!shell) return Promise.resolve(null);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    let output = '';
    let bytes = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: ShellEnvResult | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(
        shell,
        ['-i', '-l', '-c', `printf '${START_MARKER}'; /usr/bin/env -0; printf '${END_MARKER}'`],
        {
          env: { ...process.env, TERM: 'dumb' },
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
    } catch {
      finish(null);
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish(null);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        finish(null);
        return;
      }
      output += chunk.toString('utf8');
    });
    child.on('error', () => finish(null));
    child.on('close', () => {
      const env = parseDelimitedEnv(output);
      const path = env.PATH;
      finish(path ? { shell, path, env } : null);
    });
  });
}

/**
 * Merge the login shell's environment into `process.env`. Safe to call on
 * every platform: Windows already has its bundled shell and is a no-op.
 */
export async function applyLoginShellEnv(
  log: (message: string) => void = console.log,
): Promise<boolean> {
  if (process.platform === 'win32') return false;
  const resolved = await resolveLoginShellEnv();
  if (!resolved) return false;

  for (const [key, value] of Object.entries(resolved.env)) {
    if (SKIP_VARS.has(key)) continue;
    if (process.env[key] === undefined) process.env[key] = value;
  }
  const merged = mergeShellPath(process.env.PATH, resolved.path);
  process.env.PATH = merged;
  const count = merged.split(delimiter).filter(Boolean).length;
  log(`[shell-env] PATH resolved from ${resolved.shell} (${count} entries)`);
  return true;
}
