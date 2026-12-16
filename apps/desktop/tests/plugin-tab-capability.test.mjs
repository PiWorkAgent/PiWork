/**
 * Protocol 14 capabilities: panel.setState and panel.listTabs go through the
 * ledger, which enforces ownership and exposes manifest panel ids to plugins.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapabilityHub } from '../src/main/plugins/capability-hub.ts';
import { PanelTabLedger } from '../src/main/panels/tab-ledger.ts';

const PLUGIN = 'com.pi.files';
const TAB_KEY = 'plugin:com.pi.files:viewer##a';

function make() {
  const ledger = new PanelTabLedger();
  ledger.replaceWindow(1, {
    currentSessionId: 's1',
    columnOpen: true,
    tabs: [
      {
        tabKey: TAB_KEY,
        panelId: 'plugin:com.pi.files:viewer',
        pluginId: PLUGIN,
        panelTitle: '文件查看器',
        tabTitle: '合同.docx',
        params: { file: '/w/合同.docx' },
        region: 'right',
        sessionId: 's1',
        global: false,
        focused: true,
      },
    ],
  });
  const registry = {
    get: (id) =>
      id === PLUGIN
        ? {
            manifest: {
              id,
              name: 'Files',
              version: '1.0.0',
              apiVersion: 14,
              permissions: [],
              contributes: { panels: [{ id: 'viewer', entry: './viewer.html' }] },
            },
          }
        : {
            manifest: { id, name: 'Other', version: '1.0.0', apiVersion: 14, permissions: [], contributes: {} },
          },
    getDataDir: () => '/tmp/pi-tab-test',
  };
  const hub = new CapabilityHub({
    registry,
    emitEvent: () => undefined,
    panelTabs: {
      setTabState: (pluginId, params) => ledger.setTabState(pluginId, params),
      listTabs: (pluginId) => ledger.listTabsForPlugin(pluginId),
    },
  });
  return { ledger, hub };
}

test('panel.setState publishes summary state visible to the agent snapshot', async () => {
  const { ledger, hub } = make();
  const res = await hub.dispatch(PLUGIN, 'panel.setState', {
    panelId: 'viewer',
    tabId: TAB_KEY,
    summary: '第 3/12 页',
    fields: { page: 3 },
    dirty: true,
  });
  assert.equal(res.ok, true);
  const snapshot = ledger.snapshotForSession('s1');
  assert.equal(snapshot.tabs[0].stateSummary, '第 3/12 页');
  assert.equal(snapshot.tabs[0].dirty, true);

  await assert.rejects(
    hub.dispatch(PLUGIN, 'panel.setState', { tabId: TAB_KEY, summary: 'x', panelId: 'nope' }),
    /does not contribute panel/,
  );
  await assert.rejects(
    hub.dispatch('com.other', 'panel.setState', { tabId: TAB_KEY, summary: 'x' }),
    /not an open tab/,
  );
});

test('panel.listTabs returns open tabs with manifest panel id and state', async () => {
  const { hub } = make();
  await hub.dispatch(PLUGIN, 'panel.setState', { tabId: TAB_KEY, summary: '第 1 页' });
  const tabs = await hub.dispatch(PLUGIN, 'panel.listTabs', {});
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].tabId, TAB_KEY);
  assert.equal(tabs[0].panelId, 'viewer');
  assert.equal(tabs[0].state.summary, '第 1 页');
  const filtered = await hub.dispatch(PLUGIN, 'panel.listTabs', { panelId: 'viewer' });
  assert.equal(filtered.length, 1);
  const other = await hub.dispatch(PLUGIN, 'panel.listTabs', { panelId: 'other' });
  assert.equal(other.length, 0);
});
