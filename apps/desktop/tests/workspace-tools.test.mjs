/**
 * The agent-facing half: tool registration, formatting, and the permission
 * posture. The index itself is covered by file-index.test.mjs.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHostAgentTools } from '../src/main/agent-tools.ts';
import { PermissionService } from '../src/main/permissions/index.ts';

function buildTools(overrides = {}) {
  return createHostAgentTools({
    readContextConfig: async () => ({}),
    todoService: {},
    askService: {},
    resolveWorkspace: () => ({ id: '/ws', path: '/ws' }),
    fileIndex: {
      async search(_workspace, query, limit) {
        return [
          {
            path: '客户/启明/2026-11.xlsx',
            summary: `启明公司 Q4 产品报价（${query} / ${limit}）`,
            score: 0.02,
            vectorScore: 0.68,
          },
        ];
      },
      async map() {
        return '客户/启明/\n- 客户/启明/2026-11.xlsx — 启明公司 Q4 产品报价';
      },
      status() {
        return {
          workspace: '/ws',
          state: 'ready',
          total: 10,
          indexed: 10,
          pending: 0,
          vectorReady: 10,
        };
      },
    },
    ...overrides,
  });
}

test('registers both workspace tools as read-only with prompt metadata', () => {
  const tools = buildTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  for (const name of ['workspace_search', 'workspace_map']) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} must be registered`);
    assert.equal(tool.readOnly, true);
    assert.ok(tool.promptSnippet && tool.promptSnippet.length > 0, `${name} needs a snippet`);
    assert.ok(tool.promptGuidelines && tool.promptGuidelines.length > 0, `${name} needs guidelines`);
  }
});

test('workspace_search returns paths plus summaries and clamps the limit', async () => {
  const tools = buildTools();
  const search = tools.find((tool) => tool.name === 'workspace_search');
  const result = await search.execute('call-1', { query: '启明 报价', limit: 99 });

  assert.match(result.content[0].text, /客户\/启明\/2026-11\.xlsx — 启明公司 Q4 产品报价/);
  assert.match(result.content[0].text, /用 read 读取/);
  assert.equal(result.details.hits.length, 1);
  // Clamped to the schema's 20.
  assert.match(result.details.hits[0].summary, /20/);
});

test('workspace_search reports an empty map instead of throwing', async () => {
  const tools = buildTools({
    fileIndex: {
      async search() {
        return [];
      },
      async map() {
        return '';
      },
      status() {
        return { workspace: '/ws', state: 'indexing', total: 10, indexed: 2, pending: 8, vectorReady: 0 };
      },
    },
  });
  const search = tools.find((tool) => tool.name === 'workspace_search');
  const result = await search.execute('call-1', { query: '不存在的东西' });
  assert.match(result.content[0].text, /没有找到/);
  assert.match(result.content[0].text, /索引仍在建立：2\/10/);
});

test('workspace tools fail clearly when there is no workspace', async () => {
  const tools = buildTools({ resolveWorkspace: () => null });
  const search = tools.find((tool) => tool.name === 'workspace_search');
  await assert.rejects(() => search.execute('call-1', { query: 'x' }), /没有活动工作区/);
});

test('the permission gate auto-allows workspace tools in default mode', async () => {
  const service = new PermissionService(() => {}, () => {});
  service.setMode(undefined, 'default');
  for (const toolName of ['workspace_search', 'workspace_map']) {
    const verdict = await service.check({
      sessionKey: 's1',
      toolCallId: 'call-1',
      toolName,
      args: { query: 'x' },
    });
    assert.equal(verdict, undefined, `${toolName} must not ask for approval`);
  }
});
