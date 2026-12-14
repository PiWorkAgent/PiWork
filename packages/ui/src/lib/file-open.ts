/**
 * How a file opens, and the user's per-extension overrides.
 *
 * The default follows the platform convention (VS Code, JetBrains): text opens
 * in the text editor, everything else goes to a viewer if one claims it and to
 * the system otherwise. The viewer is never an exclusive path — it is the
 * default for non-text, and an explicit action for text.
 */

export type FileOpenChoice = 'editor' | 'viewer' | 'system';

const STORAGE_KEY = 'piwork.file-open-preferences';

/** `.md` → `.md`; `Makefile` / `.gitignore` → `''` (same rule as isTextPath). */
export function extensionKey(filePath: string): string {
  const name = filePath.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

function readPreferences(): Record<string, FileOpenChoice> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, FileOpenChoice> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value === 'editor' || value === 'viewer' || value === 'system') out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function getFileOpenChoice(filePath: string): FileOpenChoice | undefined {
  return readPreferences()[extensionKey(filePath)];
}

export function setFileOpenChoice(filePath: string, choice: FileOpenChoice): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const preferences = readPreferences();
    preferences[extensionKey(filePath)] = choice;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // Storage full or disabled — the click still opens the file; the default
    // simply does not stick.
  }
}

/**
 * Pure routing decision. `hasPreview` is meaningless for text (the editor is
 * always available) but decides the fallback for non-text and for an explicit
 * "viewer" choice on a file no viewer claims.
 */
export function decideFileOpen(input: {
  isText: boolean;
  preference?: FileOpenChoice;
  hasPreview: boolean;
}): FileOpenChoice {
  const { isText, preference, hasPreview } = input;
  if (preference === 'system') return 'system';
  if (preference === 'editor') return isText ? 'editor' : hasPreview ? 'viewer' : 'system';
  if (preference === 'viewer') return hasPreview ? 'viewer' : isText ? 'editor' : 'system';
  return isText ? 'editor' : hasPreview ? 'viewer' : 'system';
}
