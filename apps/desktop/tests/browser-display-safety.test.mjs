/**
 * Display browsing must never attach CDP.
 *
 * The host splits browser capabilities in two: display calls (address bar, new
 * tab, tab restore, toolbar back/forward/reload, tab management) go straight to
 * BrowserManager, while automation calls (evaluate, click, screenshot, getState,
 * navigate) lazily attach the CDP debugger. That split is what keeps a
 * user-browsed page looking like a plain tab — zhipin.com and similar anti-bot
 * scripts loop the page the moment they see the debugger.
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
  const calls = { connect: [], evaluate: 0, click: 0, screenshot: 0, snapshot: 0 };
  let connected = false;
  const manager = {
    calls,
    isConnected: () => connected,
    connect: async (_tabId, reason) => {
      calls.connect.push(reason ?? '(unreasoned)');
      connected = true;
    },
    // Display-side operations.
    openUrl: async (url) => ({ url, title: url }),
    getUrl: async () => ({ url: 'https://example.com/', title: 'Example' }),
    navigateBack: () => {},
    navigateForward: () => {},
    reload: () => {},
    setSplitPartner: () => {},
    // Automation-side operations.
    navigate: async (url) => ({ url, title: url, page: {} }),
    evaluate: async () => {
      calls.evaluate += 1;
      return { result: null };
    },
    click: async () => {
      calls.click += 1;
      return { ok: true };
    },
    screenshot: async () => {
      calls.screenshot += 1;
      return { data: '' };
    },
    getSnapshot: async () => {
      calls.snapshot += 1;
      return '(snapshot)';
    },
  };
  return manager;
}

function makeHub() {
  const manager = makeManager();
  const tabRegistry = {
    list: () => [],
    newTab: () => ({ id: 'w1:t1', url: '' }),
    activateTab: () => {},
    closeTab: () => {},
    reorderTab: () => {},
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
];

for (const [method, params] of DISPLAY_CALLS) {
  test(`display capability ${method} never attaches CDP`, async () => {
    const { call, manager } = makeHub();
    await call(method, params);
    assert.deepEqual(manager.calls.connect, [], `${method} must not connect the debugger`);
  });
}

const AUTOMATION_CALLS = [
  ['browser.navigate', { url: 'https://example.com/', tabId: 'w1:t1' }],
  ['browser.evaluate', { expression: '1', tabId: 'w1:t1' }],
  ['browser.getState', { tabId: 'w1:t1' }],
  ['browser.screenshot', { tabId: 'w1:t1' }],
  ['browser.click', { selector: '#a', tabId: 'w1:t1' }],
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
