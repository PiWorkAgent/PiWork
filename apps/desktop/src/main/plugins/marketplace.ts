import { net } from 'electron';
import AdmZip from 'adm-zip';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'fs';
import { join, dirname, isAbsolute } from 'path';
import type { LocalPackageInfo, MarketEntry, MarketIndex, PluginManifest } from '@pi/types';
import { MIN_SUPPORTED_API_VERSION, PLUGIN_PROTOCOL_VERSION } from '@pi/types';
import type { PluginRegistry } from './registry';
import { satisfiesVersion } from './semver';
import { HOST_ENGINE_KEY, isSafePluginId, isSafePluginVersion } from './registry';
import { retryFs } from './fs-retry';

/**
 * The official registry: a static index published as an asset on the
 * `PiWork-Registry` repository's newest GitHub release. It is an AGGREGATE —
 * one entry per plugin, each pointing at that plugin's own repository release.
 * `releases/latest/download` redirects to the asset of the latest stable
 * release, so the URL is stable across releases; downloads go through the
 * plain web endpoint, not the GitHub API, so there is no unauthenticated rate
 * limit to exhaust.
 *
 * Overridden by `PI_PLUGIN_REGISTRY` or `_state.json#registry` for dev, a
 * mirror, or a private registry.
 */
export const DEFAULT_REGISTRY_URL =
  'https://github.com/PiWorkAgent/PiWork-Registry/releases/latest/download/index.json';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Abandon a download that has received nothing for this long. */
const DOWNLOAD_IDLE_MS = 30_000;

/** Push progress to the renderer at most this often (IPC + React churn). */
const PROGRESS_THROTTLE_MS = 150;

/** `total` is 0 when the server did not send Content-Length. */
type DownloadProgressListener = (received: number, total: number) => void;

export interface StageInstallOptions {
  /** User cancel (the plugin center's 取消 button). */
  signal?: AbortSignal;
  onProgress?: DownloadProgressListener;
}

/**
 * A silent attempt is retried on a fresh connection. Three goes, because on a
 * congested link the failure is usually the edge the request landed on — a
 * different one often answers — while each dead attempt costs only the idle
 * timeout before the next starts.
 */
const DOWNLOAD_ATTEMPTS = 3;

/** Pause between attempts, so a struggling server is not hammered. */
const DOWNLOAD_RETRY_DELAY_MS = 1_000;

/**
 * Whether a failed fetch looks like a dead connection rather than an answer
 * from the server. `net.fetch` reports transport failures as `net::ERR_*`; the
 * stall guard above reports itself as "stalled". An HTTP status or a bad
 * payload is the server's answer and must not be retried.
 */
export function isRetryableNetworkError(err: unknown): boolean {
  return /stalled|net::ERR_/i.test(errorText(err));
}

/**
 * Catalog entry URLs may be relative: a bundled market ships its zips beside
 * the index, and the index cannot know the install path ahead of time (and a
 * hosted market may want to move its zips with the index — including a
 * GitHub release, where the index and its zips are sibling assets of the same
 * tag). Absolute paths and full URLs pass through untouched.
 */
export function resolveEntryUrl(indexUrl: string, url: string): string {
  if (isAbsolute(url) || /^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (/^https?:/i.test(indexUrl)) {
    try {
      return new URL(url, indexUrl).toString();
    } catch {
      /* malformed base — fall through to the path join */
    }
  }
  return join(dirname(indexUrl), url);
}

/**
 * Resolve an entry's declared README URLs against the index they came from.
 *
 * Non-string or empty values are dropped rather than passed on: a malformed
 * entry must degrade to the derived GitHub location, not to a fetch of
 * `undefined`. No usable value at all means the field is absent, which is how
 * older and third-party indexes look.
 */
function resolveReadmeUrls(
  readme: MarketEntry['readme'],
  indexUrl: string,
): MarketEntry['readme'] {
  if (!readme || typeof readme !== 'object') return undefined;
  const resolved: { zh?: string; en?: string } = {};
  for (const language of ['zh', 'en'] as const) {
    const value = readme[language];
    if (typeof value === 'string' && value.trim()) {
      resolved[language] = resolveEntryUrl(indexUrl, value.trim());
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

/**
 * Permissions the package declares that the catalog entry did not.
 *
 * The consent dialog is built from `MarketEntry.permissions` (the catalog),
 * while the host enforces `manifest.permissions` from inside the zip
 * (capability-hub). For the official registry the two are generated from the
 * same manifest, so they agree. A third-party entry can UNDER-report — the
 * user then consents to less than the plugin actually gets, which is the one
 * failure mode this check closes.
 *
 * Exact strings, not base names: scoped `network:api.example.com` and unscoped
 * `network` are different grants, so they must not be treated as equal.
 */
export function undeclaredPermissions(
  entryPermissions: string[] | undefined,
  manifestPermissions: string[] | undefined,
): string[] {
  const declared = new Set(entryPermissions ?? []);
  return [...new Set(manifestPermissions ?? [])].filter((p) => !declared.has(p)).sort();
}

/**
 * Read a plugin package's manifest without extracting anything.
 *
 * Same layout rule as `findPluginRoot`: `manifest.json` at the zip root, or
 * under a single wrapping directory. Reading it in place is what lets the
 * plugin center show the package's real name, version and permissions BEFORE
 * a byte lands in the plugins root — a local package has no catalog entry to
 * describe it, so the manifest is the only source for the consent dialog.
 *
 * Returns the manifest and the package-relative root prefix (`''` or the
 * wrapper directory, no trailing slash), which the caller needs to resolve
 * `backend` and other relative paths inside the archive.
 */
export function readManifestFromZip(bytes: Buffer): { manifest: PluginManifest; root: string } {
  return zipManifest(new AdmZip(bytes));
}

function zipManifest(zip: AdmZip): { manifest: PluginManifest; root: string } {
  const manifests = new Map<string, AdmZip.IZipEntry>();
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const name = entry.entryName.replace(/\\/g, '/').replace(/^\.\//, '');
    if (name === 'manifest.json') {
      manifests.set('', entry);
      continue;
    }
    const wrapped = /^([^/]+)\/manifest\.json$/.exec(name);
    // Finder's `__MACOSX/` sidecar is not a second plugin root.
    if (wrapped && wrapped[1] !== '__MACOSX') manifests.set(wrapped[1], entry);
  }
  if (manifests.size === 0) throw new Error('插件包里没有 manifest.json');
  if (manifests.size > 1) throw new Error('插件包里有多个 manifest.json(应当只有一个插件根目录)');

  const [root, entry] = [...manifests.entries()][0];
  let manifest: PluginManifest;
  try {
    manifest = JSON.parse(entry.getData().toString('utf-8')) as PluginManifest;
  } catch {
    throw new Error('插件包的 manifest.json 不是合法的 JSON');
  }
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('插件包的 manifest.json 不是一个对象');
  }
  return { manifest, root };
}

/** Whether a package contains `rel` resolved against its (possibly wrapped) root. */
function zipHasEntry(zip: AdmZip, root: string, rel: string): boolean {
  const normalised = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  return zip.getEntry(root ? `${root}/${normalised}` : normalised) !== null;
}

/**
 * Everything a package must satisfy to run on this host, independent of where
 * it came from: identity safe as a path segment, protocol and engine ranges.
 * The catalog path checks the same things against the entry it downloaded.
 */
export function validateManifestForHost(manifest: PluginManifest, appVersion: string): void {
  // `id` becomes a directory name in the plugins root and `version` a staging
  // segment; both are untrusted input in a package a user picked.
  if (!isSafePluginId(manifest.id)) {
    throw new Error(`manifest id 不合法: ${JSON.stringify(manifest.id)}`);
  }
  if (!isSafePluginVersion(manifest.version)) {
    throw new Error(`manifest version 不合法: ${JSON.stringify(manifest.version)}`);
  }
  const range = manifest.engines?.[HOST_ENGINE_KEY];
  if (range && !satisfiesVersion(appVersion, range)) {
    throw new Error(
      `"${manifest.id}" ${manifest.version} requires ${HOST_ENGINE_KEY} ${range}, host is ${appVersion}`,
    );
  }
  const declared = manifest.apiVersion;
  if (
    declared !== undefined &&
    (declared < MIN_SUPPORTED_API_VERSION || declared > PLUGIN_PROTOCOL_VERSION)
  ) {
    throw new Error(
      declared < MIN_SUPPORTED_API_VERSION
        ? `"${manifest.id}" ${manifest.version} targets protocol ${declared}, this host supports ${MIN_SUPPORTED_API_VERSION}–${PLUGIN_PROTOCOL_VERSION} — the plugin is too old, update the plugin`
        : `"${manifest.id}" ${manifest.version} targets protocol ${declared}, this host supports ${MIN_SUPPORTED_API_VERSION}–${PLUGIN_PROTOCOL_VERSION} — update the app`,
    );
  }
}

export interface MarketplaceOptions {
  /**
   * Candidate URLs for a download URL, in order. Main passes the
   * download-source resolver, which only returns URLs for the active source.
   */
  resolveUrls?: (url: string) => string[];
}

/**
 * Static-index marketplace: fetch catalog, download + verify zips,
 * extract to .staging, validate, and atomically install into the user
 * plugins root.
 */
export class PluginMarketplace {
  private readonly registry: PluginRegistry;
  private readonly resolveUrls: (url: string) => string[];
  private indexCache: { at: number; key: string; url: string; index: MarketIndex } | null = null;
  private readonly cacheMs = 60_000;

  constructor(registry: PluginRegistry, options: MarketplaceOptions = {}) {
    this.registry = registry;
    this.resolveUrls = options.resolveUrls ?? ((url) => [url]);
  }

  /** Registry index URL: _state.json#registry, the env override, or the default. */
  get registryUrl(): string {
    return this.registry.registryUrl ?? DEFAULT_REGISTRY_URL;
  }

  /**
   * Where the last successful catalog fetch actually came from, including
   * any mirror rewrite or bundled snapshot.
   */
  get activeRegistryUrl(): string {
    return this.indexCache?.url ?? this.registryUrl;
  }

  async catalog(force = false): Promise<MarketEntry[]> {
    // Include the effective URL so switching sources bypasses the old cache.
    this.registry.loadState();
    const primary = this.registryUrl;
    const candidates = this.resolveUrls(primary);
    const key = JSON.stringify([primary, candidates]);
    if (!force && this.indexCache?.key === key && Date.now() - this.indexCache.at < this.cacheMs) {
      return this.indexCache.index.plugins;
    }

    let result: { index: MarketIndex; url: string };
    try {
      result = await this.fetchIndex(primary, candidates);
    } catch (err) {
      // A machine that cannot reach the hosted registry (offline, blocked,
      // behind an unusual network) still deserves a working plugin center if
      // the build ships a market snapshot — the default installer does not,
      // but an offline/enterprise build may add one. The last-resort entry is
      // local, so this cannot loop.
      const fallback = this.registry.bundledRegistryUrl;
      if (!fallback || fallback === primary) throw err;
      try {
        result = await this.fetchIndex(fallback);
        console.warn(`[plugins] registry ${primary} unreachable (${errorText(err)}); using bundled market`);
      } catch {
        // Report the hosted failure, not the fallback's: that is the one the
        // user can act on (network / mirror setting).
        throw err;
      }
    }
    this.indexCache = { at: Date.now(), key, ...result };
    return result.index.plugins;
  }

  async getEntry(id: string): Promise<MarketEntry | undefined> {
    return (await this.catalog()).find((e) => e.id === id);
  }

  private async fetchIndex(
    url: string,
    candidates?: string[],
  ): Promise<{ index: MarketIndex; url: string }> {
    const { bytes, url: fetchedUrl } = await this.fetchBytes(url, { candidates });
    const index = JSON.parse(bytes.toString('utf-8')) as MarketIndex;
    if (!index || !Array.isArray(index.plugins)) {
      throw new Error('invalid registry index: missing plugins[]');
    }
    // Use the canonical index URL for relative entries, so their URLs can be
    // routed through whichever source is selected at download time.
    return {
      url: fetchedUrl,
      index: {
        ...index,
        plugins: index.plugins.map((entry) => ({
          ...entry,
          url: resolveEntryUrl(url, entry.url),
          readme: resolveReadmeUrls(entry.readme, url),
        })),
      },
    };
  }

  private async fetchBytes(
    url: string,
    options: {
      candidates?: string[];
      signal?: AbortSignal;
      onProgress?: DownloadProgressListener;
    } = {},
  ): Promise<{ bytes: Buffer; url: string }> {
    if (!/^https?:\/\//i.test(url)) {
      // Local file path (dev/test registries)
      if (!existsSync(url)) throw new Error(`registry file not found: ${url}`);
      return { bytes: readFileSync(url), url };
    }
    const candidates = options.candidates ?? this.resolveUrls(url);
    let lastError: unknown = null;
    for (const candidate of candidates) {
      try {
        return { bytes: await this.fetchFrom(candidate, options), url: candidate };
      } catch (err) {
        // A user cancel is final; neither retrying nor falling back ignores it.
        if (options.signal?.aborted) throw err;
        lastError = err;
        if (candidates.length > 1) {
          console.warn(`[plugins] ${candidate} failed (${errorText(err)}); trying next source`);
        }
      }
    }
    throw lastError ?? new Error(`当前下载源不提供此资源：${url}`);
  }

  /** One source with the existing dead-connection retry. */
  private async fetchFrom(
    url: string,
    options: { signal?: AbortSignal; onProgress?: DownloadProgressListener } = {},
  ): Promise<Buffer> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.fetchRemote(url, options);
      } catch (err) {
        // A user cancel is final; retrying it would ignore the button.
        if (options.signal?.aborted) throw err;
        // A dead socket is worth another go; a server's answer (HTTP 404,
        // integrity) is not — repeating it only makes the user wait longer for
        // the same failure.
        if (attempt >= DOWNLOAD_ATTEMPTS || !isRetryableNetworkError(err)) throw err;
        console.warn(`[plugins] retrying ${url}: ${errorText(err)}`);
        await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_RETRY_DELAY_MS));
      }
    }
  }

  /**
   * Fetch with a stall guard and byte progress.
   *
   * A release asset served through a redirect can land on an edge that accepts
   * the connection and then sends nothing; the socket stays ESTABLISHED and
   * the OS may not give up for many minutes. The timer is reset by every
   * chunk, so a slow-but-alive transfer is never cut — only a silent one.
   *
   * The idle rejection is raced against the transport reads as well as
   * aborting the request: `net.fetch` has been observed not to settle on a
   * wedged socket even after its signal fires, and without the race the
   * install promise (and the UI's "下载中") would never end.
   */
  private async fetchRemote(
    url: string,
    options: { signal?: AbortSignal; onProgress?: DownloadProgressListener } = {},
  ): Promise<Buffer> {
    const idleController = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([idleController.signal, options.signal])
      : idleController.signal;
    let stalled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failIdle: ((err: Error) => void) | null = null;
    const idle = new Promise<never>((_, reject) => {
      failIdle = reject;
    });
    // The race below can leave an unhandled rejection when the download wins;
    // an already-awaited promise never surfaces it, but keep it swallowable.
    idle.catch(() => undefined);
    const idleError = (): Error =>
      new Error(
        `下载超时：${url} 已 ${DOWNLOAD_IDLE_MS / 1000} 秒没有收到数据 — 请检查网络后重试`,
      );
    const bump = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        idleController.abort();
        failIdle?.(idleError());
      }, DOWNLOAD_IDLE_MS);
    };
    bump();

    let received = 0;
    let lastEmit = 0;
    const emit = (total: number, force = false): void => {
      if (!options.onProgress) return;
      const now = Date.now();
      if (!force && now - lastEmit < PROGRESS_THROTTLE_MS) return;
      lastEmit = now;
      options.onProgress(received, total);
    };

    try {
      const res = await Promise.race([net.fetch(url, { signal }), idle]);
      if (!res.ok) throw new Error(`fetch ${url} failed: HTTP ${res.status}`);
      const header = Number(res.headers.get('content-length') ?? 0);
      const total = Number.isFinite(header) && header > 0 ? header : 0;
      const reader = res.body?.getReader();
      if (!reader) {
        const buf = Buffer.from(await Promise.race([res.arrayBuffer(), idle]));
        received = buf.byteLength;
        emit(total || received, true);
        return buf;
      }
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), idle]);
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          bump();
          emit(total);
        }
      }
      emit(total || received, true);
      return Buffer.concat(chunks);
    } catch (err) {
      if (stalled) throw idleError();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Download + verify + validate an entry, returning the extracted staging
   * dir ready to be atomically renamed into the plugins root. The caller
   * (PluginSystem) handles process lifecycle and re-registration.
   */
  async stageInstall(
    entry: MarketEntry,
    onPhase?: (phase: 'downloading' | 'verifying' | 'installing') => void,
    options: StageInstallOptions = {},
  ): Promise<{ stagedDir: string; manifest: PluginManifest }> {
    // The catalog's id/version become filesystem path segments below
    // (`<id>-<version>` under `.staging`) BEFORE the zip's manifest is read,
    // so the identity check at the end of this method cannot protect them.
    // Registries are configurable and their index is unsigned, so treat these
    // as untrusted input: without this guard an entry id like
    // `../../../../Users/me/AppData/...` turns install into an arbitrary
    // rmSync + extract + rename.
    if (!isSafePluginId(entry.id)) {
      throw new Error(`catalog entry has an unsafe id: ${JSON.stringify(entry.id)}`);
    }
    if (!isSafePluginVersion(entry.version)) {
      throw new Error(`catalog entry ${entry.id} has an unsafe version: ${JSON.stringify(entry.version)}`);
    }
    onPhase?.('downloading');
    // Entries come back from `catalog()` with absolute URLs — already resolved
    // against whichever index (hosted or bundled) actually served them.
    const { bytes: zipBytes } = await this.fetchBytes(entry.url, {
      signal: options.signal,
      onProgress: options.onProgress,
    });
    if (options.signal?.aborted) {
      throw new DOMException('install canceled', 'AbortError');
    }

    onPhase?.('verifying');
    // Always. A missing digest used to skip the check silently, so an index
    // that forgot one installed unverified bytes while the phase said
    // "verifying" — worse than no check, because it looked like one.
    if (!entry.sha256) {
      throw new Error(`catalog entry ${entry.id} has no sha256 — refusing to install unverified bytes`);
    }
    const actual = createHash('sha256').update(zipBytes).digest('hex');
    if (actual !== entry.sha256.toLowerCase()) {
      throw new Error(`integrity check failed for ${entry.id} (sha256 mismatch)`);
    }

    onPhase?.('installing');
    const zip = new AdmZip(zipBytes);
    // Extract into a fresh staging dir.
    const stagingRoot = join(this.registry.pluginsRoot, '.staging');
    rmSync(join(stagingRoot, `${entry.id}-${entry.version}`), { recursive: true, force: true });
    const extractDir = join(stagingRoot, `${entry.id}-${entry.version}`);
    mkdirSync(extractDir, { recursive: true });
    zip.extractAllTo(extractDir, true);

    // Locate the manifest: zip root, or a single wrapping directory.
    const root = this.findPluginRoot(extractDir);
    if (!root) {
      throw new Error(`zip for ${entry.id} contains no manifest.json`);
    }

    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf-8')) as PluginManifest;
    if (manifest.id !== entry.id) {
      throw new Error(`manifest id "${manifest.id}" does not match catalog id "${entry.id}"`);
    }
    if (manifest.version !== entry.version) {
      throw new Error(`manifest version "${manifest.version}" does not match catalog version "${entry.version}"`);
    }
    // Consent is shown from the catalog, but the host grants what the manifest
    // says. Refuse before committing anything if the package asks for more
    // than the entry (and therefore the user) was told about.
    const undeclared = undeclaredPermissions(entry.permissions, manifest.permissions);
    if (undeclared.length > 0) {
      throw new Error(
        `"${manifest.id}" ${manifest.version} declares permission(s) the catalog does not list: ` +
          `${undeclared.join(', ')} — refusing to install without consent for them`,
      );
    }
    if (manifest.backend && !existsSync(join(root, manifest.backend))) {
      throw new Error(`backend entry "${manifest.backend}" missing in package`);
    }

    // engines + apiVersion negotiation — refuse before touching the plugins
    // root. The same checks the local-import path applies; the manifest is
    // the authority either way.
    validateManifestForHost(manifest, this.registry.appVersion);

    return { stagedDir: root, manifest };
  }

  private findPluginRoot(extractDir: string): string | null {
    if (existsSync(join(extractDir, 'manifest.json'))) return extractDir;
    // Handle zips that wrap everything in a single folder.
    if (!existsSync(extractDir)) return null;
    const entries = readdirSync(extractDir, { withFileTypes: true });
    // Finder/`zip -r` on macOS adds `__MACOSX/` beside the wrapper folder;
    // counting it as a second candidate made every such zip "contain no
    // manifest.json" on every platform.
    const dirs = entries.filter((e) => e.isDirectory() && e.name !== '__MACOSX');
    const withManifest = dirs.filter((e) =>
      existsSync(join(extractDir, e.name, 'manifest.json')),
    );
    if (withManifest.length === 1) return join(extractDir, withManifest[0].name);
    return null;
  }

  /**
   * Whether `source` is a local package this installer accepts, returning its
   * size. A folder is refused with a message saying what to drop instead:
   * importing a checkout is the dev-root workflow (`PI_DEV_PLUGINS`), not an
   * install, and copying one into the user root would ship its node_modules
   * and src/ as runtime payload.
   */
  private localPackageSize(source: string): number {
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(source);
    } catch {
      throw new Error(`找不到插件包: ${source}`);
    }
    if (stat.isDirectory()) {
      throw new Error('请选择 .zip 插件包(插件目录请用 PI_DEV_PLUGINS 作为开发副本加载)');
    }
    if (!stat.isFile()) throw new Error(`不是文件: ${source}`);
    if (!/\.zip$/i.test(source)) throw new Error('只支持 .zip 格式的插件包');
    return stat.size;
  }

  /** Open a local package, turning "not a zip" into a message a user can act on. */
  private openLocalZip(source: string): AdmZip {
    const bytes = readFileSync(source);
    try {
      return new AdmZip(bytes);
    } catch {
      throw new Error('不是有效的 .zip 文件(可能已损坏或不是 zip)');
    }
  }

  /**
   * Describe a local package for the consent dialog, without writing anything.
   *
   * There is no catalog entry and no sha256 here — the user chose the bytes.
   * The manifest inside the package is both the description the dialog shows
   * and (after install) the permission set the host enforces, so the two
   * cannot disagree the way a third-party catalog entry could.
   */
  inspectLocalPackage(source: string): LocalPackageInfo {
    const size = this.localPackageSize(source);
    const zip = this.openLocalZip(source);
    const { manifest, root } = zipManifest(zip);
    validateManifestForHost(manifest, this.registry.appVersion);
    if (manifest.backend && !zipHasEntry(zip, root, manifest.backend)) {
      throw new Error(`manifest 指向的后端入口 "${manifest.backend}" 不在包里`);
    }
    return {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      version: manifest.version,
      permissions: [...new Set(manifest.permissions ?? [])],
      apiVersion: manifest.apiVersion,
      size,
      installedVersion: this.registry.get(manifest.id)?.manifest.version ?? null,
    };
  }

  /**
   * Extract a local package into `.staging`, validate it, and return the dir
   * ready for `commitInstall`.
   *
   * Same guarantees as the catalog path (atomic replace, host/protocol checks,
   * a backend that exists), minus the sha256 — a local file has no index to be
   * checked against. The staging directory is named from a random suffix, not
   * from the manifest, because the manifest is untrusted until it has been
   * validated and must not become a path segment before that.
   */
  async stageInstallLocal(
    source: string,
    onPhase?: (phase: 'installing') => void,
  ): Promise<{ stagedDir: string; manifest: PluginManifest }> {
    this.localPackageSize(source);
    onPhase?.('installing');
    const zip = this.openLocalZip(source);

    const stagingRoot = join(this.registry.pluginsRoot, '.staging');
    const extractDir = join(stagingRoot, `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    rmSync(extractDir, { recursive: true, force: true });
    mkdirSync(extractDir, { recursive: true });
    zip.extractAllTo(extractDir, true);

    const root = this.findPluginRoot(extractDir);
    if (!root) throw new Error('插件包里没有 manifest.json');
    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf-8')) as PluginManifest;
    validateManifestForHost(manifest, this.registry.appVersion);
    if (manifest.backend && !existsSync(join(root, manifest.backend))) {
      throw new Error(`manifest 指向的后端入口 "${manifest.backend}" 不在包里`);
    }
    return { stagedDir: root, manifest };
  }

  /** Atomically move a staged dir into the user plugins root. */
  commitInstall(stagedDir: string, pluginId: string): string {
    // Always the USER root, never `registry.getRoot()`: under PI_DEV_PLUGINS
    // that resolves to the repo's copy, and the install would land in the
    // working tree instead of the user's plugin directory.
    const target = join(this.registry.pluginsRoot, pluginId);
    mkdirSync(this.registry.pluginsRoot, { recursive: true });

    // Replace-in-place: move old aside, move new in, drop old.
    const stagingRoot = join(this.registry.pluginsRoot, '.staging');
    const scrapped = join(stagingRoot, `${pluginId}-replaced-${Date.now()}`);
    let moveOldTo = scrapped;

    if (existsSync(target)) {
      const outgoing = this.readVersion(target);
      const incoming = this.readVersion(stagedDir);
      // Keep the outgoing copy ONLY when the version actually changed. A
      // same-version reinstall is the escape hatch for a corrupted copy, and
      // letting it overwrite `.previous` would destroy the one good version
      // the user still had.
      if (outgoing && incoming && outgoing !== incoming) {
        moveOldTo = this.registry.getPreviousDir(pluginId);
        mkdirSync(dirname(moveOldTo), { recursive: true });
        retryFs(() => rmSync(moveOldTo, { recursive: true, force: true }));
      }
      retryFs(() => renameSync(target, moveOldTo));
    }

    try {
      retryFs(() => renameSync(stagedDir, target));
    } catch (err) {
      // The old copy is already aside; put it back rather than leaving the
      // plugin uninstalled-looking on disk (Windows handles: Defender,
      // Explorer, a backend that has not exited yet).
      if (existsSync(moveOldTo) && !existsSync(target)) {
        try {
          retryFs(() => renameSync(moveOldTo, target));
        } catch {
          /* best effort — the caller re-scans and reports the failure */
        }
      }
      throw err;
    }
    if (moveOldTo === scrapped && existsSync(scrapped)) {
      retryFs(() => rmSync(scrapped, { recursive: true, force: true }));
    }
    return target;
  }

  private readVersion(dir: string): string | null {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')) as PluginManifest;
      return manifest.version ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Put the kept previous version back, and keep the one it replaces — so this
   * is a swap, not a one-way door. The UI labels the action with the target
   * version, which makes pressing it twice read as what it is: a toggle.
   */
  rollback(pluginId: string): { from: string; to: string } {
    const target = join(this.registry.pluginsRoot, pluginId);
    const previous = this.registry.getPreviousDir(pluginId);
    if (!existsSync(previous)) {
      throw new Error(`"${pluginId}" has no previous version to return to`);
    }

    const from = this.readVersion(target) ?? '?';
    const to = this.readVersion(previous) ?? '?';

    const stagingRoot = join(this.registry.pluginsRoot, '.staging');
    mkdirSync(stagingRoot, { recursive: true });
    const aside = join(stagingRoot, `${pluginId}-rolled-${Date.now()}`);

    if (existsSync(target)) retryFs(() => renameSync(target, aside));
    try {
      retryFs(() => renameSync(previous, target));
    } catch (err) {
      if (existsSync(aside) && !existsSync(target)) {
        try {
          retryFs(() => renameSync(aside, target));
        } catch {
          /* best effort */
        }
      }
      throw err;
    }
    if (existsSync(aside)) retryFs(() => renameSync(aside, previous));

    return { from, to };
  }
}
