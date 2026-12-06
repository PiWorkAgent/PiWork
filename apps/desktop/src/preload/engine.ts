/**
 * Preload for the embedded browser engine (every tab view, every frame).
 *
 * Two jobs, both without CDP:
 *
 *  1. Install the page guards in the page's OWN world at document start
 *     (`world 0`), before any page script runs. A page calls its own
 *     `window.confirm`/`window.close`, so only the main world can guard them;
 *     doing it here removes the old `dom-ready` race.
 *
 *  2. Execute automation code in an ISOLATED world (`HELPERS_WORLD`) on
 *     request from the main process. Helpers, snapshots, actionability and the
 *     ref table live there: the page shares the DOM but cannot see, patch or
 *     forge any of it. Page globals are deliberately invisible to this world —
 *     only DOM APIs are available.
 *
 * The bridge is invisible to the page: nothing is exposed through
 * contextBridge, and `contextIsolation` keeps ipcRenderer out of reach.
 */
import { ipcRenderer, webFrame } from 'electron';
import { PAGE_GUARDS_JS } from '../shared/page-guards';
import { BROWSER_HELPERS_JS } from '../main/browser/browser-helpers';
import {
  ENGINE_EXEC_CHANNEL,
  ENGINE_HELPERS_WORLD,
  ENGINE_REPLY_CHANNEL,
} from '../shared/engine-ipc';

/** World 0 is the page's main world (used only for the guards). */
const MAIN_WORLD = 0;

interface ExecRequest {
  id: number;
  code: string;
}

interface ExecReply {
  id: number;
  ok: boolean;
  value?: unknown;
  error?: string;
}

// Guards first, in the page's world, before the parser runs any page script.
webFrame.executeJavaScriptInIsolatedWorld(MAIN_WORLD, [{ code: PAGE_GUARDS_JS }]).catch(() => {});

// Helpers live in the isolated world, installed once per document. The
// preload context is re-created on every navigation, so this resets with it.
let helpersInstalled: Promise<void> | null = null;
function ensureHelpers(): Promise<void> {
  if (!helpersInstalled) {
    helpersInstalled = webFrame
      .executeJavaScriptInIsolatedWorld(ENGINE_HELPERS_WORLD, [{ code: BROWSER_HELPERS_JS }])
      .then(() => undefined)
      .catch(() => undefined);
  }
  return helpersInstalled;
}

ipcRenderer.on(ENGINE_EXEC_CHANNEL, async (_event, msg: ExecRequest) => {
  if (!msg || typeof msg.id !== 'number' || typeof msg.code !== 'string') return;
  let reply: ExecReply;
  try {
    await ensureHelpers();
    const value = await webFrame.executeJavaScriptInIsolatedWorld(ENGINE_HELPERS_WORLD, [
      { code: msg.code },
    ]);
    reply = { id: msg.id, ok: true, value };
  } catch (err) {
    reply = {
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  try {
    ipcRenderer.send(ENGINE_REPLY_CHANNEL, reply);
  } catch {
    // A non-cloneable result (DOM node, function) — report no value rather
    // than leaving the caller to time out.
    ipcRenderer.send(ENGINE_REPLY_CHANNEL, { id: msg.id, ok: false, error: 'uncloneable' });
  }
});
