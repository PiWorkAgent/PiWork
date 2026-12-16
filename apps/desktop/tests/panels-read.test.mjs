/**
 * panels_list / panels_read model-facing formatting and state exposure.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

async function importTools() {
  return import('../src/main/agent-tools.ts');
}

const baseDeps = {
  readContextConfig: async () => {
    throw new Error('unused');
  },
  todoService: {},
  askService: {},
};

const snapshot = {
  sessionId: 's1',
  onScreen: true,
  columnOpen: true,
  tabs: [
    {
      key: 'plugin:com.pi.files:viewer##a',
      panelId: 'plugin:com.pi.files:viewer',
      pluginId: 'com.pi.files',
      panelTitle: '文件查看器',
      tabTitle: '合同.docx',
      params: { file: '/w/合同.docx' },
      resource: '/w/合同.docx',
      focused: true,
      stateSummary: '第 3/12 页',
      stateFields: { format: 'docx', page: 3 },
      dirty: true,
      stateRevision: 2,
    },
  ],
  recentlyClosed: [
    {
      key: 'plugin:com.pi.files:viewer##old',
      panelId: 'plugin:com.pi.files:viewer',
      pluginId: 'com.pi.files',
      panelTitle: '文件查看器',
      tabTitle: '旧报价单.pdf',
      resource: '/w/旧报价单.pdf',
      closedAt: Date.now(),
      reason: 'agent',
      lastState: { summary: '第 1/2 页' },
    },
  ],
};

test('panels_list exposes plugin state, fields, dirty flag and recently closed', async () => {
  const { createHostAgentTools } = await importTools();
  const seenOptions = [];
  const tool = createHostAgentTools({
    ...baseDeps,
    readPanelSnapshot: async (_sessionId, options) => {
      seenOptions.push(options);
      return options?.includeClosed ? snapshot : { ...snapshot, recentlyClosed: undefined };
    },
  }).find((candidate) => candidate.name === 'panels_list');
  assert.ok(tool);

  const result = await tool.execute('call-panels', { includeClosed: true });
  const text = result.content[0].text;
  assert.match(text, /\[当前\] 合同\.docx — \/w\/合同\.docx/);
  assert.match(text, /状态：第 3\/12 页 · format=docx, page=3 · 未保存/);
  assert.match(text, /最近关闭：/);
  assert.match(text, /旧报价单\.pdf .*Agent 关闭/);
  assert.deepEqual(seenOptions[0], { includeClosed: true });
});

test('panels_read returns published state and plugin detail, and reports errors clearly', async () => {
  const { createHostAgentTools } = await importTools();
  const calls = [];
  const tool = createHostAgentTools({
    ...baseDeps,
    readPanelSnapshot: async () => snapshot,
    readPanelTab: async (sessionId, tabKey, level) => {
      calls.push({ sessionId, tabKey, level });
      if (tabKey === 'missing') {
        return { available: false, tabKey, level, error: '找不到这个标签' };
      }
      return {
        available: true,
        tabKey,
        level,
        title: '合同.docx',
        resource: '/w/合同.docx',
        state: { summary: '第 3/12 页', fields: { page: 3 }, dirty: true, revision: 2 },
        ...(level === 'detail' ? { text: '第 3 页正文：……' } : {}),
      };
    },
  });
  const readTool = tool.find((candidate) => candidate.name === 'panels_read');
  assert.ok(readTool);
  assert.equal(readTool.readOnly, true);

  const summary = await readTool.execute('call-read-1', {
    tabKey: snapshot.tabs[0].key,
    level: 'summary',
  });
  assert.match(summary.content[0].text, /标签：合同\.docx/);
  assert.match(summary.content[0].text, /状态：第 3\/12 页 · page=3 · 未保存/);

  const detail = await readTool.execute('call-read-2', { tabKey: snapshot.tabs[0].key });
  assert.match(detail.content[0].text, /第 3 页正文/);
  assert.equal(calls[1].level, 'detail');

  const missing = await readTool.execute('call-read-3', { tabKey: 'missing' });
  assert.match(missing.content[0].text, /无法读取标签/);
  assert.equal(missing.details.available, false);

  await assert.rejects(() => readTool.execute('call-read-4', {}), /缺少 tabKey/);
});

test('panels_read reports unavailable when the host has no ledger resolver', async () => {
  const { createHostAgentTools } = await importTools();
  const tool = createHostAgentTools(baseDeps).find(
    (candidate) => candidate.name === 'panels_read',
  );
  const result = await tool.execute('call-read', { tabKey: 'any' });
  assert.match(result.content[0].text, /标签详情不可用/);
});
