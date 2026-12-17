/**
 * Launch / drive / tear down the real PiWork desktop app for E2E tests.
 *
 * The app is started from its built output (`apps/desktop/out/`, produced by
 * `pnpm --filter @pi/desktop build` — e2e/run.mjs does this first) with a
 * throwaway profile:
 *
 *   <tmp>/user-data   PI_USER_DATA_DIR, window layout, settings, plugin state
 *   <tmp>/agent       PI_CODING_AGENT_DIR, sessions + installed plugins
 *   <tmp>/workspace   the fixture workspace folder
 *   <tmp>/plugins     PI_DEV_PLUGINS root holding our fixture plugin
 *
 * Nothing under the user's real ~/Library/Application Support/PiWork or
 * ~/.pi/agent is read or written.
 */

import { _electron as electron } from 'playwright-core';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, '..');
export const DESKTOP_DIR = join(REPO, 'apps', 'desktop');
const FIXTURE_PLUGIN = join(HERE, 'fixtures', 'plugins', 'pi.e2e-fixture');

const desktopRequire = createRequire(join(DESKTOP_DIR, 'package.json'));

/** Where the electron npm package's binary lives (installed in apps/desktop). */
function resolveElectronPath() {
  return desktopRequire('electron');
}

/** The SDK's session-directory encoding for a workspace path. */
function encodeSessionDir(cwd) {
  const resolved = resolve(cwd);
  const safePath = `--${resolved.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  return safePath;
}

/**
 * Create a profile directory tree. Pass an existing `dir` to reuse a profile
 * (relaunch / restore tests); otherwise a fresh temp directory is made.
 */
export function createProfile(dir) {
  const root = dir ?? mkdtempSync(join(tmpdir(), 'piwork-e2e-'));
  const userData = join(root, 'user-data');
  const agentDir = join(root, 'agent');
  const workspace = join(root, 'workspace');
  const pluginRoot = join(root, 'plugins');

  mkdirSync(userData, { recursive: true });
  mkdirSync(join(agentDir, 'sessions'), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(pluginRoot, { recursive: true });
  cpSync(FIXTURE_PLUGIN, join(pluginRoot, 'pi.e2e-fixture'), { recursive: true });

  if (!existsSync(join(workspace, 'hello.txt'))) {
    writeFileSync(join(workspace, 'hello.txt'), 'hello from e2e\n');
  }

  // Seed the session directory's workspace.json so workspace.list() finds the
  // fixture workspace on the first launch (same shape workspace.create()
  // writes) — the app then auto-switches to it, no native folder dialog.
  const sessionDir = join(agentDir, 'sessions', encodeSessionDir(workspace));
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, 'workspace.json'),
    JSON.stringify({ name: 'e2e-workspace', path: workspace, createdAt: new Date().toISOString() }),
  );

  return { root, userData, agentDir, workspace, pluginRoot };
}

/**
 * Launch the built app against a profile. Returns the Playwright
 * ElectronApplication plus a `close()` that shuts the app down and deletes
 * the temp profile.
 */
export async function launchApp(options = {}) {
  if (!existsSync(join(DESKTOP_DIR, 'out', 'main', 'index.mjs'))) {
    throw new Error(
      'apps/desktop/out is missing — run `pnpm --filter @pi/desktop build` (or `pnpm test:e2e`, which builds first)',
    );
  }

  const profile = options.profile ?? createProfile();
  const env = {
    ...process.env,
    PI_E2E: '1',
    PI_USER_DATA_DIR: profile.userData,
    PI_CODING_AGENT_DIR: profile.agentDir,
    PI_DEV_PLUGINS: profile.pluginRoot,
    PI_CDP_PORT: '0',
    PI_UPDATE_AUTO_DOWNLOAD: '0',
  };
  // Never let an inherited dev-server URL redirect the built renderer to
  // somebody's running vite, and never start as plain Node.
  delete env.ELECTRON_RENDERER_URL;
  delete env.VITE_DEV_SERVER_URL;
  delete env.ELECTRON_RUN_AS_NODE;

  const logs = { stderr: '', stdout: '' };
  const electronApp = await electron.launch({
    executablePath: resolveElectronPath(),
    args: [DESKTOP_DIR],
    cwd: DESKTOP_DIR,
    env,
    timeout: 60_000,
  });

  const child = electronApp.process();
  child?.stderr?.on('data', (chunk) => (logs.stderr += chunk.toString()));
  child?.stdout?.on('data', (chunk) => (logs.stdout += chunk.toString()));

  const page = await electronApp.firstWindow({ timeout: 60_000 });
  const pageErrors = [];
  const consoleLines = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => consoleLines.push(`[${msg.type()}] ${msg.text()}`));

  let closed = false;
  const close = async ({ keepProfile = false } = {}) => {
    if (closed) return;
    closed = true;
    try {
      await electronApp.close();
    } catch {
      /* the process may already be gone */
    }
    if (!keepProfile && !options.profile && existsSync(profile.root)) {
      rmSync(profile.root, { recursive: true, force: true });
    }
  };

  return { app: electronApp, page, profile, logs, pageErrors, consoleLines, close };
}

/** Wait until the renderer has painted its shell and the UI bridge is live. */
export async function waitForShell(page, timeout = 60_000) {
  await page.waitForSelector('html[data-ui-command-bridge="1"]', { timeout });
  await page.waitForSelector('[data-testid="header-band"]', { timeout });
}

/** Read the main-process state exposed by the E2E bridge. */
export function mainState(page) {
  return page.evaluate(() => window.electronAPI.invoke('pi:e2e:state'));
}

/** Run one of the app's high-level UI commands through main. */
export function uiCommand(page, command, sessionId = null) {
  return page.evaluate(
    ({ command: cmd, sessionId: sid }) =>
      window.electronAPI.invoke('pi:e2e:ui-command', { sessionId: sid, command: cmd }),
    { command, sessionId },
  );
}

/**
 * Native views attached to each BrowserWindow's contentView — the right
 * column's plugin panels. The shell's DOM cannot see these (they paint above
 * it), so geometry assertions come from here.
 */
export function nativePanes(app) {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((win) =>
      (win.contentView.children ?? []).map((view) => ({
        bounds: view.getBounds(),
        visible: view.getVisible(),
      })),
    ),
  );
}

/** URLs of every live WebContents (shell + plugin panel views). */
export function webContentsUrls(app) {
  return app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((wc) => !wc.isDestroyed())
      .map((wc) => wc.getURL()),
  );
}

/**
 * Evaluate something inside the plugin panel's own WebContents (a native
 * WebContentsView — it is not a Playwright page and the shell DOM cannot see
 * it). Returns null when no matching webContents exists.
 */
export function evalInPluginView(app, urlPart, expression) {
  return app.evaluate(
    async ({ webContents }, { part, expr }) => {
      const wc = webContents.getAllWebContents().find((w) => {
        try {
          return w.getURL().includes(part);
        } catch {
          return false;
        }
      });
      if (!wc || wc.isDestroyed()) return null;
      try {
        return await wc.executeJavaScript(expr);
      } catch (err) {
        return { error: String(err) };
      }
    },
    { part: urlPart, expr: expression },
  );
}
