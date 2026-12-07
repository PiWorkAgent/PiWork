/**
 * The general UI automation runtime: AX-tree pruning, target guards, and the
 * CDP input sequence. The debugger is faked; the real session is exercised in
 * the app.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAxSnapshot, diffAxTrees } from '../src/main/ui-automation/ax.ts';
import { resolveUiTarget } from '../src/main/ui-automation/targets.ts';
import { uiAutomation } from '../src/main/ui-automation/index.ts';
import {
  clickAt,
  insertText,
  pressKey,
  viewportSize,
} from '../src/main/ui-automation/input.ts';
import { windows } from '../src/main/windows.ts';

let wcSeq = 0;

function axNodes(version = 0) {
  const nodes = [
    {
      nodeId: '1',
      role: { value: 'RootWebArea' },
      name: { value: 'PiWork' },
      childIds: ['2', '3', '4'],
    },
    {
      nodeId: '2',
      role: { value: 'button' },
      name: { value: '设置' },
      backendDOMNodeId: 101,
    },
    {
      nodeId: '3',
      role: { value: 'textbox' },
      name: { value: '搜索' },
      value: { value: 'abc' },
      properties: [{ name: 'focused', value: { value: true } }],
      backendDOMNodeId: 102,
    },
    {
      nodeId: '4',
      role: { value: 'textbox' },
      name: { value: '密码' },
      value: { value: 'secret' },
      properties: [{ name: 'protected', value: { value: true } }],
      backendDOMNodeId: 103,
    },
  ];
  if (version > 0) {
    nodes[0].childIds.push('5');
    nodes.push({
      nodeId: '5',
      role: { value: 'dialog' },
      name: { value: '设置' },
      childIds: [],
    });
  }
  return nodes;
}

function makeWc({ url = 'pi-plugin://com.test/panel.html', axVersion = 0 } = {}) {
  let attached = false;
  let version = axVersion;
  const calls = [];
  const wc = {
    id: ++wcSeq,
    isDestroyed: () => false,
    isDevToolsOpened: () => false,
    getURL: () => url,
    getTitle: () => '测试页',
    once: () => wc,
    executeJavaScript: async (script) =>
      String(script).includes('data-pi-ai-target')
        ? { x: 150, y: 110, left: 100, top: 100, width: 100, height: 20 }
        : undefined,
    capturePage: async () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) }),
    debugger: {
      isAttached: () => attached,
      attach: () => {
        attached = true;
      },
      detach: () => {
        attached = false;
      },
      on: () => undefined,
      removeListener: () => undefined,
      sendCommand: async (method, params) => {
        calls.push({ method, params });
        if (method === 'Accessibility.getFullAXTree') return { nodes: axNodes(version) };
        if (method === 'DOM.getBoxModel') {
          return { model: { content: [100, 100, 200, 100, 200, 120, 100, 120], width: 100, height: 20 } };
        }
        if (method === 'Page.getLayoutMetrics') {
          return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
        }
        if (method === 'DOM.getNodeForLocation') return { nodeId: 501, backendNodeId: 101 };
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: [601] };
        if (method === 'DOM.describeNode') {
          return { node: { attributes: ['type', 'text'], backendNodeId: 101, nodeId: 601 } };
        }
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          version = Math.max(1, version);
        }
        return {};
      },
    },
  };
  return { wc, calls };
}

function withWindows(ctx, fn) {
  const originals = {
    forSession: windows.forSession,
    focused: windows.focused,
    all: windows.all,
  };
  windows.forSession = () => ctx;
  windows.focused = () => ctx;
  windows.all = () => [ctx];
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      windows.forSession = originals.forSession;
      windows.focused = originals.focused;
      windows.all = originals.all;
    });
}

test('AX snapshot prunes, assigns stable refs, and redacts password values', () => {
  const refs = new Map();
  const refFor = (id) => {
    if (!refs.has(id)) refs.set(id, `e${refs.size + 1}`);
    return refs.get(id);
  };
  const snap = buildAxSnapshot(axNodes(0), { interactiveOnly: true, maxNodes: 50, refFor });
  assert.match(snap.tree, /\[e1\] button "设置"/);
  assert.match(snap.tree, /textbox "搜索" value="abc"/);
  assert.match(snap.tree, /textbox "密码" value="•••"/);
  assert.equal(snap.refs.get('e1').backendNodeId, 101);
  assert.equal(snap.refs.get('e2').value, 'abc');
});

test('AX snapshot truncates at maxNodes', () => {
  const snap = buildAxSnapshot(axNodes(0), {
    interactiveOnly: true,
    maxNodes: 1,
    refFor: () => 'e1',
  });
  assert.equal(snap.truncated, true);
});

test('AX diff says a value was cleared', () => {
  const changes = diffAxTrees(
    ['  [e1] searchbox "搜索" value="测试"'],
    ['  [e1] searchbox "搜索"'],
  );
  assert.ok(
    changes.some((line) => line.includes('值已清空') && line.includes('测试')),
    changes.join('; '),
  );
});

test('AX diff names a newly opened dialog', () => {
  const before = buildAxSnapshot(axNodes(0), {
    interactiveOnly: true,
    maxNodes: 50,
    refFor: (id) => `e${id}`,
  });
  const after = buildAxSnapshot(axNodes(1), {
    interactiveOnly: true,
    maxNodes: 50,
    refFor: (id) => `e${id}`,
  });
  const changes = diffAxTrees(before.lines, after.lines);
  assert.ok(changes.some((line) => line.includes('出现对话框')));
});

test('input helpers use real CDP events', async () => {
  const sent = [];
  const send = async (method, params) => {
    sent.push({ method, params });
    if (method === 'DOM.getBoxModel') {
      return { model: { content: [10, 20, 30, 20, 30, 40, 10, 40], width: 20, height: 20 } };
    }
    if (method === 'Page.getLayoutMetrics') {
      return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
    }
    return {};
  };

  assert.equal((await viewportSize(send)).width, 800);

  await clickAt(send, { x: 20, y: 30 });
  assert.deepEqual(
    sent.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params.type),
    ['mouseMoved', 'mousePressed', 'mouseReleased'],
  );

  sent.length = 0;
  await pressKey(send, 'Enter', []);
  const keys = sent.filter((c) => c.method === 'Input.dispatchKeyEvent');
  assert.equal(keys.length, 2);
  assert.equal(keys[0].params.key, 'Enter');
  assert.equal(keys[0].params.windowsVirtualKeyCode, 13);

  sent.length = 0;
  await insertText(send, 'hi');
  assert.equal(sent[0].method, 'Input.insertText');
  assert.equal(sent[0].params.text, 'hi');
});

test('resolveUiTarget allows shell and plugin pages and refuses engine pages', async () => {
  const shell = makeWc({ url: 'http://localhost:5173/' });
  const panel = makeWc({ url: 'pi-plugin://com.pi.tasks/panel.html' });
  const engine = makeWc({ url: 'https://example.com/' });
  const ctx = {
    windowId: 1,
    win: { webContents: shell.wc },
    pluginWebViews: {
      webContentsForTab: (key) => (key === 'plugin:com.pi.tasks:items' ? panel.wc : key === 'engine' ? engine.wc : null),
      isTabAttached: () => true,
    },
  };

  await withWindows(ctx, async () => {
    const shellTarget = resolveUiTarget('s1', 'shell');
    assert.equal(shellTarget.ok, true);
    assert.equal(shellTarget.kind, 'shell');

    const panelTarget = resolveUiTarget('s1', { panelTabKey: 'plugin:com.pi.tasks:items' });
    assert.equal(panelTarget.ok, true);
    assert.equal(panelTarget.kind, 'panel');
    assert.equal(panelTarget.visible, true);

    const missing = resolveUiTarget('s1', { panelTabKey: 'nope' });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /没有已挂载/);

    const refused = resolveUiTarget('s1', { panelTabKey: 'engine' });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /browser_\*/);
  });
});

test('observe reads the AX tree and act sends a real click plus changes', async () => {
  const { wc, calls } = makeWc();
  const ctx = {
    windowId: 1,
    win: { webContents: makeWc({ url: 'http://localhost:5173/' }).wc },
    pluginWebViews: {
      webContentsForTab: () => wc,
      isTabAttached: () => true,
    },
  };

  await withWindows(ctx, async () => {
    const observed = await uiAutomation.observe('s1', {
      target: { panelTabKey: 'plugin:com.pi.tasks:items' },
    });
    assert.equal(observed.ok, true);
    assert.match(observed.tree, /button "设置"/);
    assert.equal(observed.visible, true);

    let confirmed = null;
    const acted = await uiAutomation.act(
      's1',
      {
        target: { panelTabKey: 'plugin:com.pi.tasks:items' },
        action: 'click',
        ref: 'e1',
      },
      async (info) => {
        confirmed = info;
        return true;
      },
    );
    assert.equal(acted.ok, true, acted.error);
    assert.equal(confirmed?.name, '设置');
    assert.equal(acted.warning, undefined, 'a hit on the target itself must not warn');
    assert.ok(acted.changes.some((line) => line.includes('出现对话框')));
    const mouse = calls
      .filter((c) => c.method === 'Input.dispatchMouseEvent')
      .map((c) => c.params.type);
    assert.deepEqual(mouse, ['mouseMoved', 'mousePressed', 'mouseReleased']);
  });
});

test('typing an empty string clears the focused field with Delete', async () => {
  const { wc, calls } = makeWc();
  const ctx = {
    windowId: 1,
    win: { webContents: makeWc({ url: 'http://localhost:5173/' }).wc },
    pluginWebViews: { webContentsForTab: () => wc, isTabAttached: () => true },
  };

  await withWindows(ctx, async () => {
    const acted = await uiAutomation.act(
      's1',
      {
        target: { panelTabKey: 'plugin:com.pi.tasks:items' },
        action: 'type',
        ref: 'e2',
        text: '',
      },
      async () => true,
    );
    assert.equal(acted.ok, true, acted.error);
    const keyEvents = calls
      .filter((c) => c.method === 'Input.dispatchKeyEvent')
      .map((c) => c.params.key);
    assert.ok(keyEvents.includes('a'), 'must select the current value first');
    assert.ok(keyEvents.includes('Delete'), 'must delete the selection');
    const select = calls.find(
      (c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'a',
    );
    assert.deepEqual(select.params.commands, ['selectAll']);
    const clear = calls.find(
      (c) => c.method === 'Input.dispatchKeyEvent' && c.params.key === 'Delete',
    );
    assert.deepEqual(clear.params.commands, ['deleteForward']);
    assert.equal(
      calls.some((c) => c.method === 'Input.insertText'),
      false,
      'an empty insertText is a no-op and must not be used',
    );
  });
});

test('act stops when the confirmation is declined', async () => {
  const { wc, calls } = makeWc();
  const ctx = {
    windowId: 1,
    win: { webContents: makeWc({ url: 'http://localhost:5173/' }).wc },
    pluginWebViews: { webContentsForTab: () => wc, isTabAttached: () => true },
  };

  await withWindows(ctx, async () => {
    const acted = await uiAutomation.act(
      's1',
      {
        target: { panelTabKey: 'plugin:com.pi.tasks:items' },
        action: 'click',
        ref: 'e1',
      },
      async () => false,
    );
    assert.equal(acted.ok, false);
    assert.match(acted.error, /用户取消/);
    assert.equal(calls.some((c) => c.method === 'Input.dispatchMouseEvent'), false);
  });
});
