import { protocol } from 'electron';
import { existsSync, readFileSync, statSync, openSync, readSync, closeSync } from 'fs';
import { extname, isAbsolute, join, resolve, sep } from 'path';
import type { PluginRegistry } from './registry';
import { assertInsideWorkspace } from '@main/files/path-utils';
import { PANEL_QUERY_PARAM } from '@pi/types';
import { PI_SDK_FILENAME, buildPluginSdkJs } from './plugin-sdk-js';

export const PI_PLUGIN_SCHEME = 'pi-plugin';

/** Reserved first path segments (host-provided, not plugin files). */
const WS_FILE_ENDPOINT = '/ws-file';
/**
 * `pi-plugin://<id>/__ws/<encoded workspaceId>/<relative path>` — a workspace
 * file by path, so a preview's `<base href>` resolves relative assets.
 */
const WORKSPACE_PREFIX = '/__ws/';
/**
 * Workspace HTML is the user's content, not the plugin's: whatever frame it
 * lands in, it gets an opaque origin and never the plugin page's SDK.
 */
const WORKSPACE_HTML_CSP = 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock';

type ResolveWorkspaceRoot = (workspaceId: string) => Promise<string | null>;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  // Media needs a real type: a media element picks its demuxer from it, and
  // `application/octet-stream` leaves `<video>` with no source it can play.
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

/** Must be called before app ready. */
export function registerPluginSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: PI_PLUGIN_SCHEME,
      privileges: {
        // "standard" gives the scheme URL semantics (hostname = plugin id,
        // path resolution), so every plugin gets a unique origin.
        standard: true,
        // "secure" makes the origin potentially trustworthy, which the
        // Origin-Agent-Cluster response header requires.
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        // V8 code cache: every panel tab is a new renderer process, and the
        // plugin UI bundle is large. Without this each tab re-parses and
        // re-compiles the whole bundle instead of reusing the cached bytecode.
        codeCache: true,
      },
    },
  ]);
}

/**
 * Serve plugin files at `pi-plugin://<pluginId>/<path>` from the plugin's
 * resolved root. HTML files get the host SDK injected; HTML responses carry
 * `Origin-Agent-Cluster: 1` so each plugin origin gets its own renderer
 * process (site isolation).
 */
export function registerPluginProtocolHandler(
  registry: PluginRegistry,
  resolveWorkspaceRoot?: ResolveWorkspaceRoot,
): void {
  protocol.handle(PI_PLUGIN_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith(WORKSPACE_PREFIX)) {
        return await serveWorkspacePath(registry, resolveWorkspaceRoot, url);
      }
      return await handleRequest(registry, request);
    } catch (err) {
      console.error('[pi-plugin] handler error:', err);
      return new Response('Internal error', { status: 500 });
    }
  });
}

async function handleRequest(registry: PluginRegistry, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const pluginId = url.hostname.toLowerCase();
  const pathname = decodeURIComponent(url.pathname);

  // Reserved: host-provided SDK script.
  if (pathname === '/' + PI_SDK_FILENAME) {
    return serveSdk(pluginId);
  }

  // Reserved: raw workspace-file streaming (binary channel for viewer
  // plugins). Permission-gated on the requesting plugin's manifest.
  if (pathname === WS_FILE_ENDPOINT) {
    return serveWorkspaceFile(registry, pluginId, url, request);
  }

  const root = registry.getRoot(pluginId);
  if (!root) {
    return new Response(`Unknown plugin: ${pluginId}`, { status: 404 });
  }

  // Resolve and jail the path inside the plugin root.
  let relPath = pathname.replace(/^\/+/, '');
  let filePath = resolve(root, relPath);
  if (!filePath.startsWith(root + sep) && filePath !== root) {
    return new Response('Forbidden', { status: 403 });
  }

  // Directory → index.html
  try {
    if (statSync(filePath).isDirectory()) {
      relPath = join(relPath, 'index.html');
      filePath = join(filePath, 'index.html');
    }
  } catch {
    // not found — fall through
  }

  if (!existsSync(filePath)) {
    return new Response(`Not found: ${relPath}`, { status: 404 });
  }

  const ext = extname(filePath).toLowerCase();
  const body = readFileSync(filePath);

  if (ext === '.html' || ext === '.htm') {
    // The panel id rides on the URL because this handler is the only place that
    // can put it where the injected SDK will find it — a `pi-plugin://` request
    // carries no caller identity (no webContents, no frame), so two panels of
    // one plugin issue byte-identical requests otherwise. See panelUrl().
    const html = injectSdk(body.toString('utf-8'), pluginId, url.searchParams.get(PANEL_QUERY_PARAM));
    return new Response(html, {
      headers: {
        'Content-Type': MIME_TYPES['.html'],
        // Force per-origin process isolation for plugin iframes.
        'Origin-Agent-Cluster': '1',
        'Cache-Control': 'no-cache',
      },
    });
  }

  return new Response(new Uint8Array(body), {
    headers: {
      'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    },
  });
}

function serveSdk(pluginId: string): Response {
  return new Response(buildPluginSdkJs(pluginId), {
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
    },
  });
}

/**
 * `pi-plugin://<id>/ws-file?path=<absolute>` → raw bytes of a workspace file.
 * Only plugins whose manifest declares the `filesystem` permission may stream
 * through their own origin; cross-origin reads stay blocked (no CORS), so the
 * bytes never leak to other plugins' frames. Supports HTTP Range so video /
 * large-file viewers can seek.
 */
function serveWorkspaceFile(registry: PluginRegistry, pluginId: string, url: URL, request: Request): Response {
  const plugin = registry.get(pluginId);
  const permissions = plugin?.manifest.permissions ?? [];
  if (!permissions.includes('filesystem')) {
    return new Response('Forbidden: plugin lacks filesystem permission', { status: 403 });
  }
  const filePath = url.searchParams.get('path') ?? '';
  // isAbsolute covers both POSIX (`/Users/…`) and Windows (`C:\Users\…`) forms.
  if (!filePath || !isAbsolute(filePath)) {
    return new Response('Bad Request: absolute path required', { status: 400 });
  }
  if (!existsSync(filePath)) {
    return new Response('Not found', { status: 404 });
  }
  const stat = statSync(filePath);
  if (!stat.isFile()) {
    return new Response('Not a file', { status: 400 });
  }

  const ext = extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const commonHeaders: Record<string, string> = {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache',
    'Accept-Ranges': 'bytes',
  };

  // Range request → 206 partial content (video seeking, chunked fetch).
  const range = request.headers.get('range');
  const rangeMatch = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (rangeMatch) {
    const start = rangeMatch[1] ? Number(rangeMatch[1]) : 0;
    const end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${stat.size}` },
      });
    }
    const chunk = Buffer.alloc(end - start + 1);
    const fd = openSync(filePath, 'r');
    try {
      readSync(fd, chunk, 0, chunk.length, start);
    } finally {
      closeSync(fd);
    }
    return new Response(new Uint8Array(chunk), {
      status: 206,
      headers: {
        ...commonHeaders,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': String(chunk.length),
      },
    });
  }

  return new Response(new Uint8Array(readFileSync(filePath)), {
    headers: { ...commonHeaders, 'Content-Length': String(stat.size) },
  });
}

/**
 * A workspace file addressed by path, for previews (protocol 15). Gated like
 * `workspace.file.read` — the requesting plugin needs `workspace.files`, and
 * the path is confined to a real workspace, through symlinks too.
 */
export async function serveWorkspacePath(
  registry: Pick<PluginRegistry, 'get'>,
  resolveWorkspaceRoot: ResolveWorkspaceRoot | undefined,
  url: URL,
): Promise<Response> {
  const pluginId = url.hostname.toLowerCase();
  const permissions = registry.get(pluginId)?.manifest.permissions ?? [];
  if (!permissions.includes('workspace.files')) {
    return new Response('Forbidden: plugin lacks workspace.files permission', { status: 403 });
  }
  // Split before decoding: the workspace id is one encoded segment and may
  // itself contain slashes.
  const rest = url.pathname.slice(WORKSPACE_PREFIX.length);
  const cut = rest.indexOf('/');
  if (cut <= 0) return new Response('Bad Request', { status: 400 });
  let workspaceId: string;
  let relPath: string;
  try {
    workspaceId = decodeURIComponent(rest.slice(0, cut));
    relPath = decodeURIComponent(rest.slice(cut + 1));
  } catch {
    return new Response('Bad Request', { status: 400 });
  }
  const root = resolveWorkspaceRoot ? await resolveWorkspaceRoot(workspaceId) : null;
  if (!root) return new Response('Unknown workspace', { status: 404 });
  let filePath: string;
  try {
    filePath = assertInsideWorkspace(root, relPath);
  } catch {
    return new Response('Forbidden', { status: 403 });
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    return new Response('Not found', { status: 404 });
  }
  const ext = extname(filePath).toLowerCase();
  const headers: Record<string, string> = {
    'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': 'no-cache',
  };
  if (ext === '.html' || ext === '.htm' || ext === '.svg') {
    headers['Content-Security-Policy'] = WORKSPACE_HTML_CSP;
  }
  return new Response(new Uint8Array(readFileSync(filePath)), { headers });
}

/**
 * Inject the panel id and the SDK <script> as the first thing in <head>.
 *
 * The panel id goes in as a plain global rather than on the SDK's own URL
 * because the SDK script is fetched separately and would otherwise need the
 * same query param threaded through a second request. `JSON.stringify` guards
 * the string literal against a quote in the id.
 */
function injectSdk(html: string, pluginId: string, panelId: string | null): string {
  const panelGlobal = panelId ? `<script>window.__piPanelId=${JSON.stringify(panelId)};</script>` : '';
  const tag = `${panelGlobal}<script src="pi-plugin://${pluginId}/${PI_SDK_FILENAME}" data-pi-plugin="${pluginId}"></script>`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => m + tag);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (m) => m + `<head>${tag}</head>`);
  }
  return tag + html;
}
