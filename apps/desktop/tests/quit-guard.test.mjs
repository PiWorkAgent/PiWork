/**
 * Quitting or closing a window destroys every plugin page, so the renderer
 * asks each open plugin tab whether it may close (protocol 11 `beforeClose`).
 * A single veto cancels the close; host panels are not asked; a backend that
 * errors must not trap the user in an unclosable app.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

// The stores read `window` at module init (cross-window storage listener).
globalThis.window = {
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { allowWindowClose, installQuitGuard } = await import(
  '../../../packages/ui/src/lib/quit-guard.ts'
);
const { usePanelStore } = await import('../../../packages/ui/src/stores/panel-store.ts');

const EDITOR_PANEL = {
  id: 'plugin:com.pi.editor:editor',
  title: '编辑器',
  icon: 'code',
  source: 'com.pi.editor',
  pluginId: 'com.pi.editor',
  panelId: 'editor',
  keepAlive: 'lru',
  region: 'right',
};

const PLUGINS_PANEL = {
  id: 'host:plugins',
  title: '插件中心',
  icon: 'puzzle',
  source: 'host',
  keepAlive: 'lru',
  region: 'right',
};

const TAB_1 = 'plugin:com.pi.editor:editor##1';
const TAB_2 = 'plugin:com.pi.editor:editor##2';
const TAB_3 = 'plugin:com.pi.editor:editor##3';

function seed(rightTabs) {
  usePanelStore.setState({
    panels: [EDITOR_PANEL, PLUGINS_PANEL],
    openPanelIds: { left: [], right: rightTabs },
  });
}

/** Records which tabs were asked; `decisions[tabId]` is false/`'error'` to veto. */
function recorder(decisions = {}) {
  const asked = [];
  const invoke = async (channel, payload) => {
    assert.equal(channel, 'pi:plugin:request-close');
    asked.push(payload.tabId);
    const decision = decisions[payload.tabId];
    if (decision === 'error') throw new Error('backend down');
    return { allow: decision !== false };
  };
  return { asked, invoke };
}

test('asks every open plugin tab in order and skips host panels', async () => {
  seed([TAB_1, 'host:plugins', TAB_2]);
  const { asked, invoke } = recorder();
  assert.equal(await allowWindowClose(invoke), true);
  assert.deepEqual(asked, [TAB_1, TAB_2]);
});

test('a veto cancels the close and stops asking', async () => {
  seed([TAB_1, TAB_2, TAB_3]);
  const { asked, invoke } = recorder({ [TAB_2]: false });
  assert.equal(await allowWindowClose(invoke), false);
  assert.deepEqual(asked, [TAB_1, TAB_2], 'tabs after the veto stay unasked');
});

test('a backend that throws does not trap the close', async () => {
  seed([TAB_1, TAB_2]);
  const { asked, invoke } = recorder({ [TAB_1]: 'error' });
  assert.equal(await allowWindowClose(invoke), true);
  assert.deepEqual(asked, [TAB_1, TAB_2]);
});

test('no plugin tabs: closes without asking anything', async () => {
  seed(['host:plugins']);
  const { asked, invoke } = recorder();
  assert.equal(await allowWindowClose(invoke), true);
  assert.deepEqual(asked, []);
});

// Last: the installed flag is module-global by design. StrictMode mounts the
// boot effect twice in dev; a second listener would ask every tab twice.
test('the bridge installs exactly one close listener', () => {
  const listeners = [];
  const api = {
    on: (channel, callback) => {
      if (channel === 'pi:app:confirm-close') listeners.push(callback);
    },
    invoke: async () => ({ allow: true }),
  };
  installQuitGuard(api);
  installQuitGuard(api);
  assert.equal(listeners.length, 1);
});
