import type { WebContents } from 'electron';
import type { UiTarget } from '@pi/types';
import { windows, type WindowContext } from '../windows';

/**
 * The webContents an automation command runs against.
 *
 * A target is either the shell renderer (settings dialog, sidebar, title bar,
 * tab strip are all DOM there) or one plugin panel page. Plugin pages are
 * separate `WebContentsView`s, so they get their own CDP session; the browser
 * panel's embedded engine page is deliberately NOT a target — that page keeps
 * running with no debugger attached (anti-bot), and is driven with the
 * `browser_*` tools instead.
 */
export interface ResolvedUiTarget {
  ok: true;
  wc: WebContents;
  windowId: number;
  kind: 'shell' | 'panel';
  label: string;
  /** False when a panel's view is mounted but detached/hidden. */
  visible: boolean;
}

export interface UiTargetError {
  ok: false;
  error: string;
}

function windowFor(sessionId: string | null | undefined): WindowContext | null {
  return windows.forSession(sessionId) ?? windows.focused() ?? windows.all()[0] ?? null;
}

export function resolveUiTarget(
  sessionId: string | null | undefined,
  target: UiTarget,
): ResolvedUiTarget | UiTargetError {
  const ctx = windowFor(sessionId);
  if (!ctx) {
    return { ok: false, error: '窗口不可用：没有显示这个对话的窗口。' };
  }

  if (target === 'shell') {
    const wc = ctx.win.webContents;
    if (!wc || wc.isDestroyed()) {
      return { ok: false, error: '窗口不可用：shell 渲染进程已销毁。' };
    }
    return {
      ok: true,
      wc,
      windowId: ctx.windowId,
      kind: 'shell',
      label: 'shell',
      visible: true,
    };
  }

  const tabKey = target.panelTabKey;
  if (!tabKey) {
    return { ok: false, error: '缺少 panelTabKey。' };
  }
  if (!ctx.pluginWebViews) {
    return { ok: false, error: '窗口不可用：插件面板还没初始化。' };
  }
  const wc = ctx.pluginWebViews.webContentsForTab(tabKey);
  if (!wc || wc.isDestroyed()) {
    return {
      ok: false,
      error: `面板标签「${tabKey}」没有已挂载的页面。先用 ui_control 的 panel.focus 或 panel.open 打开它。`,
    };
  }
  const url = wc.getURL();
  // The guard that keeps engine pages CDP-free: only plugin pages are
  // resolvable here. An engine page would be an http(s) URL and must be
  // driven by browser_* (native input, no debugger).
  if (!url.startsWith('pi-plugin://')) {
    return {
      ok: false,
      error: '这个目标不是插件面板页；浏览器里的网页请用 browser_* 工具操作。',
    };
  }
  return {
    ok: true,
    wc,
    windowId: ctx.windowId,
    kind: 'panel',
    label: tabKey,
    visible: ctx.pluginWebViews.isTabAttached(tabKey),
  };
}
