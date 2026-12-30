/**
 * Display browsing must never attach CDP.
 *
 * Everything that reads or writes the page — display navigation, evaluation,
 * snapshots, clicks, fills, hover, select, scroll, frames, viewport
 * screenshots — runs on Electron's native APIs (executeJavaScript,
 * WebFrameMain, sendInputEvent, capturePage) and must never attach the CDP
 * debugger. Only two operations still need CDP: file upload (Chromium's file
 * chooser interception) and full-page capture beyond the viewport. That split
 * is what keeps a user-browsed page looking like a plain browser — zhipin.com
 * and similar anti-bot scripts loop the page when they see a debugger (in
 * particular when `Runtime.enable` makes console serialization slow).
 *
 * A regression here is invisible: the page still renders, it just starts
 * reloading itself. So pin the split at the capability boundary: every display
 * capability must leave `manager.connect` untouched, and every automation
 * capability must attach exactly once.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapabilityHub } from '../src/main/plugins/capability-hub.ts';

const PLUGIN_ID = 'com.pi.browser';

function makeManager() {
  const calls = { connect: [], connectTabs: [], evaluate: 0, click: 0, screenshot: 0, snapshot: 0 };
  let connected = false;
  const manager = {
    calls,
    isConnected: () => connected,
    knowsTab: (tabId) => tabId !== 'w1:gone',
    connect: async (tabId, reason) => {
      calls.connect.push(reason ?? '(unreasoned)');
      calls.connectTabs.push(tabId ?? '(active)');
      connected = true;
    },
    // Display-side operations.
    openUrl: async (url) => ({ url, title: url }),
    getUrl: async () => ({ url: 'https://example.com/', title: 'Example' }),
    navigateBack: () => {},
    navigateForward: () => {},
    reload: () => {},
    setSplitPartner: () => {},
    // Native (debugger-free) automation operations.
    navigate: async (url) => ({ url, title: url, page: {} }),
    evaluate: async () => {
      calls.evaluate += 1;
      return { result: null };
    },
    click: async () => {
      calls.click += 1;
      return { ok: true };
    },
    describe: async (selector) => ({ target: selector, targets: [selector] }),
    getText: async () => ({ text: '' }),
    fill: async (selector, value) => ({ selector, value }),
    hover: async (selector) => ({ selector, hovered: true }),
    selectOption: async (selector, value) => ({ selector, value, selected: true }),
    scroll: async (direction, amount) => ({ direction, amount }),
    find: async () => [],
    screenshot: async () => {
      calls.screenshot += 1;
      return { data: '' };
    },
    getSnapshot: async () => {
      calls.snapshot += 1;
      return '(snapshot)';
    },
    // The two CDP-bound operations left.
    upload: async (_selector, files) => ({ attached: true, files }),
  };
  return manager;
}

function makeHub(overrides = {}) {
  const manager = makeManager();
  const tabRegistry = {
    list: () => [],
    newTab: () => ({ id: 'w1:t1', url: '' }),
    activateTab: () => {},
    closeTab: () => {},
    reorderTab: () => {},
    ...overrides.tabRegistry,
  };
  const hub = new CapabilityHub({
    registry: {
      get: (id) => (id === PLUGIN_ID ? { manifest: { permissions: ['browser'] } } : undefined),
      getDataDir: () => '/tmp/pi-browser-test-data',
    },
    emitEvent: () => {},
    browserRouter: { resolve: () => ({ windowId: 1, manager, tabRegistry }) },
  });
  const call = (method, params = {}) => hub.dispatch(PLUGIN_ID, method, params);
  return { hub, manager, call };
}

const DISPLAY_CALLS = [
  ['browser.openUrl', { url: 'https://example.com/', tabId: 'w1:t1' }],
  ['browser.openExternal', { url: 'https://example.com/' }],
  ['browser.getUrl', { tabId: 'w1:t1' }],
  ['browser.back', { tabId: 'w1:t1' }],
  ['browser.forward', { tabId: 'w1:t1' }],
  ['browser.reload', { tabId: 'w1:t1' }],
  ['browser.setSplitTabs', { sessionId: 's', tabId: 'w1:t1' }],
  ['browser.tabList', { sessionId: 's' }],
  ['browser.newTab', { sessionId: 's' }],
  ['browser.reorderTab', { sessionId: 's', tabId: 'w1:t1' }],
  ['browser.activateTab', { sessionId: 's', tabId: 'w1:t1' }],
  ['browser.closeTab', { tabId: 'w1:t1' }],
  // Native automation: executeJavaScript / sendInputEvent / WebFrameMain /
  // capturePage. None of these needs a debugger.
  ['browser.navigate', { url: 'https://example.com/', tabId: 'w1:t1' }],
  ['browser.evaluate', { expression: 'document.title', tabId: 'w1:t1' }],
  ['browser.getState', { tabId: 'w1:t1' }],
  ['browser.screenshot', { tabId: 'w1:t1' }],
  ['browser.click', { selector: '#a', tabId: 'w1:t1' }],
  ['browser.describe', { selector: '#a', tabId: 'w1:t1' }],
  ['browser.getText', { tabId: 'w1:t1' }],
  ['browser.fill', { selector: '#a', value: 'x', tabId: 'w1:t1' }],
  ['browser.hover', { selector: '#a', tabId: 'w1:t1' }],
  ['browser.select', { selector: '#s', value: 'x', tabId: 'w1:t1' }],
  ['browser.scroll', { direction: 'down', amount: 200, tabId: 'w1:t1' }],
  ['browser.find', { query: 'login', tabId: 'w1:t1' }],
];

for (const [method, params] of DISPLAY_CALLS) {
  test(`display capability ${method} never attaches CDP`, async () => {
    const { call, manager } = makeHub();
    await call(method, params);
    assert.deepEqual(manager.calls.connect, [], `${method} must not connect the debugger`);
  });
}

// The only two operations still bound to CDP.
const AUTOMATION_CALLS = [
  ['browser.upload', { selector: '#f', files: ['/tmp/a'], tabId: 'w1:t1' }],
  ['browser.screenshot', { fullPage: true, tabId: 'w1:t1' }],
];

for (const [method, params] of AUTOMATION_CALLS) {
  test(`automation capability ${method} attaches CDP once and names itself`, async () => {
    const { call, manager } = makeHub();
    await call(method, params);
    assert.deepEqual(
      manager.calls.connect,
      [method],
      `${method} must attach the debugger exactly once, naming itself for the display-tab warning`,
    );
  });
}

test('automation attaches the tab it names, not the manager active tab', async () => {
  // Regression: bm() used to connect(undefined) — the manager's ACTIVE tab —
  // while the operation ran on the tabId the caller named. A background call
  // therefore put a debugger on whatever page the user was reading, and
  // zhipin.com's anti-bot detector reloaded that page in a loop.
  const { call, manager } = makeHub();
  await call('browser.upload', { selector: '#f', files: ['/tmp/a'], tabId: 'w1:t7' });
  assert.deepEqual(manager.calls.connectTabs, ['w1:t7']);
});

test('an unknown tabId is not attached (nothing to attach to)', async () => {
  const { call, manager } = makeHub();
  await call('browser.upload', { selector: '#f', files: ['/tmp/a'], tabId: 'w1:gone' });
  assert.deepEqual(manager.calls.connect, []);
});

test('browser.newTab echoes the requested url while the tab is still loading', async () => {
  // getURL() is empty (or about:blank) until the navigation commits. A caller
  // opening a tab straight onto a URL uses the echoed URL to know the load is
  // already under way instead of issuing a second navigation.
  for (const live of ['', 'about:blank']) {
    const { call } = makeHub({ tabRegistry: { newTab: () => ({ id: 'w1:t9', url: live }) } });
    const res = await call('browser.newTab', { sessionId: 's', url: 'https://link.example/page' });
    assert.deepEqual(res, { tabId: 'w1:t9', url: 'https://link.example/page' }, `live=${live}`);
  }
});

test('browser.newTab keeps the live url once the tab has committed one', async () => {
  const { call } = makeHub({
    tabRegistry: { newTab: () => ({ id: 'w1:t9', url: 'https://redirected.example/final' }) },
  });
  const res = await call('browser.newTab', { sessionId: 's', url: 'https://link.example/page' });
  assert.equal(res.url, 'https://redirected.example/final');
});
