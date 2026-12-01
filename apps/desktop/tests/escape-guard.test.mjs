/**
 * Regression: zhipin.com's SEO landing page escapes its tab with
 * `window.close()` followed synchronously by `history.back()` (see
 * escape-guard.ts). In Electron that blanks the tab. The guard must swallow
 * the paired back, while leaving ordinary back navigation — and a user's
 * toolbar back — alone.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { ESCAPE_GUARD_JS } from '../src/main/browser/escape-guard.ts';

/** A page-like context whose real history.back/go record their calls. */
function fakePage() {
  const calls = { back: 0, go: [] };
  const history = {
    back() { calls.back += 1; },
    go(n) { calls.go.push(n); },
  };
  const timers = [];
  const ctx = {
    window: {},
    history,
    console,
    setTimeout(fn) { timers.push(fn); return timers.length; },
  };
  vm.createContext(ctx);
  vm.runInContext(ESCAPE_GUARD_JS, ctx);
  return { ctx, calls, history, flushTimers: () => timers.splice(0).forEach((fn) => fn()) };
}

test('the back immediately after close() is swallowed', () => {
  const { ctx, calls, history } = fakePage();
  ctx.window.close();
  history.back();
  assert.equal(calls.back, 0, 'paired back must not navigate away');
});

test('the go() immediately after close() is swallowed too', () => {
  const { ctx, calls, history } = fakePage();
  ctx.window.close();
  history.go(-1);
  assert.deepEqual(calls.go, []);
});

test('a plain back()/go() still navigates', () => {
  const { calls, history } = fakePage();
  history.back();
  history.go(-2);
  assert.equal(calls.back, 1);
  assert.deepEqual(calls.go, [-2]);
});

test('only the one back right after close is swallowed; the next works', () => {
  const { ctx, calls, history } = fakePage();
  ctx.window.close();
  history.back(); // swallowed
  history.back(); // real
  assert.equal(calls.back, 1);
});

test('once the close timer fires the flag clears, so a later back works', () => {
  const { ctx, calls, history, flushTimers } = fakePage();
  ctx.window.close();
  flushTimers(); // setTimeout(…, 0) ran: closing=false
  history.back();
  assert.equal(calls.back, 1);
});

test('injecting twice (addScript + injectHelpers) does not break the guard', () => {
  const { ctx, calls, history } = fakePage();
  vm.runInContext(ESCAPE_GUARD_JS, ctx); // second injection on the same document
  ctx.window.close();
  history.back();
  assert.equal(calls.back, 0, 'still swallowed after a second injection');
  history.back();
  assert.equal(calls.back, 1, 'normal back still works after a second injection');
});
