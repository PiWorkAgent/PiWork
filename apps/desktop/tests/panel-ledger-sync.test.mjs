/**
 * Renderer → main ledger snapshot: covers current + stashed session tabs,
 * global panels, and carries the close reason captured by the store.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usePanelStore } from '../../../packages/ui/src/stores/panel-store.ts';
import { buildPanelLedgerSync } from '../../../packages/ui/src/lib/panel-ledger.ts';
import {
  clearPendingPanelCloseReasons,
  drainPanelCloseReasons,
} from '../../../packages/ui/src/lib/panel-close-reasons.ts';

const VIEWER = 'plugin:com.test:viewer';
const MEMORY = 'plugin:com.test:memory';

function reset() {
  clearPendingPanelCloseReasons();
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

function seed() {
  reset();
  state().setPluginPanels([
    {
      id: 'com.test',
      name: 'Test',
      version: '1.0.0',
      enabled: true,
      state: 'active',
      panels: [
        {
          id: 'viewer',
          title: '文件查看器',
          entry: './viewer.html',
          multiInstance: true,
          keepAlive: 'lru',
          scope: 'session',
        },
        {
          id: 'memory',
          title: '记忆中心',
          entry: './memory.html',
          multiInstance: false,
          keepAlive: 'lru',
          scope: 'global',
        },
      ],
    },
  ]);
}

test('ledger sync covers current, stashed and global tabs and keeps close reasons', () => {
  seed();
  state().enterSession('s1');
  state().openPanel(MEMORY, { focus: true });
  state().openPanel(VIEWER, { focus: true, params: { file: '/w/a.docx' } });
  const viewerKey = state().focusedId.right;
  state().updateTab(viewerKey, { title: '方案.docx' });

  let sync = buildPanelLedgerSync({ columnOpen: true, workspaceId: '/w' });
  assert.equal(sync.currentSessionId, 's1');
  assert.equal(sync.tabs.length, 2);
  const viewer = sync.tabs.find((t) => t.tabKey === viewerKey);
  assert.equal(viewer.sessionId, 's1');
  assert.equal(viewer.global, false);
  assert.equal(viewer.pluginId, 'com.test');
  assert.equal(viewer.tabTitle, '方案.docx');
  assert.equal(viewer.resource, '/w/a.docx');
  assert.equal(viewer.focused, true);
  const memory = sync.tabs.find((t) => t.panelId === MEMORY);
  assert.equal(memory.global, true);
  assert.equal(memory.sessionId, null);

  // Switch conversations: the viewer is still in the sync (stashed), the
  // global memory tab stays open.
  state().enterSession('s2');
  sync = buildPanelLedgerSync({ columnOpen: true, workspaceId: '/w' });
  assert.equal(sync.currentSessionId, 's2');
  const stashedViewer = sync.tabs.find((t) => t.tabKey === viewerKey);
  assert.equal(stashedViewer.sessionId, 's1');
  assert.equal(stashedViewer.global, false);
  assert.ok(sync.tabs.some((t) => t.panelId === MEMORY && t.global));

  // Back to s1 and close the viewer as an agent action: the close reason rides
  // the next sync.
  state().enterSession('s1');
  state().closeTab('right', viewerKey, { skipGuard: true, reason: 'agent' });
  const reasons = drainPanelCloseReasons();
  assert.equal(reasons?.[viewerKey], 'agent');
  sync = buildPanelLedgerSync({ columnOpen: true, workspaceId: '/w' });
  assert.equal(sync.tabs.some((t) => t.tabKey === viewerKey), false);
  assert.equal(drainPanelCloseReasons(), undefined, 'reasons are drained once');
});
