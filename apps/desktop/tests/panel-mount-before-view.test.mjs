/**
 * `panel.mounted` arrives BEFORE the native view it belongs to.
 *
 * The shell's LiveSlot raises the mount report and attaches the slot in two
 * effects, in that order, so on a brand-new tab main is asked to route the
 * report while `ensureView` has not run yet. Dropping it there left a freshly
 * opened panel blank — a packaged build runs effects once, so nothing
 * re-reported; dev's StrictMode masked it by mounting every effect twice.
 * The report must be kept so `did-finish-load` can replay it to the page that
 * is created a moment later.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PluginWebViews } from '../src/main/plugins/plugin-webview.ts';

function makeWebViews() {
  return new PluginWebViews({
    registry: { get: () => undefined },
    liveSlots: { setFactory() {}, unregister() {}, detach() {} },
    getWindow: () => null,
  });
}

function fakeView(opts = {}) {
  const sent = [];
  const state = { reloads: 0 };
  return {
    sent,
    state,
    view: {
      webContents: {
        isDestroyed: () => false,
        isLoading: () => opts.loading === true,
        reload: () => {
          state.reloads += 1;
        },
        send: (channel, payload) => sent.push({ channel, payload }),
      },
    },
  };
}

test('keeps the report when the view has not been created yet', () => {
  const webViews = makeWebViews();
  const slotId = 'com.pi.files:viewer:tab-1';
  const params = { file: '/work/a.xlsx' };

  const res = webViews.handlePanelMounted({
    slotId,
    panelId: 'viewer',
    tabId: 'tab-1',
    params,
    workspaceId: '/work',
  });

  assert.equal(res.ok, true);
  // The stored report is exactly what did-finish-load replays; losing it here
  // is the bug this test exists for.
  const kept = webViews.mounted.get(slotId);
  assert.ok(kept, 'mount report was dropped because the view did not exist');
  assert.deepEqual(kept.params, params);
  assert.equal(kept.workspaceId, '/work');
});

test('delivers immediately once the view exists', () => {
  const webViews = makeWebViews();
  const slotId = 'com.pi.files:viewer:tab-2';
  const { sent, view } = fakeView();
  webViews.views.set(slotId, view);

  webViews.handlePanelMounted({ slotId, panelId: 'viewer', tabId: 'tab-2', params: { file: '/work/b.pdf' } });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'pi:plugin:panel-mounted');
  assert.deepEqual(sent[0].payload.params, { file: '/work/b.pdf' });
});

test('reloads a live tab that was mounted empty when open params arrive', () => {
  const webViews = makeWebViews();
  const slotId = 'com.pi.editor:editor:tab-1';
  const { sent, state, view } = fakeView();
  webViews.views.set(slotId, view);

  // An editor opened from the panel picker: mounted with no file.
  webViews.handlePanelMounted({ slotId, panelId: 'editor', tabId: 'tab-1', params: undefined });
  assert.equal(state.reloads, 0);

  // Opening a file reuses that tab with { file }. Its page booted against
  // "no file" and never re-reads editor.state, so the view must reload and
  // replay the new report.
  webViews.handlePanelMounted({
    slotId,
    panelId: 'editor',
    tabId: 'tab-1',
    params: { file: '/work/README.md' },
  });
  assert.equal(state.reloads, 1);
  assert.deepEqual(sent.at(-1).payload.params, { file: '/work/README.md' });
});

test('later param changes stay incremental (no reload)', () => {
  const webViews = makeWebViews();
  const slotId = 'com.pi.browser:browser:tab-2';
  const { state, view } = fakeView();
  webViews.views.set(slotId, view);

  webViews.handlePanelMounted({ slotId, panelId: 'browser', tabId: 'tab-2', params: { url: 'https://a.test' } });
  webViews.handlePanelMounted({ slotId, panelId: 'browser', tabId: 'tab-2', params: { url: 'https://b.test' } });
  assert.equal(state.reloads, 0);
});

test('does not reload while the page is still loading (did-finish-load replays)', () => {
  const webViews = makeWebViews();
  const slotId = 'com.pi.editor:editor:tab-3';
  const { state, view } = fakeView({ loading: true });
  webViews.views.set(slotId, view);

  webViews.handlePanelMounted({ slotId, panelId: 'editor', tabId: 'tab-3', params: undefined });
  webViews.handlePanelMounted({ slotId, panelId: 'editor', tabId: 'tab-3', params: { file: '/work/a.ts' } });
  assert.equal(state.reloads, 0);
  assert.deepEqual(webViews.mounted.get(slotId).params, { file: '/work/a.ts' });
});
