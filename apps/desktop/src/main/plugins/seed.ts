import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import type { PluginManifest } from '@pi/types';
import { isSafePluginId, isSafePluginVersion, type PluginRegistry } from './registry';

/**
 * First-party plugin seeding (Phase 5).
 *
 * The installer carries built copies of the first-party plugins (the code
 * editor and the 改动 panel) under `<resources>/plugin-seed/<id>`. On launch
 * each is copied into the USER plugins root — a real install, not a
 * lower-priority `builtin` root — so the user can disable, update, roll back
 * and uninstall it exactly like any market plugin. Two rules keep that honest:
 *
 * - Never overwrite: an existing directory is the user's copy, at whatever
 *   version their updates/rollbacks left it.
 * - Never resurrect: `_state.json#uninstalled` records a deliberate removal,
 *   so the seed does not undo it on the next launch. 恢复默认插件 clears that
 *   record and seeds again.
 */

export interface SeedOutcome {
  seeded: string[];
  skipped: Array<{ id: string; reason: 'installed' | 'uninstalled' | 'invalid' }>;
}

/** The packaged seed directory, or `PI_PLUGIN_SEED_DIR` for a local build. */
export function bundledSeedRoot(): string | null {
  const override = process.env.PI_PLUGIN_SEED_DIR;
  if (override && existsSync(override)) return override;
  try {
    const bundled = join(process.resourcesPath, 'plugin-seed');
    return seedCandidates(bundled).length > 0 ? bundled : null;
  } catch {
    // `resourcesPath` is undefined in some test hosts.
    return null;
  }
}

function readSeedManifest(dir: string): PluginManifest | null {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')) as PluginManifest;
    if (!isSafePluginId(manifest.id) || !isSafePluginVersion(manifest.version)) return null;
    return manifest;
  } catch {
    return null;
  }
}

/**
 * Plugin directories inside a seed root: the root itself when it holds a
 * manifest (a single-plugin `PI_PLUGIN_SEED_DIR`), otherwise every child that
 * does — the packaged layout. Dot-directories and `node_modules` are never plugins.
 */
export function seedCandidates(seedRoot: string): string[] {
  if (existsSync(join(seedRoot, 'manifest.json'))) return [seedRoot];
  const out: string[] = [];
  let entries: import('fs').Dirent[];
  try {
    entries = readdirSync(seedRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const dir = join(seedRoot, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(dir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (isDir && existsSync(join(dir, 'manifest.json'))) out.push(dir);
  }
  return out;
}

/** Every plugin the bundled seed carries, with its packaged version. */
export function listBundledSeeds(
  seedRoot: string | null = bundledSeedRoot(),
): Array<{ id: string; version: string; dir: string }> {
  if (!seedRoot) return [];
  const out: Array<{ id: string; version: string; dir: string }> = [];
  for (const dir of seedCandidates(seedRoot)) {
    const manifest = readSeedManifest(dir);
    if (manifest) out.push({ id: manifest.id, version: manifest.version, dir });
  }
  return out;
}

/**
 * Copy every bundled first-party plugin that is not installed and not
 * explicitly uninstalled. Idempotent: a second launch finds the directories
 * in place and copies nothing. `only` restricts the run to one id (used by
 * 恢复默认插件).
 *
 * Synchronous on purpose: this runs before the registry's first scan, and the
 * scan must see the seeded directories. The copy is a local directory read,
 * measured in the hundreds of milliseconds once per install.
 */
export function seedBundledPlugins(
  registry: PluginRegistry,
  seedRoot: string | null = bundledSeedRoot(),
  options: { only?: string } = {},
): SeedOutcome {
  const outcome: SeedOutcome = { seeded: [], skipped: [] };
  if (!seedRoot) return outcome;

  for (const dir of seedCandidates(seedRoot)) {
    const manifest = readSeedManifest(dir);
    if (!manifest) {
      outcome.skipped.push({ id: dir, reason: 'invalid' });
      continue;
    }
    const { id, version } = manifest;
    if (options.only && options.only !== id) continue;

    const target = join(registry.pluginsRoot, id);
    if (existsSync(target)) {
      outcome.skipped.push({ id, reason: 'installed' });
      continue;
    }
    if (registry.wasUninstalled(id)) {
      outcome.skipped.push({ id, reason: 'uninstalled' });
      continue;
    }

    try {
      mkdirSync(registry.pluginsRoot, { recursive: true });
      cpSync(dir, target, { recursive: true, force: true });
      registry.markSeeded(id, version);
      outcome.seeded.push(id);
    } catch (err) {
      // A failed seed must not stop the app booting; the plugin simply is not
      // installed and the settings row offers 恢复默认插件.
      console.warn(
        `[plugins] seed ${id} failed:`,
        err instanceof Error ? err.message : err,
      );
      outcome.skipped.push({ id, reason: 'invalid' });
    }
  }
  return outcome;
}
