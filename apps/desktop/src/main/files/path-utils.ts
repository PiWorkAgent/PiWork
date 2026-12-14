import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

/** True when `child` is `parent` or lives under it (either separator). */
export function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** Resolve an absolute or workspace-relative path against the workspace root. */
export function resolveWorkspacePath(root: string, path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(root, path);
}

/**
 * realpath for a path that may not exist yet (a file the editor is creating):
 * the existing ancestor is resolved, the missing tail is kept verbatim.
 */
function realpathLoose(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(current.slice(parent.length).replace(/^[/\\]/, ''));
    current = parent;
  }
  try {
    current = realpathSync(current);
  } catch {
    // Keep the lexical path; the caller still gets the lexical check.
  }
  return tail.length > 0 ? resolve(current, ...tail) : current;
}

/**
 * The trust boundary for `workspace.file.*`: the target must be a file inside
 * the workspace both lexically (`..`) and after resolving symlinked ancestors.
 * Returns the resolved absolute path.
 */
export function assertInsideWorkspace(root: string, path: string): string {
  const resolved = resolveWorkspacePath(root, path);
  if (!isWithin(resolved, resolve(root)) || resolved === resolve(root)) {
    throw new Error(`workspace.file: path escapes the workspace: ${path}`);
  }
  if (!isWithin(realpathLoose(resolved), realpathLoose(root))) {
    throw new Error(`workspace.file: symlink escapes the workspace: ${path}`);
  }
  return resolved;
}
