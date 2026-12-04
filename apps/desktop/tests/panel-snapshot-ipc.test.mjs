/**
 * The main ↔ renderer round trip behind `panels_list`.
 *
 * The renderer owns the panel store, so main asks the window that shows the
 * calling conversation and correlates the answer by request id. A reply from
 * another window must not satisfy the request, and a renderer that never
 * answers must resolve null rather than hang the agent turn.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WindowRegistry } from '../src/main/windows.ts';

function fakeCtx(windowId) {
  return {
    windowId,
    win: {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false },
    },
  };
}

function fixture(windowId) {
  const registry = new WindowRegistry();
  const ctx = fakeCtx(windowId);
  const sent = [];
  registry.forSession = () => ctx;
  registry.send = (_win, channel, payload) => sent.push({ channel, payload });
  return { registry, sent };
}

test('a snapshot request reaches the conversation window and its reply wins', async () => {
  const { registry, sent } = fixture(7);
  const pending = registry.rightPanelSnapshot('s1', 200);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'pi:panel:snapshot-request');
  assert.equal(sent[0].payload.sessionId, 's1');
  const requestId = sent[0].payload.requestId;
  assert.ok(requestId);

  const snapshot = { sessionId: 's1', onScreen: true, columnOpen: true, tabs: [] };

  // Another window's renderer cannot satisfy this request.
  registry.resolvePanelSnapshot(8, { requestId, snapshot });
  const stillPending = await Promise.race([
    pending.then(() => 'resolved'),
    new Promise((resolve) => setTimeout(() => resolve('pending'), 10)),
  ]);
  assert.equal(stillPending, 'pending');

  registry.resolvePanelSnapshot(7, { requestId, snapshot });
  assert.deepEqual(await pending, snapshot);
});

test('a renderer that never answers resolves null instead of hanging', async () => {
  const { registry } = fixture(3);
  assert.equal(await registry.rightPanelSnapshot('s2', 20), null);
});

test('a malformed reply is treated as no payload', async () => {
  const { registry, sent } = fixture(4);
  const pending = registry.rightPanelSnapshot('s3', 200);
  registry.resolvePanelSnapshot(4, { requestId: sent[0].payload.requestId, snapshot: 'nope' });
  assert.equal(await pending, null);
});

test("a browser tab's internal engine id becomes the URL the agent can use", async () => {
  const registry = new WindowRegistry();
  const ctx = fakeCtx(5);
  ctx.browserManager = {
    tabList: () => [{ id: 'e1', url: 'https://example.com/x', title: 'Example' }],
  };
  const sent = [];
  registry.forSession = () => ctx;
  registry.send = (_win, channel, payload) => sent.push({ channel, payload });

  const pending = registry.rightPanelSnapshot('s4', 200);
  registry.resolvePanelSnapshot(5, {
    requestId: sent[0].payload.requestId,
    snapshot: {
      sessionId: 's4',
      onScreen: true,
      columnOpen: true,
      tabs: [
        {
          key: 'plugin:com.pi.browser:browser##1',
          panelId: 'plugin:com.pi.browser:browser',
          pluginId: 'com.pi.browser',
          panelTitle: '浏览器',
          tabTitle: 'Example',
          params: { engineTabId: 'e1' },
          focused: true,
        },
      ],
    },
  });

  const resolved = await pending;
  assert.deepEqual(resolved.tabs[0].params, { url: 'https://example.com/x' });
  assert.equal(resolved.tabs[0].tabTitle, 'Example');
});
