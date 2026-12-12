import { app, ipcMain } from 'electron';
import type { UpdateAsset } from '@pi/types';
import type { UpdateManager } from './manager';

function sanitizeAsset(raw: unknown): UpdateAsset | null {
  if (!raw || typeof raw !== 'object') return null;
  const { name, url, size, sha256 } = raw as Record<string, unknown>;
  if (typeof url !== 'string') return null;
  return {
    name: typeof name === 'string' ? name : '',
    url,
    size: typeof size === 'number' && Number.isFinite(size) ? size : 0,
    sha256: typeof sha256 === 'string' ? sha256 : null,
  };
}

/**
 * 设置 → 关于 — the only place the update UI lives.
 *
 * Download progress is broadcast by the manager rather than replied to the
 * calling window: a launch download has no requester, and a download started
 * in one window must show in 关于 of every window, not just the one that
 * clicked. `pi:update:open` is sent to one window — the one the user is
 * looking at — and only carries the instruction to show 关于.
 */
export function registerUpdateIpc(manager: UpdateManager): void {
  ipcMain.handle('pi:update:check', () => manager.check());

  ipcMain.handle('pi:update:state', () => manager.downloadState());

  /**
   * A renderer that mounted after the launch "show 关于" push went out asks
   * once for the request; true means open the page.
   */
  ipcMain.handle('pi:update:consume-open', () => manager.consumeOpenRequest());

  ipcMain.handle('pi:update:get-prefs', () => manager.getPrefs());

  ipcMain.handle('pi:update:set-prefs', (_event, patch: unknown) => manager.setPrefs(patch));

  ipcMain.handle('pi:update:download', (_event, payload: unknown) => {
    const asset = sanitizeAsset(payload);
    if (!asset) return { ok: false, filePath: null, error: '下载地址无效。' };
    return manager.download(asset);
  });

  ipcMain.handle('pi:update:cancel', () => {
    manager.cancel();
  });

  ipcMain.handle('pi:update:install', async (_event, filePath: unknown) => {
    const result = await manager.openInstaller(filePath);
    if (result.ok && result.willQuit) {
      // The answer reaches the renderer first, then the app goes away so the
      // installer can replace it — a short delay, not `will-quit` hooks, so
      // the renderer can paint 正在退出并安装… instead of vanishing mid-state.
      const timer = setTimeout(() => app.quit(), 600);
      timer.unref?.();
    }
    return result;
  });

  ipcMain.handle('pi:update:reveal', (_event, filePath: unknown) => manager.reveal(filePath));

  // The 关于 footer links "下载文件夹" here: a fixed, service-owned path, not
  // a renderer-supplied one — this must not become a general open-any-path API.
  ipcMain.handle('pi:update:open-downloads', () => manager.openDownloadsDir());
}
