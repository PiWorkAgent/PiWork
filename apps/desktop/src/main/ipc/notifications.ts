import { app, ipcMain, Notification } from 'electron';
import type { WindowRegistry } from '@main/windows';
import { hostWindowOf } from './guard';

interface TaskNotificationRequest {
  kind?: 'complete' | 'error';
  title?: string;
  body?: string;
  sessionId?: string | null;
  workspaceId?: string | null;
  /** Show an OS notification (通知中心 / toast / libnotify). */
  system?: boolean;
  /** Flash the taskbar (Windows/Linux) or bounce the Dock icon (macOS). */
  attention?: boolean;
}

/** Notifications are garbage-collected if nothing references them. */
const live = new Set<Notification>();

/**
 * Task-outcome reminders from the renderer.
 *
 * The renderer owns the decision (preferences, foreground check, sound), main
 * only shows the OS surface and routes the click back to the right window and
 * conversation. One channel for every platform: Electron's Notification is the
 * cross-platform wrapper around macOS NSUserNotification / Windows toast /
 * Linux libnotify.
 */
export function registerNotificationIpc(windows: WindowRegistry): void {
  // Whether this window is actually focused. The renderer's `document.hasFocus()`
  // is false while a native plugin/browser pane inside the window holds focus —
  // the user is still in PiWork, so only main can answer this correctly.
  ipcMain.handle('pi:notify:window-focused', (event) => {
    const ctx = hostWindowOf(event);
    if (!ctx || ctx.win.isDestroyed()) return false;
    return ctx.win.isFocused();
  });

  ipcMain.handle('pi:notify:task', (event, payload: TaskNotificationRequest) => {
    // Only a window's own shell renderer may raise an app reminder.
    const ctx = hostWindowOf(event);
    if (!ctx) return { ok: false, error: 'untrusted sender' };

    const title = typeof payload?.title === 'string' ? payload.title.slice(0, 120) : '';
    const body = typeof payload?.body === 'string' ? payload.body.slice(0, 500) : '';
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : null;
    const workspaceId = typeof payload?.workspaceId === 'string' ? payload.workspaceId : null;
    const win = ctx.win;

    let shown = false;
    // `silent: true` keeps the OS from adding its own alert sound: the
    // renderer plays PiWork's chime, which is the same on all three platforms
    // (and only when the user left it on).
    if (payload?.system !== false && (title || body) && Notification.isSupported()) {
      const notification = new Notification({ title: title || 'PiWork', body, silent: true });
      live.add(notification);
      const release = () => {
        live.delete(notification);
      };
      notification.once('close', release);
      notification.once('failed', release);
      notification.on('click', () => {
        live.delete(notification);
        if (win.isDestroyed()) return;
        windows.focus(ctx.windowId);
        if (sessionId) windows.send(win, 'pi:window:show-session', { sessionId, workspaceId });
      });
      notification.show();
      shown = true;
    }

    // Attention request is independent of the notification: it also works on
    // Linux desktops without a notification daemon.
    if (payload?.attention && !win.isDestroyed() && !win.isFocused()) {
      if (process.platform === 'darwin') {
        app.dock?.bounce('informational');
      } else {
        win.flashFrame(true);
        win.once('focus', () => {
          if (!win.isDestroyed()) win.flashFrame(false);
        });
      }
    }

    return { ok: true, shown };
  });
}
