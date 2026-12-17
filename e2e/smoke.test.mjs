/**
 * PiWork desktop smoke tests (real Electron app, isolated profile).
 *
 * Run with `pnpm test:e2e` (builds apps/desktop first) or
 * `PI_E2E_SKIP_BUILD=1 node --test e2e/smoke.test.mjs` after a build.
 *
 * These are deliberately thin: each one walks the real user path through the
 * renderer (real clicks), then asserts against main-process state and the
 * native WebContentsView — the layers unit tests stub out.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createProfile,
  evalInPluginView,
  launchApp,
  mainState,
  nativePanes,
  waitForShell,
  webContentsUrls,
} from './harness.mjs';

const PLUGIN_ID = 'pi.e2e-fixture';
const PROBE_PANEL = 'plugin:pi.e2e-fixture:probe';
const PROBE_URL = 'pi-plugin://pi.e2e-fixture/panel/probe.html';

/** Poll a synchronous or async predicate until it returns truthy. */
async function waitUntil(fn, { timeout = 10_000, interval = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

/**
 * Open the right column and pick the fixture probe panel through the picker.
 *
 * The picker popover freezes the pane and animates open before it accepts a
 * pick, so each step settles briefly — the same beat a person gives it.
 */
async function openProbePanel(page) {
  await page.click('[data-layout-toggle="right"]');
  await page.waitForSelector('[data-panel-picker-trigger="right"]');
  await page.waitForTimeout(300);
  await page.click('[data-panel-picker-trigger="right"]');
  await page.waitForSelector(`[data-panel-pick="${PROBE_PANEL}"]`);
  await page.waitForTimeout(400);
  await page.click(`[data-panel-pick="${PROBE_PANEL}"]`);
  await page.waitForSelector(`[data-panel-tab="${PROBE_PANEL}"][data-state="active"]`);
}

/** Wait until the shell has selected the fixture workspace (and a session). */
async function waitForWorkspace(page, workspacePath) {
  await waitUntil(
    async () => {
      const s = await mainState(page);
      const win = s.windows[0];
      return win && win.workspacePath === workspacePath && win.activeSessionId;
    },
    { label: 'window to select the fixture workspace' },
  );
}

function ledgerTab(state, tabKey) {
  return state.panelTabs.find((t) => t.tabKey === tabKey);
}

test('cold start: one window opens on the fixture workspace, plugins loaded', { timeout: 120_000 }, async () => {
  const h = await launchApp();
  try {
    await waitForShell(h.page);
    assert.equal(await h.page.locator('[data-testid="header-band"]').count(), 1);

    const state = await waitUntil(
      async () => {
        const s = await mainState(h.page);
        return s.windows.length === 1 && s.windows[0].workspacePath ? s : null;
      },
      { label: 'window to learn its workspace' },
    );
    const win = state.windows[0];
    assert.equal(win.workspacePath, h.profile.workspace);
    assert.ok(win.activeSessionId, 'a session is opened for the fixture workspace');
    assert.equal(win.focused, true);

    // The fixture plugin contributes right-region panels, so the title bar
    // must offer the right-column toggle.
    await h.page.waitForSelector('[data-layout-toggle="right"]');

    assert.deepEqual(h.pageErrors, []);
    assert.match(h.logs.stdout, /\[plugins\] kernel ready — 1 plugin\(s\) discovered/);
  } finally {
    await h.close();
  }
});

test('panel tab lifecycle: open mounts a native view; close unmounts it everywhere', { timeout: 120_000 }, async () => {
  const h = await launchApp();
  try {
    await waitForShell(h.page);
    await h.page.waitForTimeout(500);

    await openProbePanel(h.page);

    // 1. Tab pill and native slot exist in the shell DOM.
    const slot = h.page.locator('[data-panel-slots="right"] [data-live-slot]').first();
    await slot.waitFor({ state: 'visible' });
    const slotBox = await slot.boundingBox();

    // 2. Main's logical ledger has the tab (protocol 14).
    const ledger = await waitUntil(
      async () => {
        const tab = ledgerTab(await mainState(h.page), PROBE_PANEL);
        return tab?.mounted ? tab : null;
      },
      { label: 'ledger to contain the probe tab' },
    );
    assert.equal(ledger.pluginId, PLUGIN_ID);
    assert.equal(ledger.panelTitle, 'E2E 探针');
    assert.equal(ledger.region, 'right');
    assert.equal(ledger.focused, true);
    assert.equal(ledger.workspaceId, h.profile.workspace);

    // 3. The native WebContentsView exists at exactly the DOM slot's rect —
    //    the renderer cannot paint this pane, so geometry is checked against
    //    the real view.
    const panes = await waitUntil(
      async () => {
        const p = await nativePanes(h.app);
        return p[0]?.length === 1 ? p[0] : null;
      },
      { label: 'native panel view to attach' },
    );
    assert.ok(panes[0].visible);
    assert.ok(slotBox, 'slot has a layout box');
    assert.deepEqual(
      {
        x: Math.round(slotBox.x),
        y: Math.round(slotBox.y),
        width: Math.round(slotBox.width),
        height: Math.round(slotBox.height),
      },
      panes[0].bounds,
    );

    // 4. The plugin page really loaded in its own origin with the host SDK.
    const probe = await waitUntil(
      async () => {
        const res = await evalInPluginView(
          h.app,
          PROBE_URL,
          `({
            text: document.querySelector('[data-e2e-panel]')?.textContent?.trim() ?? '',
            sdk: document.getElementById('sdk')?.textContent ?? '',
            href: location.href,
          })`,
        );
        return res && res.href?.startsWith(PROBE_URL) ? res : null;
      },
      { label: 'fixture plugin panel to load' },
    );
    assert.match(probe.text, /E2E 探针面板/);
    assert.equal(probe.sdk, 'object');

    // 5. Close through the tab's own close button.
    await h.page.click(`[data-panel-tab-close="${PROBE_PANEL}"]`);

    await waitUntil(
      async () => (await h.page.locator(`[data-panel-tab="${PROBE_PANEL}"]`).count()) === 0,
      { label: 'tab pill to disappear' },
    );
    await waitUntil(
      async () => !ledgerTab(await mainState(h.page), PROBE_PANEL),
      { label: 'ledger to drop the closed tab' },
    );
    await waitUntil(async () => {
      const p = await nativePanes(h.app);
      const urls = await webContentsUrls(h.app);
      return p[0]?.length === 0 && !urls.some((u) => u.startsWith(PROBE_URL));
    }, { label: 'native view + plugin webContents to be torn down' });

    assert.equal(await h.page.locator('[data-panel-kind="live-slot"]').count(), 0);
    assert.deepEqual(h.pageErrors, []);
  } finally {
    await h.close();
  }
});

test('full-window modal hides the native pane and restores it on close', { timeout: 120_000 }, async () => {
  const h = await launchApp();
  try {
    await waitForShell(h.page);
    await h.page.waitForTimeout(500);
    await openProbePanel(h.page);

    const before = await waitUntil(
      async () => {
        const p = await nativePanes(h.app);
        return p[0]?.length === 1 ? p[0][0].bounds : null;
      },
      { label: 'native pane to attach' },
    );

    // Settings is the one host modal that legitimately covers the window; it
    // must take every native pane out of the way (0×0 / detached) so the
    // dialog is not painted underneath it.
    await h.page.click('[data-testid="settings-rail-button"]');
    await h.page.waitForSelector('[data-testid="settings-dialog"]');
    await waitUntil(
      async () => {
        const p = await nativePanes(h.app);
        return (p[0] ?? []).every((v) => v.bounds.width === 0 || v.bounds.height === 0);
      },
      { label: 'native pane to hide for settings' },
    );

    await h.page.keyboard.press('Escape');
    await h.page.waitForSelector('[data-testid="settings-dialog"]', { state: 'detached' });

    const after = await waitUntil(
      async () => {
        const p = await nativePanes(h.app);
        return p[0]?.length === 1 && p[0][0].bounds.width > 0 ? p[0][0].bounds : null;
      },
      { label: 'native pane to come back' },
    );
    assert.deepEqual(after, before);
    assert.ok(ledgerTab(await mainState(h.page), PROBE_PANEL), 'tab is still open in the ledger');
  } finally {
    await h.close();
  }
});

test('open panel tabs survive a restart', { timeout: 180_000 }, async () => {
  let h = await launchApp();
  const root = h.profile.root;
  try {
    await waitForShell(h.page);
    await h.page.waitForTimeout(500);
    await openProbePanel(h.page);
    await waitUntil(
      async () => (await nativePanes(h.app))[0]?.length === 1,
      { label: 'native pane before quit' },
    );
  } finally {
    await h.close({ keepProfile: true });
  }

  h = await launchApp({ profile: createProfile(root) });
  try {
    await waitForShell(h.page);
    await waitForWorkspace(h.page, h.profile.workspace);
    await h.page.waitForTimeout(500);

    // The right column itself comes back collapsed (a deliberate view choice),
    // but its tabs are restored — opening the column must remount the pane.
    await h.page.click('[data-layout-toggle="right"]');
    await h.page.waitForSelector(`[data-panel-tab="${PROBE_PANEL}"][data-state="active"]`);

    await waitUntil(
      async () => (await nativePanes(h.app))[0]?.length === 1,
      { label: 'restored native pane to mount' },
    );
    await waitUntil(
      async () => {
        const res = await evalInPluginView(h.app, PROBE_URL, 'document.documentElement.dataset.e2eReady');
        return res === '1';
      },
      { label: 'restored panel page to load' },
    );
    const tab = await waitUntil(
      async () => ledgerTab(await mainState(h.page), PROBE_PANEL),
      { label: 'restored tab in the ledger' },
    );
    assert.equal(tab.mounted, true);
    assert.equal(tab.workspaceId, h.profile.workspace);
  } finally {
    await h.close();
  }
});
