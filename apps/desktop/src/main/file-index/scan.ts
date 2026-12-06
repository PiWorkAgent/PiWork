import type { Dirent } from 'node:fs';
import { opendir, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { IGNORED_DIR_NAMES } from '@pi/sdk-wrapper';

export interface ScannedFile {
  /** Absolute path. */
  path: string;
  /** Workspace-relative path, POSIX separators. */
  relPath: string;
  size: number;
  mtime: number;
}

const EXTRA_IGNORED_DIRS = new Set([
  'build', 'out', 'coverage', 'target', 'vendor', 'Pods', 'DerivedData',
  'venv', 'tmp', 'temp', 'logs', 'bower_components', 'jspm_packages',
]);

/** OS/editor litter that carries no retrievable content. */
const IGNORED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized']);

const MAX_FILES = 4_000;
const MAX_DEPTH = 12;
/** Files above this size are indexed by name only — reading them is not worth it. */
const MAX_READ_SIZE = 20 * 1024 * 1024;

function ignoredDir(name: string): boolean {
  // Hidden directories carry tool state (.git, .venv, .cache), not workspace
  // content. A dotfile at file level (e.g. .env) is still indexed.
  return name.startsWith('.') || IGNORED_DIR_NAMES.has(name) || EXTRA_IGNORED_DIRS.has(name);
}

/**
 * Walk one workspace, shallow-first, with hard caps.
 *
 * Shallow-first matters: on the first run the summarizer only handles a
 * bounded number of files, and the root's README/entry points are worth more
 * than a deeply nested test fixture.
 */
export async function scanWorkspace(
  workspacePath: string,
  options: { maxFiles?: number } = {},
): Promise<ScannedFile[]> {
  const root = resolve(workspacePath);
  const maxFiles = options.maxFiles ?? MAX_FILES;
  const files: ScannedFile[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (files.length >= maxFiles || depth > MAX_DEPTH) return;
    let entries: Dirent[];
    try {
      const handle = await opendir(dir);
      entries = [];
      for await (const entry of handle) entries.push(entry);
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (!entry.isFile() || IGNORED_FILE_NAMES.has(entry.name)) continue;
      const full = join(dir, entry.name);
      try {
        const st = await stat(full);
        files.push({ path: full, relPath: relativePosix(root, full), size: st.size, mtime: Math.round(st.mtimeMs) });
      } catch {
        continue;
      }
    }

    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (!entry.isDirectory() || ignoredDir(entry.name)) continue;
      await walk(join(dir, entry.name), depth + 1);
    }
  };

  await walk(root, 0);
  files.sort((a, b) => depthOf(a.relPath) - depthOf(b.relPath) || a.relPath.localeCompare(b.relPath));
  return files;
}

export function relativePosix(root: string, fullPath: string): string {
  const rootPath = resolve(root);
  const relative = resolve(fullPath).slice(rootPath.length);
  return relative.replace(/^[\\/]+/, '').split(sep).join('/');
}

function depthOf(relPath: string): number {
  return relPath.split('/').length;
}
