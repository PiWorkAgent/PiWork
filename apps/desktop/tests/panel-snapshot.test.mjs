/**
 * What the agent sees when it asks what is open in the right column.
 *
 * The panel store is the only complete source (plugin backends never learn
 * about hibernated tabs), and a tool call belongs to a conversation that may
 * not be the one on screen. These tests pin both: the on-screen list and the
 * stash a background conversation kept when the user switched away.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usePanelStore } from '../../../packages/ui/src/stores/panel-store.ts';
import { panelSnapshotFor } from '../../../packages/ui/src/lib/panel-snapshot.ts';

const VIEWER = 'plugin:com.test:viewer';
const MEMORY = 'plugin:com.test:memory';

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

test('the on-screen conversation reports both scopes and the focused tab', () => {
  seed();
  state().enterSession('s1');
  state().openPanel(MEMORY, { focus: true });
  state().openPanel(VIEWER, { focus: true, params: { file: '/w/report.docx' } });
  state().updateTab(state().focusedId.right, { title: '季度汇报.docx' });

  const snapshot = panelSnapshotFor('s1', { columnOpen: true });
  assert.equal(snapshot.onScreen, true);
  assert.equal(snapshot.tabs.length, 2);

  const viewer = snapshot.tabs.find((tab) => tab.panelId === VIEWER);
  assert.equal(viewer.pluginId, 'com.test');
  assert.equal(viewer.panelTitle, '文件查看器');
  assert.equal(viewer.tabTitle, '季度汇报.docx');
  assert.deepEqual(viewer.params, { file: '/w/report.docx' });
  assert.equal(viewer.focused, true, 'the most recently opened tab is focused');
  assert.equal(snapshot.tabs.find((tab) => tab.panelId === MEMORY).focused, false);
});

test('a background conversation gets its stash plus the global tabs', () => {
  seed();
  state().enterSession('s1');
  state().openPanel(MEMORY, { focus: true });
  state().openPanel(VIEWER, { focus: true, params: { file: '/w/a.docx' } });
  const viewerKey = state().focusedId.right;

  // Switch to another conversation: the viewer tab is stashed, the global
  // memory panel stays in the strip.
  state().enterSession('s2');
  assert.deepEqual(state().openPanelIds.right, [MEMORY], 'only the global tab remains');

  const snapshot = panelSnapshotFor('s1', { columnOpen: false });
  assert.equal(snapshot.onScreen, false);
  assert.deepEqual(snapshot.tabs.map((tab) => tab.key).sort(), [MEMORY, viewerKey].sort());
  const viewer = snapshot.tabs.find((tab) => tab.panelId === VIEWER);
  assert.equal(viewer.focused, true, 'the stash keeps the conversation focus');
  assert.equal(snapshot.tabs.find((tab) => tab.panelId === MEMORY).focused, false);

  // The conversation that is on screen sees only its own tabs.
  const current = panelSnapshotFor('s2', { columnOpen: true });
  assert.equal(current.onScreen, true);
  assert.deepEqual(
    current.tabs.map((tab) => tab.panelId),
    [MEMORY],
  );
});

test('the panels_list tool renders panels, tabs and the focused marker', async () => {
  const { createHostAgentTools } = await import('../src/main/agent-tools.ts');
  const snapshot = {
    sessionId: 's1',
    onScreen: true,
    columnOpen: true,
    tabs: [
      {
        key: VIEWER,
        panelId: VIEWER,
        pluginId: 'com.pi.files',
        panelTitle: '文件查看器',
        tabTitle: '季度汇报.docx',
        params: { file: '/w/季度汇报.docx' },
        focused: true,
      },
      {
        key: `${VIEWER}##2`,
        panelId: VIEWER,
        pluginId: 'com.pi.files',
        panelTitle: '文件查看器',
        tabTitle: '预算.xlsx',
        params: { file: '/w/预算.xlsx' },
        focused: false,
      },
      {
        key: 'plugin:com.pi.browser:browser',
        panelId: 'plugin:com.pi.browser:browser',
        pluginId: 'com.pi.browser',
        panelTitle: '浏览器',
        tabTitle: 'GitHub',
        params: { url: 'https://github.com/' },
        focused: false,
      },
    ],
  };
  const tool = createHostAgentTools({
    readContextConfig: async () => {
      throw new Error('unused');
    },
    todoService: {},
    askService: {},
    readPanelSnapshot: async () => snapshot,
  }).find((candidate) => candidate.name === 'panels_list');
  assert.ok(tool, 'panels_list is contributed by the host');
  assert.equal(tool.readOnly, true);
  assert.ok(
    tool.promptGuidelines?.some((line) => /files_search/.test(line)),
    'the guideline tells the model to check open tabs before searching the filesystem',
  );

  const result = await tool.execute('call-panels', {});
  const text = result.content[0].text;
  assert.match(text, /右栏打开了 2 个面板 \/ 3 个标签/);
  assert.match(text, /- 文件查看器（com\.pi\.files）/);
  assert.match(text, /\[当前\] 季度汇报\.docx — \/w\/季度汇报\.docx/);
  assert.match(text, /预算\.xlsx — \/w\/预算\.xlsx/);
  assert.match(text, /- 浏览器（com\.pi\.browser）/);
  assert.match(text, /GitHub — https:\/\/github\.com\//);
  assert.equal(result.details.available, true);
});

test('panels_list says the state is unavailable instead of failing a turn', async () => {
  const { createHostAgentTools } = await import('../src/main/agent-tools.ts');
  const tool = createHostAgentTools({
    readContextConfig: async () => {
      throw new Error('unused');
    },
    todoService: {},
    askService: {},
  }).find((candidate) => candidate.name === 'panels_list');
  assert.ok(tool);
  const result = await tool.execute('call-panels-missing', {});
  assert.match(result.content[0].text, /右栏状态不可用/);
  assert.equal(result.details.available, false);
});
