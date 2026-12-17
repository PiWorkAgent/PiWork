/**
 * GitHub download source (设置 → 通用 → 下载源).
 *
 * The plugin market and the in-app updater both download from github.com.
 * Behind a network where github.com is unreachable, the user can point the
 * app at a mirror prefix instead — the gh-proxy convention of putting the
 * prefix in front of the original URL (`https://<mirror>/https://github.com/...`).
 *
 * The mirror is only an alternate address for the same bytes: every consumer
 * still verifies downloads against the sha256 from the release/index, and
 * every lookup falls back to the original GitHub URL when the mirror fails.
 * The choice is stored in userData/download-source.json, next to network.json,
 * and read per request so changing it needs no restart.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DownloadSourceSettings, DownloadSourceState } from '@pi/types';

const STORAGE_VERSION = 1;

/**
 * The project's GitCode mirror: `github.com/PiWorkAgent/<repo>` maps to
 * `gitcode.com/Anthonybuer/<repo>`. Code, tags, each repo's latest release
 * assets and two small channel files are synced by
 * `.github/workflows/sync-gitcode.yml`:
 *   - PiWork: a `channel` release asset `latest.json` — updater manifest
 *   - PiWork-Registry: a `channel` release asset `index.json` — market index
 * They live on a `channel` release rather than raw.gitcode.com because that
 * host blocks text/json previews and returns an empty body for some files.
 */
export const GITCODE_OWNER = 'Anthonybuer';
export const GITCODE_GITHUB_OWNER = 'PiWorkAgent';
export const GITCODE_CHANNEL_TAG = 'channel';
export const GITCODE_UPDATE_MANIFEST_URL = `https://gitcode.com/${GITCODE_OWNER}/PiWork/releases/download/${GITCODE_CHANNEL_TAG}/latest.json`;
export const GITCODE_REGISTRY_INDEX_URL = `https://gitcode.com/${GITCODE_OWNER}/PiWork-Registry/releases/download/${GITCODE_CHANNEL_TAG}/index.json`;

export const DEFAULT_DOWNLOAD_SOURCE_SETTINGS: DownloadSourceSettings = {
  mode: 'github',
  mirror: '',
};

/**
 * Normalise a mirror prefix to `https://host[:port][/path]` without a trailing
 * slash. Rejects anything that is not a plain http(s) origin/path — a query,
 * fragment or credentials would silently produce broken download URLs.
 */
export function normalizeMirrorPrefix(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (!url.hostname) return null;
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

/**
 * Apply a renderer patch to the saved choice. Throws with a Chinese message
 * on bad input so the settings page can show it inline; the previous value is
 * kept by the service.
 */
export function sanitizeDownloadSourceSettings(
  raw: unknown,
  fallback: DownloadSourceSettings,
): DownloadSourceSettings {
  if (!raw || typeof raw !== 'object') throw new Error('下载源设置格式不正确');
  const patch = raw as { mode?: unknown; mirror?: unknown };

  let mode = fallback.mode;
  if (patch.mode !== undefined) {
    if (patch.mode !== 'github' && patch.mode !== 'gitcode' && patch.mode !== 'mirror') {
      throw new Error('不认识的下载源');
    }
    mode = patch.mode;
  }

  let mirror = fallback.mirror;
  if (patch.mirror !== undefined) {
    if (typeof patch.mirror !== 'string') throw new Error('镜像地址格式不正确');
    const trimmed = patch.mirror.trim();
    if (!trimmed) {
      if (mode === 'mirror') throw new Error('请填一个镜像地址');
      mirror = '';
    } else {
      const normalized = normalizeMirrorPrefix(trimmed);
      if (!normalized) throw new Error('看不懂这个镜像地址，需要以 http:// 或 https:// 开头');
      mirror = normalized;
    }
  }

  if (mode === 'mirror' && !mirror) throw new Error('请填一个镜像地址');
  return { mode, mirror };
}

/** Whether `url` is a GitHub-hosted address a mirror prefix can be put in front of. */
export function isGithubUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'github.com' ||
    host.endsWith('.github.com') ||
    host === 'githubusercontent.com' ||
    host.endsWith('.githubusercontent.com')
  );
}

/**
 * The GitCode mirror address for a PiWork GitHub URL, or null when the URL is
 * not one the mirror hosts. Only the project org is mapped — third-party
 * GitHub URLs stay on GitHub.
 */
export function gitcodeUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (host === 'github.com') {
    if (parts[0] !== GITCODE_GITHUB_OWNER || !parts[1]) return null;
    const repo = parts[1];
    // The registry index has no tag-pinned GitCode equivalent of
    // `releases/latest/download`; the sync keeps it on the channel release.
    if (
      repo === 'PiWork-Registry' &&
      parts.length === 6 &&
      parts[2] === 'releases' &&
      parts[3] === 'latest' &&
      parts[4] === 'download' &&
      parts[5] === 'index.json'
    ) {
      return GITCODE_REGISTRY_INDEX_URL;
    }
    const rest = parts.slice(2).join('/');
    return `https://gitcode.com/${GITCODE_OWNER}/${repo}${rest ? `/${rest}` : ''}`;
  }
  if (host === 'raw.githubusercontent.com') {
    let segments: string[];
    try {
      segments = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      return null;
    }
    if (segments[0] !== GITCODE_GITHUB_OWNER || !segments[1] || segments.length < 4) return null;
    const repo = segments[1];
    const ref = segments[2];
    const filePath = segments.slice(3).map(encodeURIComponent).join('/');
    // raw.gitcode.com refuses text/json previews ("暂不支持预览"); the contents
    // API is public, returns the file base64-encoded, and readme.ts decodes it.
    return `https://api.gitcode.com/api/v5/repos/${GITCODE_OWNER}/${encodeURIComponent(repo)}/contents/${filePath}?ref=${encodeURIComponent(ref)}`;
  }
  return null;
}

/** The URL a mirror wants for `url`, or `url` unchanged when no mirror applies. */
export function rewriteGithubUrl(url: string, settings: DownloadSourceSettings): string {
  if (settings.mode === 'mirror') {
    if (!settings.mirror) return url;
    if (!isGithubUrl(url)) return url;
    return `${settings.mirror}/${url}`;
  }
  if (settings.mode === 'gitcode') {
    return gitcodeUrl(url) ?? url;
  }
  return url;
}

/**
 * Download addresses to try, in order. With a mirror configured and a GitHub
 * URL this is `[mirrored, original]`; otherwise just `[url]`. Non-GitHub URLs
 * are left alone.
 */
export function downloadUrls(url: string, settings: DownloadSourceSettings): string[] {
  const mirrored = rewriteGithubUrl(url, settings);
  return mirrored === url ? [url] : [mirrored, url];
}

interface StoredFile {
  version?: unknown;
  mode?: unknown;
  mirror?: unknown;
}

export function readDownloadSourceSettings(file: string): DownloadSourceSettings {
  if (!existsSync(file)) return { ...DEFAULT_DOWNLOAD_SOURCE_SETTINGS };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredFile;
    if (parsed?.version !== STORAGE_VERSION) return { ...DEFAULT_DOWNLOAD_SOURCE_SETTINGS };
    return sanitizeDownloadSourceSettings(parsed, DEFAULT_DOWNLOAD_SOURCE_SETTINGS);
  } catch (err) {
    console.warn('[download-source] unreadable download-source.json, using GitHub:', err);
    return { ...DEFAULT_DOWNLOAD_SOURCE_SETTINGS };
  }
}

export function writeDownloadSourceSettings(file: string, settings: DownloadSourceSettings): void {
  mkdirSync(dirname(file), { recursive: true });
  const body: StoredFile = {
    version: STORAGE_VERSION,
    mode: settings.mode,
    mirror: settings.mirror,
  };
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(body, null, 2), 'utf8');
  renameSync(tmp, file);
}

/** Main-process owner of the download source choice. */
export class DownloadSourceService {
  private settings: DownloadSourceSettings;
  private error: string | null = null;

  constructor(private readonly file: string) {
    this.settings = readDownloadSourceSettings(file);
  }

  state(): DownloadSourceState {
    return { settings: { ...this.settings }, error: this.error };
  }

  get(): DownloadSourceSettings {
    return { ...this.settings };
  }

  /** Validate, persist and activate. Never throws: bad input comes back as `error`. */
  update(raw: unknown): DownloadSourceState {
    try {
      const next = sanitizeDownloadSourceSettings(raw, this.settings);
      writeDownloadSourceSettings(this.file, next);
      this.settings = next;
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    }
    return this.state();
  }

  /** Candidate download URLs for `url`, mirror first and GitHub as fallback. */
  urls(url: string): string[] {
    return downloadUrls(url, this.settings);
  }

  /**
   * Candidate URLs for an update-check request. GitCode mode tries the
   * mirror's static release manifest first (the GitHub releases API has no
   * GitCode equivalent), then the API request itself.
   */
  checkUrls(apiUrl: string): string[] {
    const urls = this.urls(apiUrl);
    if (this.settings.mode === 'gitcode') return [GITCODE_UPDATE_MANIFEST_URL, ...urls];
    return urls;
  }

  /** The URL to display/use for `url` under the current choice. */
  rewrite(url: string): string {
    return rewriteGithubUrl(url, this.settings);
  }
}
