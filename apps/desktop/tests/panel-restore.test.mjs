/**
 * Restoring multi-tab panels.
 *
 * A host tab's open params are its restore token: after a restart the plugin
 * backend is new, engine handles are dead, and only what the host persisted can
 * bring the tab back. Three framework rules make that safe for every plugin,
 * not just one:
 *
 *  - `panel.updateTab({ params })` MERGES into the token. A backend that
 *    publishes `{}` (nothing to report yet) must not erase the persisted URL.
 *  - titles have explicit semantics: null clears, '' means "not yet".
 *  - every tab can carry a stable `identity` (a URL, a path). `panel.open`
 *    with the same identity surfaces the existing tab instead of adding a
 *    duplicate — across restarts, when volatile handles have changed.
 *
 * Plus: a plugin backend that restarts is new to every already-open tab, so
 * the mount/activation reports are replayed to it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usePanelStore } from '../../../packages/ui/src/stores/panel-store.ts';
import { PluginWebViews } from '../src/main/plugins/plugin-webview.ts';

const DOCS = 'plugin:com.test:docs';

function reset() {
  usePanelStore.setState({
    panels: [],
    focusedId: { left: null, right: null },
    openPanelIds: { left: [], right: [] },
    panelOrder: { left: [], right: [] },
    splitGroups: { left: [], right: [] },
    currentSessionId: null,
    sessionPanels: {},
    sessionOrder: [],
    mountedIds: [],
    recency: [],
    runtime: {},
    params: {},
    tabTitles: {},
    tabIdentity: {},
    activationNonces: {},
    pluginPanelsSynced: false,
  });
}

function state() {
  return usePanelStore.getState();
}

function register() {
  state().setPluginPanels([
    {
      id: 'com.test',
      name: 'Test',
      version: '1.0.0',
      state: 'active',
      panels: [{ id: 'docs', title: '文档', entry: './ui/index.html', multiInstance: true }],
    },
  ]);
}

test('updateTab merges params so a partial publish cannot erase the restore token', () => {
  reset();
  register();
  const s = state();
  s.openPanel(DOCS, { params: { engineTabId: 'e1' }, identity: 'https://a.example' });
  const key = state().openPanelIds.right[0];

  // A later publish that only knows the URL keeps the live handle.
  s.updateTab(key, { params: { url: 'https://a.example' } });
  assert.deepEqual(state().params[key], { engineTabId: 'e1', url: 'https://a.example' });

  // `{}` is "nothing to report", not "clear everything".
  const before = state().params;
  state().updateTab(key, { params: {} });
  assert.equal(state().params, before);

  // Clearing is explicit.
  state().updateTab(key, { params: { file: '/work/a.md' }, replaceParams: true });
  assert.deepEqual(state().params[key], { file: '/work/a.md' });
});

test('titles: null clears, a non-empty string sets, an empty string is ignored', () => {
  reset();
  register();
  const s = state();
  s.openPanel(DOCS, { params: { file: '/work/a.md' } });
  const key = state().openPanelIds.right[0];

  s.updateTab(key, { title: 'README' });
  assert.equal(state().tabTitles[key], 'README');

  // A backend that has no title yet must not wipe the captured one.
  s.updateTab(key, { title: '' });
  assert.equal(state().tabTitles[key], 'README');

  s.updateTab(key, { title: null });
  assert.equal(state().tabTitles[key], undefined);
});

test('the same identity focuses the existing tab instead of adding a duplicate', () => {
  reset();
  register();
  const s = state();
  s.openPanel(DOCS, { params: { engineTabId: 'old', url: 'https://news.example' }, identity: 'https://news.example' });
  const key = state().openPanelIds.right[0];

  // A new backend re-opens the same page; the engine handle changed but the
  // document did not. One tab, carrying the new handle.
  state().openPanel(DOCS, { params: { engineTabId: 'new', url: 'https://news.example' }, identity: 'https://news.example' });
  assert.deepEqual(state().openPanelIds.right, [key]);
  assert.equal(state().focusedId.right, key);
  assert.deepEqual(state().params[key], { engineTabId: 'new', url: 'https://news.example' });

  // A different document still gets its own tab.
  state().openPanel(DOCS, { params: { url: 'https://other.example' }, identity: 'https://other.example' });
  assert.equal(state().openPanelIds.right.length, 2);
});

test('identity travels with the session stash', () => {
  reset();
  register();
  const s = state();
  s.enterSession('A');
  s.openPanel(DOCS, { params: { file: '/work/a.md' }, identity: '/work/a.md' });
  const key = state().openPanelIds.right[0];

  state().enterSession('B');
  assert.deepEqual(state().openPanelIds.right, []);
  state().enterSession('A');
  assert.deepEqual(state().openPanelIds.right, [key]);

  // Reopening the same document in the restored conversation lands in the
  // restored tab, not a twin.
  state().openPanel(DOCS, { params: { file: '/work/a.md', line: 3 }, identity: '/work/a.md' });
  assert.deepEqual(state().openPanelIds.right, [key]);
  assert.deepEqual(state().params[key], { file: '/work/a.md', line: 3 });
});

test('closing a tab forgets its identity', () => {
  reset();
  register();
  const s = state();
  s.openPanel(DOCS, { params: { file: '/work/a.md' }, identity: '/work/a.md' });
  const key = state().openPanelIds.right[0];
  assert.equal(state().tabIdentity[key], '/work/a.md');
  state().closeTab('right', key);
  assert.equal(state().tabIdentity[key], undefined);
});

function makeWebViews() {
  return new PluginWebViews({
    registry: { get: () => undefined },
    liveSlots: { setFactory() {}, unregister() {}, detach() {} },
    getWindow: () => null,
  });
}

function fakeView() {
  const sent = [];
  return {
    sent,
    view: {
      webContents: {
        isDestroyed: () => false,
        send: (channel, payload) => sent.push({ channel, payload }),
      },
    },
  };
}

test('a restarted backend is replayed every mounted/activated tab of its plugin', () => {
  const webViews = makeWebViews();
  const slot = 'com.test:docs:tab-1';
  const params = { file: '/work/a.md' };

  // Both reports arrive before the view exists (new tab), so both are only in
  // the replay maps — exactly the state a restarted backend needs.
  webViews.handlePanelMounted({ slotId: slot, panelId: 'docs', tabId: 'tab-1', params });
  webViews.handlePanelActivated({ slotId: slot, panelId: 'docs', tabId: 'tab-1', params });
  // A view of another plugin must not receive this plugin's reports.
  webViews.handlePanelMounted({ slotId: 'com.other:docs', panelId: 'docs', tabId: 'x', params: {} });

  const { sent, view } = fakeView();
  webViews.views.set(slot, view);
  const other = fakeView();
  webViews.views.set('com.other:docs', other.view);

  webViews.replayPluginState('com.test');

  assert.deepEqual(
    sent.map((m) => m.channel),
    ['pi:plugin:panel-mounted', 'pi:plugin:panel-activated'],
  );
  assert.deepEqual(sent[0].payload.params, params);
  assert.equal(sent[0].payload.tabId, 'tab-1');
  assert.equal(sent[1].payload.tabId, 'tab-1');
  assert.equal(other.sent.length, 0);
});
