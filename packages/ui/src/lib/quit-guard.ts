import { usePanelStore } from '@/stores/panel-store';
import { panelIdOfTab } from './tab-keys';

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

/**
 * How long the whole pass may take before it gives up and cancels the close.
 *
 * Each plugin tab is bounded by the backend's own beforeClose timeout (8 s),
 * so this only guards against a renderer-side wedging: answering "deny" is
 * the safe direction — the quit is cancelled and can be retried.
 */
const DEADLINE_MS = 30_000;

/**
 * May this window close? Asks every open plugin tab, because the buffers it
 * may be discarding live in plugin pages and only their `panel.beforeClose`
 * callbacks can vouch for them.
 *
 * Sequential on purpose: one confirmation dialog at a time instead of N
 * stacked ones. A backend that errors or does not answer is treated the way
 * tab-close treats it — a dead backend must not trap the user.
 */
interface CloseGuardApi {
  on?: (channel: string, callback: (payload: unknown) => void) => void;
  invoke?: Invoke;
}

let installed = false;

/**
 * Wire "may this window close?" to the shell bridge. Called from the shell
 * renderer's boot effect.
 *
 * Idempotent on purpose: React StrictMode mounts effects twice in dev, and a
 * second listener would ask every plugin tab — and show every confirmation
 * dialog — twice.
 */
export function installQuitGuard(api: CloseGuardApi): void {
  if (installed || !api.on || !api.invoke) return;
  installed = true;
  const invoke = api.invoke;
  api.on('pi:app:confirm-close', (payload) => {
    const requestId = (payload as { requestId?: string } | undefined)?.requestId;
    if (!requestId) return;
    void allowWindowClose(invoke)
      // A crash in the check itself must not make the app unclosable.
      .catch(() => true)
      .then((allow) => {
        void invoke('pi:app:confirm-close-reply', { requestId, allow }).catch(
          () => undefined,
        );
      });
  });
}

export async function allowWindowClose(invoke: Invoke): Promise<boolean> {
  const { panels, openPanelIds } = usePanelStore.getState();
  const keys = [...new Set(Object.values(openPanelIds).flat())];
  const deadline = Date.now() + DEADLINE_MS;
  for (const key of keys) {
    if (Date.now() > deadline) return false;
    const entry = panels.find((panel) => panel.id === panelIdOfTab(key));
    // Host panels hold no buffers a plugin backend could vouch for.
    if (!entry || entry.source === 'host' || !entry.pluginId || !entry.panelId) continue;
    try {
      const response = (await invoke('pi:plugin:request-close', {
        pluginId: entry.pluginId,
        panelId: entry.panelId,
        tabId: key,
      })) as { allow?: boolean } | undefined;
      if (response?.allow === false) return false;
    } catch {
      // Unreachable backend: nothing is being held, so it cannot veto.
    }
  }
  return true;
}
