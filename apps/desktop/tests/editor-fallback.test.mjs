/**
 * Phase 6: the host has no editor of its own any more.
 *
 * `openFileInEditor` asks the plugin registry which panel edits the file. With
 * a claiming plugin it opens (or focuses) that panel; with none it must hand
 * the file to the system app and say so once — not silently do nothing, and
 * not stack one toast per file when several are dropped at once.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

const opened = [];
let editorPanel = null;

// The bridge the UI reads. Installed before the stores import, because the
// persisted stores decide their storage key at module init.
globalThis.window = {
  // panel-store subscribes to cross-window 'storage' events at module init.
  addEventListener: () => {},
  removeEventListener: () => {},
  electronAPI: {
    windowId: 1,
    invoke: async (channel) => {
      if (channel === 'pi:plugin:find-editor') {
        return { panelId: editorPanel, pluginId: 'com.pi.editor', editorId: 'text' };
      }
      return undefined;
    },
    shell: {
      openPath: async (path) => {
        opened.push(path);
      },
    },
  },
};

const { openFileInEditor } = await import('../../../packages/ui/src/stores/ui-store.ts');
const { usePanelStore } = await import('../../../packages/ui/src/stores/panel-store.ts');
const { useToastStore } = await import('../../../packages/ui/src/stores/toast-store.ts');

const FILE = '/tmp/pi-editor-fallback-test/notes.md';

function reset() {
  opened.length = 0;
  editorPanel = null;
  useToastStore.setState({ toasts: [] });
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
    pluginPanelsSynced: true,
  });
}

test('no editor plugin: the file goes to the system app, with one notice', async () => {
  reset();
  await openFileInEditor(FILE);
  assert.deepEqual(opened, [FILE]);
  assert.deepEqual(usePanelStore.getState().openPanelIds.right, []);

  const toasts = useToastStore.getState().toasts;
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].message, /没有可用的编辑器插件/);

  // A batch of files must not paint one toast per file.
  await openFileInEditor('/tmp/pi-editor-fallback-test/second.md');
  assert.equal(useToastStore.getState().toasts.length, 1);
});

test('a claiming plugin takes the file; losing it again notifies again', async () => {
  reset();
  editorPanel = 'plugin:com.pi.editor:editor';
  usePanelStore.getState().setPluginPanels([
    {
      id: 'com.pi.editor',
      name: '代码编辑器',
      version: '0.1.0',
      state: 'active',
      panels: [{ id: 'editor', title: '编辑器', entry: './ui/index.html', multiInstance: true }],
      editors: [{ id: 'text', panel: 'editor', match: ['*'] }],
    },
  ]);

  await openFileInEditor(FILE, 12);
  assert.deepEqual(opened, [], 'the system app must not be asked');
  const tabs = usePanelStore.getState().openPanelIds.right;
  assert.equal(tabs.length, 1);
  assert.match(tabs[0], /^plugin:com\.pi\.editor:editor##/);
  assert.equal(useToastStore.getState().toasts.length, 0);

  // The plugin went away (disabled / crashed): the next open falls back and
  // must say so again — the earlier success reset the once-per-session notice.
  editorPanel = null;
  usePanelStore.setState({ openPanelIds: { left: [], right: [] } });
  await openFileInEditor(FILE);
  assert.deepEqual(opened, [FILE]);
  assert.equal(useToastStore.getState().toasts.length, 1);
});
