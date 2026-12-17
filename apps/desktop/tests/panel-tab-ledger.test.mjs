/**
 * The host's logical panel-tab ledger (protocol 14).
 *
 * Covers the things the old view-coupled lifecycle got wrong: tabs exist and
 * close even without a mounted view, a session switch is not a close, close
 * reasons reach plugins, plugin state is last-write-wins and capped, and the
 * per-turn ambient context reports only changes.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PanelTabLedger } from '../src/main/panels/tab-ledger.ts';

const VIEWER_KEY = 'plugin:com.pi.files:viewer##a';
const BROWSER_KEY = 'plugin:com.pi.browser:browser';

function viewer(overrides = {}) {
  return {
    tabKey: VIEWER_KEY,
    panelId: 'plugin:com.pi.files:viewer',
    pluginId: 'com.pi.files',
    panelTitle: '文件查看器',
    tabTitle: '合同.docx',
    params: { file: '/w/合同.docx' },
    region: 'right',
    sessionId: 's1',
    global: false,
    focused: true,
    mounted: false,
    ...overrides,
  };
}

function browser(overrides = {}) {
  return {
    tabKey: BROWSER_KEY,
    panelId: 'plugin:com.pi.browser:browser',
    pluginId: 'com.pi.browser',
    panelTitle: '浏览器',
    params: { url: 'https://example.com/' },
    region: 'right',
    sessionId: null,
    global: true,
    focused: false,
    mounted: false,
    ...overrides,
  };
}

function sync(tabs, overrides = {}) {
  return { currentSessionId: 's1', columnOpen: true, workspaceId: '/w', tabs, ...overrides };
}

test('opening, focusing and updating a tab emit reliable logical transitions', () => {
  const ledger = new PanelTabLedger();
  const first = ledger.replaceWindow(1, sync([viewer(), browser()]));
  assert.deepEqual(first.map((t) => t.type), ['opened', 'opened']);

  const snap = ledger.snapshotForSession('s1');
  assert.equal(snap.onScreen, true);
  assert.equal(snap.tabs.length, 2);
  assert.equal(snap.tabs.find((t) => t.key === VIEWER_KEY).focused, true);
  assert.equal(snap.tabs.find((t) => t.key === BROWSER_KEY).focused, false);

  // Focus moves to the global browser tab.
  const focused = ledger.replaceWindow(
    1,
    sync([viewer({ focused: false }), browser({ focused: true })]),
  );
  assert.deepEqual(
    focused.map((t) => `${t.type}:${t.tab.tabKey}`).sort(),
    [`activated:${BROWSER_KEY}`, `deactivated:${VIEWER_KEY}`].sort(),
  );

  // Params/title update reaches the plugin as tab-updated.
  const updated = ledger.replaceWindow(
    1,
    sync([viewer({ focused: false, tabTitle: '合同-终稿.docx' }), browser({ focused: true })]),
  );
  assert.equal(updated.length, 1);
  assert.equal(updated[0].type, 'updated');
  assert.equal(updated[0].tab.tabTitle, '合同-终稿.docx');
});

test('switching conversations stashes tabs instead of closing them', () => {
  const ledger = new PanelTabLedger();
  ledger.replaceWindow(1, sync([viewer(), browser()]));

  // Renderer now shows s2; s1's viewer is still in its stash and the global
  // browser tab stays open.
  const transitions = ledger.replaceWindow(
    1,
    sync([viewer({ sessionId: 's1', focused: true }), browser({ focused: true })], {
      currentSessionId: 's2',
    }),
  );
  assert.equal(
    transitions.filter((t) => t.type === 'closed').length,
    0,
    'a session switch must not close tabs',
  );
  const s2 = ledger.snapshotForSession('s2');
  assert.deepEqual(s2.tabs.map((t) => t.key), [BROWSER_KEY]);
  const s1 = ledger.snapshotForSession('s1');
  assert.equal(s1.onScreen, false);
  assert.deepEqual(s1.tabs.map((t) => t.key).sort(), [VIEWER_KEY, BROWSER_KEY].sort());
  assert.equal(s1.tabs.find((t) => t.key === VIEWER_KEY).focused, true);
});

test('closing a hibernated tab emits tab-closed with reason, last state and a tombstone', () => {
  const ledger = new PanelTabLedger();
  ledger.replaceWindow(1, sync([viewer({ mounted: false })]));
  ledger.setTabState('com.pi.files', {
    panelId: 'viewer',
    tabId: VIEWER_KEY,
    revision: 1,
    summary: '合同.docx · 第 3/12 页',
    fields: { page: 3, pages: 12 },
    dirty: true,
  });

  const transitions = ledger.replaceWindow(1, {
    ...sync([]),
    reasons: { [VIEWER_KEY]: 'agent' },
  });
  assert.equal(transitions.length, 1);
  const closed = transitions[0];
  assert.equal(closed.type, 'closed');
  assert.equal(closed.info.tabId, VIEWER_KEY);
  assert.equal(closed.info.panelId, 'viewer', 'plugin sees the manifest panel id');
  assert.equal(closed.info.reason, 'agent');
  assert.equal(closed.info.last.state.summary, '合同.docx · 第 3/12 页');
  assert.equal(closed.info.last.title, '合同.docx');

  const snap = ledger.snapshotForSession('s1', { includeClosed: true });
  assert.equal(snap.tabs.length, 0);
  assert.equal(snap.recentlyClosed.length, 1);
  assert.equal(snap.recentlyClosed[0].reason, 'agent');
  assert.equal(snap.recentlyClosed[0].key, VIEWER_KEY);
});

test('plugin state is capped, revision-guarded and cleared when the tab closes', () => {
  const ledger = new PanelTabLedger();
  ledger.replaceWindow(1, sync([viewer()]));

  const first = ledger.setTabState('com.pi.files', {
    panelId: 'viewer',
    tabId: VIEWER_KEY,
    revision: 1,
    summary: '第 3 页',
    fields: { page: 3, hidden: { nested: true }, long: 'x'.repeat(500) },
    dirty: true,
  });
  assert.equal(first.ok, true);
  assert.equal(first.revision, 1);
  const snap = ledger.snapshotForSession('s1');
  assert.equal(snap.tabs[0].stateSummary, '第 3 页');
  assert.equal(snap.tabs[0].dirty, true);
  assert.equal(snap.tabs[0].stateFields.page, 3);
  assert.equal(snap.tabs[0].stateFields.hidden, undefined, 'non-primitive fields are dropped');
  assert.ok(snap.tabs[0].stateFields.long.length <= 200, 'field strings are bounded');

  // A stale revision cannot overwrite newer state.
  const stale = ledger.setTabState('com.pi.files', {
    panelId: 'viewer',
    tabId: VIEWER_KEY,
    revision: 1,
    summary: '旧状态',
  });
  assert.equal(stale.stale, true);
  assert.equal(ledger.snapshotForSession('s1').tabs[0].stateSummary, '第 3 页');

  // Another plugin cannot write this tab.
  assert.throws(() =>
    ledger.setTabState('com.evil', {
      tabId: VIEWER_KEY,
      summary: 'hijacked',
    }),
  );

  ledger.replaceWindow(1, sync([]));
  const after = ledger.snapshotForSession('s1');
  assert.equal(after.tabs.length, 0, 'state disappears with the tab');
});

test('ambient context is compact, silent when unchanged and reports deltas', () => {
  const ledger = new PanelTabLedger();
  ledger.replaceWindow(1, sync([viewer()]));
  ledger.setTabState('com.pi.files', {
    panelId: 'viewer',
    tabId: VIEWER_KEY,
    summary: '第 3/12 页',
    dirty: false,
  });

  const first = ledger.ambientContextFor('s1');
  assert.match(first, /\[当前右栏\]/);
  assert.match(first, /\[聚焦\] 合同\.docx/);
  assert.match(first, /第 3\/12 页/);
  assert.match(first, /panels_list/);
  const unchanged = ledger.ambientContextFor('s1');
  assert.match(unchanged, /合同\.docx/, 'unchanged state still supplies the snapshot');
  assert.doesNotMatch(unchanged, /自上一轮以来/, 'but carries no delta line');

  ledger.setTabState('com.pi.files', {
    panelId: 'viewer',
    tabId: VIEWER_KEY,
    summary: '第 4/12 页',
    dirty: true,
  });
  const changed = ledger.ambientContextFor('s1');
  assert.match(changed, /自上一轮以来：~ 状态变化 合同\.docx/);

  // Opening a second tab shows a + delta.
  ledger.replaceWindow(1, sync([viewer(), browser()]));
  ledger.setTabState('com.pi.files', {
    panelId: 'viewer',
    tabId: VIEWER_KEY,
    summary: '第 4/12 页',
    dirty: true,
  });
  const opened = ledger.ambientContextFor('s1');
  assert.match(opened, /\+ 打开 https:\/\/example\.com\//);

  // Closing everything reports it once, then stays silent.
  ledger.replaceWindow(1, sync([]));
  const closed = ledger.ambientContextFor('s1');
  assert.match(closed, /没有打开的标签/);
  assert.equal(ledger.ambientContextFor('s1'), null);
});

test('a closed window closes its tabs with reason window-close', () => {
  const ledger = new PanelTabLedger();
  ledger.replaceWindow(1, sync([viewer()]));
  const transitions = ledger.closeWindow(1);
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].type, 'closed');
  assert.equal(transitions[0].info.reason, 'window-close');
  assert.equal(ledger.snapshotForSession('s1'), null);
});

test('plugin-facing tab info uses the manifest panel id and carries state', () => {
  const ledger = new PanelTabLedger();
  ledger.replaceWindow(1, sync([viewer()]));
  ledger.setTabState('com.pi.files', {
    panelId: 'viewer',
    tabId: VIEWER_KEY,
    summary: '第 1 页',
  });
  const tabs = ledger.listTabsForPlugin('com.pi.files');
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].tabId, VIEWER_KEY);
  assert.equal(tabs[0].panelId, 'viewer');
  assert.equal(tabs[0].focused, true);
  assert.equal(tabs[0].state.summary, '第 1 页');
});
