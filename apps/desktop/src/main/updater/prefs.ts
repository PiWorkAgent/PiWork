/**
 * 设置 → 关于 → 更新方式, persisted in userData.
 *
 * Main reads this before it fires the launch check, so the value must be known
 * without a renderer round-trip. The file is small and host-authored, like
 * tool-settings.json and network.json next to it.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { UpdateMode, UpdatePrefs } from '@pi/types';

const STORAGE_VERSION = 1;

/** Default for a fresh install: the user asked for updates to arrive on their own. */
export const DEFAULT_UPDATE_MODE: UpdateMode = 'auto';

const MODES: readonly UpdateMode[] = ['auto', 'manual'];

export function isUpdateMode(raw: unknown): raw is UpdateMode {
  return typeof raw === 'string' && (MODES as readonly string[]).includes(raw);
}

interface StoredFile {
  version?: number;
  mode?: unknown;
}

export class UpdatePrefsService {
  private readonly file: string;
  private prefs: UpdatePrefs;

  constructor(file: string) {
    this.file = file;
    this.prefs = this.load();
  }

  get(): UpdatePrefs {
    return { ...this.prefs };
  }

  /**
   * Apply a patch from the renderer. Unknown shapes and unknown modes leave the
   * current value alone — a renderer typo must not silently switch the app to
   * a mode that skips updates.
   */
  set(raw: unknown): UpdatePrefs {
    const mode = (raw as { mode?: unknown } | undefined)?.mode;
    if (isUpdateMode(mode) && mode !== this.prefs.mode) {
      this.prefs = { mode };
      this.save();
    }
    return this.get();
  }

  private load(): UpdatePrefs {
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, 'utf-8')) as StoredFile;
        if (parsed?.version === STORAGE_VERSION) {
          if (isUpdateMode(parsed.mode)) return { mode: parsed.mode };
          // An earlier build had a third "notify" mode; it was a launch check
          // that did not download, which is 自动更新 minus the useful part.
          // Such a file (never shipped, but possible in a dev profile) lands
          // on the default rather than being ignored as corrupt.
          if (parsed.mode === 'notify') return { mode: DEFAULT_UPDATE_MODE };
        }
      }
    } catch (err) {
      console.warn('[update] settings read failed:', err);
    }
    return { mode: DEFAULT_UPDATE_MODE };
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(
        tmp,
        JSON.stringify({ version: STORAGE_VERSION, mode: this.prefs.mode }, null, 2),
        'utf-8',
      );
      renameSync(tmp, this.file);
    } catch (err) {
      console.warn('[update] settings write failed:', err);
    }
  }
}
