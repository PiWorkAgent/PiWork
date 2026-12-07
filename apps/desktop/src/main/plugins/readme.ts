/**
 * Plugin documentation for the plugin center's details view.
 *
 * Two sources, one shape:
 *
 * - an installed plugin reads README.md / README.en.md / PLUGIN.md from its
 *   own root — fresh for dev checkouts and available offline;
 * - a market entry that is not installed reads the same file from the
 *   `owner/repo/tag` its release URL already points at. The tag is the
 *   version being offered, so the document always describes that version.
 *
 * The renderer cannot do either: its CSP allows `connect-src 'self'` and it
 * has no filesystem access, so both paths live in main behind one IPC reply.
 */
import { app, net } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { MarketEntry, PluginReadmeResult } from '@pi/types';

export type ReadmeLanguage = 'zh' | 'en';

const MAX_README_BYTES = 256 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

/** Same order for both sources; the UI language decides which comes first. */
const CANDIDATES: Record<ReadmeLanguage, string[]> = {
  zh: ['README.md', 'README.en.md', 'PLUGIN.md'],
  en: ['README.en.md', 'README.md', 'PLUGIN.md'],
};

/**
 * `owner/repo/tag` from a GitHub release asset URL — the shape release.mjs
 * writes (`.../releases/download/<tag>/<file>.zip`). Anything else (a local
 * mirror, a private host) is not derivable; the caller falls back instead of
 * guessing a URL.
 */
export function parseGithubReleaseUrl(
  raw: string,
): { owner: string; repo: string; tag: string } | null {
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/download\/([^/?#]+)\//.exec(
      raw.trim(),
    );
  if (!match) return null;
  try {
    return { owner: match[1], repo: match[2], tag: decodeURIComponent(match[3]) };
  } catch {
    return null;
  }
}

function githubBlobUrl(
  gh: { owner: string; repo: string; tag: string },
  file: string,
): string {
  return `https://github.com/${gh.owner}/${gh.repo}/blob/${encodeURIComponent(gh.tag)}/${file}`;
}

/** Read the first documentation file that exists under an installed plugin root. */
export function readLocalReadme(
  rootPath: string,
  language: ReadmeLanguage = 'zh',
): PluginReadmeResult {
  const root = resolve(rootPath);
  for (const file of CANDIDATES[language]) {
    // The list is fixed, but resolve+prefix still guards a future caller that
    // passes something other than a leaf name.
    const full = resolve(root, file);
    if (full !== root && !full.startsWith(root + sep)) continue;
    try {
      const bytes = readFileSync(full);
      if (bytes.length === 0) continue;
      return {
        ok: true,
        file,
        markdown: bytes.subarray(0, MAX_README_BYTES).toString('utf-8'),
      };
    } catch {
      // Missing or unreadable — try the next candidate.
    }
  }
  return { ok: false, error: 'no documentation shipped with this plugin' };
}

/**
 * Read a market entry's documentation from its GitHub release tag.
 *
 * Successes are cached in memory and on disk keyed by `id@version:lang`; the
 * content is version-pinned, so a cache hit never describes a different
 * version. Failures are not cached — a flaky network must not stick.
 */
export async function readMarketReadme(
  entry: MarketEntry,
  language: ReadmeLanguage = 'zh',
): Promise<PluginReadmeResult> {
  const key = `${entry.id}@${entry.version}:${language}`;
  const cached = memoryCache.get(key) ?? readDiskCache(key);
  if (cached) {
    memoryCache.set(key, cached);
    return cached;
  }
  const pending = inflight.get(key);
  if (pending) return pending;

  const task = fetchMarketReadme(entry, language)
    .then((result) => {
      if (result.ok) {
        memoryCache.set(key, result);
        writeDiskCache(key, result);
      }
      return result;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, task);
  return task;
}

const memoryCache = new Map<string, PluginReadmeResult>();
const inflight = new Map<string, Promise<PluginReadmeResult>>();

async function fetchMarketReadme(
  entry: MarketEntry,
  language: ReadmeLanguage,
): Promise<PluginReadmeResult> {
  const gh = parseGithubReleaseUrl(entry.url);
  if (!gh) {
    return { ok: false, error: 'this market source is not hosted on GitHub' };
  }
  let lastError = 'documentation not found';
  for (const file of CANDIDATES[language]) {
    const url = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${encodeURIComponent(gh.tag)}/${file}`;
    try {
      const markdown = await fetchText(url);
      if (!markdown.trim()) continue;
      return { ok: true, markdown, file, url: githubBlobUrl(gh, file) };
    } catch (err) {
      lastError = errorText(err);
    }
  }
  return { ok: false, error: lastError, url: githubBlobUrl(gh, CANDIDATES[language][0]) };
}

async function fetchText(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await net.fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.subarray(0, MAX_README_BYTES).toString('utf-8');
  } finally {
    clearTimeout(timer);
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    return err.name === 'AbortError' ? 'request timed out' : err.message;
  }
  return String(err);
}

// ── disk cache (optional: a read-only profile must not break the view) ──

function cacheDir(): string {
  return join(app.getPath('userData'), 'plugin-readmes');
}

function cachePath(key: string): string {
  return join(cacheDir(), `${key.replace(/[^A-Za-z0-9.@_-]/g, '_')}.json`);
}

function readDiskCache(key: string): PluginReadmeResult | null {
  try {
    const data = JSON.parse(readFileSync(cachePath(key), 'utf-8')) as {
      file?: string;
      url?: string;
      markdown?: string;
    };
    if (typeof data.markdown !== 'string' || data.markdown.length === 0) return null;
    return { ok: true, markdown: data.markdown, file: data.file, url: data.url };
  } catch {
    return null;
  }
}

function writeDiskCache(key: string, result: PluginReadmeResult): void {
  try {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(
      cachePath(key),
      JSON.stringify({ file: result.file, url: result.url, markdown: result.markdown }),
    );
  } catch {
    // A cache is an optimisation; losing it only costs a refetch.
  }
}
