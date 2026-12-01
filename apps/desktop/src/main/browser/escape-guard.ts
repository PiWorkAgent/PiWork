/**
 * Keep a page from escaping its tab through `window.close()` + `history.back()`.
 *
 * zhipin.com's SEO landing page (the `/chengshi/c…/?seoRefer=index` page its
 * homepage redirects to) calls both back-to-back in one function — `Bm` in
 * static.zhipin.com's geek main.js — and repeats it on a timer. In Chrome the
 * first is ignored (a tab cannot close itself) and the second lands on the
 * previous history entry, usually the page the user came from. In Electron
 * `window.close()` destroys the webContents, and the back navigation blanks
 * whatever the tab shows — the "BOSS直聘 白屏" users see when the previous entry
 * is an empty new tab. So neutralise the pair: remember that a close was
 * requested and swallow the `history.back()`/`go()` it triggers synchronously.
 * A user-initiated back (the toolbar) never goes through the page's
 * `history.back()`, so it is unaffected.
 *
 * Injected only for automation: as a new-document script in `connect()` (before
 * any page script) and again from `injectHelpers` at did-finish-load — both on
 * the automation path. A tab a human is merely viewing is never touched, so
 * display stays fingerprint-free. Both injections are idempotent.
 */
export const ESCAPE_GUARD_JS = `
(function () {
  try {
    var st = window.__piEscapeState || (window.__piEscapeState = { closing: false });
    try {
      window.close = function () {
        st.closing = true;
        setTimeout(function () { st.closing = false; }, 0);
      };
    } catch (e) {}
    if (!window.__piBackGuard) {
      window.__piBackGuard = true;
      var ob = history.back, og = history.go;
      history.back = function () {
        if (st.closing) { st.closing = false; return; }
        return ob.apply(history, arguments);
      };
      history.go = function (n) {
        if (st.closing) { st.closing = false; return; }
        return og.apply(history, arguments);
      };
    }
  } catch (e) {}
})();
`;
