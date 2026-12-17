import { ipcMain } from 'electron';
import { windows } from '@main/windows';
import type { PluginSystem } from '@main/plugins';
import type { UiCommand } from '@pi/types';

/**
 * Test-only IPC surface for the E2E suite (e2e/), registered ONLY when the
 * launcher sets `PI_E2E=1`.
 *
 * The smoke tests drive the real app through its own renderer and CDP, but a
 * few assertions need state that lives in main (window registry, panel-tab
 * ledger, UI command routing). This bridge exposes exactly those reads and
 * the existing `runUiCommand` — no product behaviour, no writes invented for
 * tests. The channel names carry `e2e` so an accidental call is obvious.
 */
export function registerE2eBridge(pluginSystem: PluginSystem): void {
  ipcMain.handle('pi:e2e:state', () => ({
    windows: windows.all().map((ctx) => ({
      windowId: ctx.windowId,
      layoutId: ctx.layoutId,
      workspaceId: ctx.workspaceId,
      workspacePath: ctx.workspacePath,
      activeSessionId: ctx.activeSessionId,
      focused: windows.focused()?.windowId === ctx.windowId,
      bounds: ctx.win.getBounds(),
      visible: ctx.win.isVisible(),
    })),
    panelTabs: pluginSystem.panelTabs.allRecords(),
  }));

  ipcMain.handle(
    'pi:e2e:ui-command',
    (_event, payload: { sessionId?: string | null; command: UiCommand }) =>
      windows.runUiCommand(payload?.sessionId ?? null, payload.command),
  );
}
