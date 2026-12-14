import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import type { PluginManifest, ProcessContribution } from '@pi/types';
import type {
  SubprocessExitEvent,
  SubprocessListResult,
  SubprocessOutputEvent,
  SubprocessSpawnParams,
  SubprocessSpawnResult,
  SubprocessWriteResult,
} from '@pi/types';

/** One write frame; a language server message is far below this. */
const MAX_WRITE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_INSTANCES = 2;

interface Session {
  sessionId: string;
  pluginId: string;
  processId: string;
  workspaceId?: string;
  pid: number;
  child: ChildProcessWithoutNullStreams;
  seq: number;
}

interface ManagerDeps {
  /** Deliver a host event to ONE plugin's backend. */
  send: (pluginId: string, event: string, data: unknown) => void;
  resolveWorkspaceRoot?: (workspaceId: string) => Promise<string | null>;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function findOnPath(executable: string): string | null {
  if (executable.includes('/') || executable.includes('\\')) {
    return existsSync(executable) ? resolve(executable) : null;
  }
  const pathEntries = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
      : [''];
  for (const dir of pathEntries) {
    for (const ext of exts) {
      const candidate = join(dir, executable + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Managed child processes for plugins (protocol 12).
 *
 * The host — not the plugin — decides what may run: only `contributes.processes`
 * entries, with declared args, no shell, and a workspace or plugin cwd. Output
 * and exit are relayed to the owning backend as `subprocess.*` host events;
 * disabling, uninstalling or crashing that backend kills every session it
 * started.
 */
export class ProcessManager {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly deps: ManagerDeps) {}

  private declaredProcess(
    manifest: PluginManifest,
    processId: string,
  ): ProcessContribution {
    const spec = (manifest.contributes?.processes ?? []).find(
      (candidate) => candidate.id === processId,
    );
    if (!spec) throw new Error(`subprocess: process "${processId}" is not declared`);
    return spec;
  }

  private countFor(pluginId: string, processId: string): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.pluginId === pluginId && session.processId === processId) count += 1;
    }
    return count;
  }

  async spawn(
    pluginId: string,
    pluginRoot: string,
    manifest: PluginManifest,
    params: SubprocessSpawnParams,
  ): Promise<SubprocessSpawnResult> {
    const processId = String(params.processId ?? '');
    if (!processId) throw new Error('subprocess.spawn: missing processId');
    const spec = this.declaredProcess(manifest, processId);
    const limit = spec.maxInstances ?? DEFAULT_MAX_INSTANCES;
    if (this.countFor(pluginId, processId) >= limit) {
      throw new Error(`subprocess.spawn: ${processId} is at its ${limit}-instance limit`);
    }

    let workspaceRoot: string | null = null;
    if (spec.cwd === 'workspace') {
      const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
      if (!workspaceId) throw new Error('subprocess.spawn: this process requires a workspace');
      workspaceRoot = (await this.deps.resolveWorkspaceRoot?.(workspaceId)) ?? null;
      if (!workspaceRoot) {
        throw new Error(`subprocess.spawn: unknown workspace "${workspaceId}"`);
      }
    }

    let command: string;
    let args: string[];
    let env: NodeJS.ProcessEnv;

    if (spec.command === 'node') {
      if (!spec.entry) throw new Error('subprocess.spawn: node process has no entry');
      const entry = resolve(pluginRoot, spec.entry);
      if (!isInside(pluginRoot, entry)) {
        throw new Error('subprocess.spawn: entry escapes the plugin root');
      }
      if (!existsSync(entry)) {
        throw new Error(`process-unavailable: ${spec.entry} not found in the plugin`);
      }
      command = process.execPath;
      args = [entry, ...(spec.args ?? [])];
      env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...spec.env };
    } else if (spec.command === 'system') {
      if (!spec.executable) throw new Error('subprocess.spawn: system process has no executable');
      const found = findOnPath(spec.executable);
      if (!found) {
        throw new Error(`process-unavailable: ${spec.executable} not found on PATH`);
      }
      command = found;
      args = spec.args ?? [];
      env = { ...process.env, ...spec.env };
    } else {
      throw new Error('subprocess.spawn: downloaded artifacts are not supported yet');
    }

    const cwd = workspaceRoot ?? pluginRoot;
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (!child.pid) {
      throw new Error(`process-unavailable: could not start ${command}`);
    }

    const sessionId = randomUUID();
    const session: Session = {
      sessionId,
      pluginId,
      processId,
      workspaceId: workspaceRoot ?? undefined,
      pid: child.pid,
      child,
      seq: 0,
    };
    this.sessions.set(sessionId, session);

    const relay = (channel: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const event: SubprocessOutputEvent = {
        sessionId,
        seq: (session.seq += 1),
        dataB64: chunk.toString('base64'),
      };
      this.deps.send(pluginId, channel === 'stdout' ? 'subprocess.stdout' : 'subprocess.stderr', event);
    };
    child.stdout.on('data', relay('stdout'));
    child.stderr.on('data', relay('stderr'));
    child.on('error', (error) => {
      this.deps.send(pluginId, 'subprocess.stderr', {
        sessionId,
        seq: (session.seq += 1),
        dataB64: Buffer.from(String(error.message), 'utf8').toString('base64'),
      });
    });
    child.on('exit', (code, signal) => {
      this.sessions.delete(sessionId);
      const event: SubprocessExitEvent = { sessionId, code, signal };
      this.deps.send(pluginId, 'subprocess.exit', event);
    });

    return { sessionId, pid: child.pid, command };
  }

  write(pluginId: string, sessionId: string, dataB64: string): SubprocessWriteResult {
    const session = this.sessions.get(sessionId);
    if (!session || session.pluginId !== pluginId) {
      throw new Error('subprocess.write: unknown session');
    }
    const data = Buffer.from(dataB64, 'base64');
    if (data.length > MAX_WRITE_BYTES) {
      throw new Error('subprocess.write: frame too large');
    }
    session.child.stdin.write(data);
    return { bytes: data.length };
  }

  kill(pluginId: string, sessionId: string, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.pluginId !== pluginId) return;
    try {
      session.child.kill(signal);
    } catch {
      // Already gone.
    }
  }

  list(pluginId: string): SubprocessListResult {
    const sessions = [...this.sessions.values()]
      .filter((session) => session.pluginId === pluginId)
      .map((session) => ({
        sessionId: session.sessionId,
        processId: session.processId,
        pid: session.pid,
        workspaceId: session.workspaceId,
      }));
    return { sessions };
  }

  killPlugin(pluginId: string): void {
    for (const [sessionId, session] of this.sessions) {
      if (session.pluginId !== pluginId) continue;
      try {
        session.child.kill('SIGTERM');
      } catch {
        // Already gone.
      }
      this.sessions.delete(sessionId);
    }
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      try {
        session.child.kill('SIGTERM');
      } catch {
        // Already gone.
      }
    }
    this.sessions.clear();
  }
}
