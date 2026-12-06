/**
 * Scripts injected into the page's OWN world (world 0) at document start.
 *
 * They are shipped to the engine preload, which runs before any page script in
 * every frame (main frame and iframes), so they no longer depend on CDP's
 * Page.addScriptToEvaluateOnNewDocument or on `dom-ready` timing.
 *
 * - ESCAPE_GUARD_JS: swallow the close()/history.back() pair zhipin's anti-bot
 *   dance fires at a timer, without a debugger-attached signal.
 * - DIALOG_GUARD_JS: Electron's default for confirm() is "accept", so a
 *   page's "删除全部?" would silently confirm. Dismiss unless the action asked
 *   for accept, and report the message over the console channel (the host
 *   reads `__pi-dialog:` lines; non-ASCII travels percent-encoded because
 *   Electron's console-message text path mangles raw UTF-8).
 *
 * This is deliberately the only main-world injection left: a page calls its
 * own `window.confirm`/`window.close`, so an isolated world (where the rest of
 * the automation helpers live) cannot intercept them.
 */
import { ESCAPE_GUARD_JS } from '../main/browser/escape-guard';

export { ESCAPE_GUARD_JS };

export const DIALOG_GUARD_JS = `
(function () {
  try {
    if (window.__piDialogGuard) return;
    window.__piDialogGuard = true;
    // Capture the console function at document start: a page that later
    // replaces console.log must not be able to silence the report.
    var rawLog = console.log;
    function note(kind, message) {
      try {
        rawLog.call(
          console,
          '__pi-dialog:' + kind + ':' +
            encodeURIComponent(String(message == null ? '' : message).slice(0, 500)),
        );
      } catch (e) {}
    }
    window.alert = function (m) { note('alert', m); };
    window.confirm = function (m) { note('confirm', m); return window.__piDialogAccept === true; };
    window.prompt = function (m) { note('prompt', m); return window.__piDialogAccept === true ? '' : null; };
  } catch (e) {}
})();`;

export const PAGE_GUARDS_JS = `${ESCAPE_GUARD_JS}\n${DIALOG_GUARD_JS}`;
