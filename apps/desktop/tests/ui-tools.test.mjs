/**
 * The agent-facing half of UI control: tool registration, semantic command
 * building, accessibility observation, real-input actions, and the
 * destructive-action confirmation.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHostAgentTools } from '../src/main/agent-tools.ts';
import { PermissionService } from '../src/main/permissions/index.ts';

const STATE = {
  windowId: 1,
  workspace: { id: '/ws', name: 'ws' },
  session: { id: 's1', title: '会话' },
  layout: {
    sidebarOpen: true,
    rightPanelOpen: false,
    centerPanelOpen: true,
    chatRightOfPanels: false,
    compactMode: false,
  },
  settings: { open: false, section: 'general' },
  appearance: { theme: 'system', fontScale: 1, language: 'zh' },
  permissionMode: 'full',
  defaultModelId: 'model-1',
  panels: { sessionId: null, onScreen: true, columnOpen: false, tabs: [] },
  workspaces: [{ id: '/ws', name: 'ws' }],
  sessions: [{ id: 's1', title: '会话' }],
};

function buildTools(overrides = {}) {
  const calls = [];
  const observeCalls = [];
  const actCalls = [];
  const tools = createHostAgentTools({
    readContextConfig: async () => ({}),
    todoService: {},
    askService: {
      async ask() {
        return { requestId: 'ask-1', answers: [['确认']], cancelled: false };
      },
    },
    resolveWorkspace: () => ({ id: '/ws', path: '/ws' }),
    runUiCommand: async (sessionId, command) => {
      calls.push({ sessionId, command });
      return {
        ok: true,
        via: 'ui',
        summary: 'ok',
        ...(command.action === 'state.get' ? { state: STATE } : {}),
      };
    },
    observeUi: async (sessionId, request) => {
      observeCalls.push({ sessionId, request });
      return {
        ok: true,
        target: request.target === 'shell' ? 'shell' : request.target.panelTabKey,
        url: 'http://localhost:5173/',
        title: 'PiWork',
        visible: true,
        tree: '[e1] button "设置"\n[e2] button "模型"',
        nodes: [],
      };
    },
    actUi: async (sessionId, request, confirm) => {
      actCalls.push({ sessionId, request });
      if (confirm) {
        const allowed = await confirm({
          role: 'button',
          name: request.name ?? '删除会话',
          attributes: {},
        });
        if (!allowed) return { ok: false, error: '用户取消了这个操作。' };
      }
      return { ok: true, summary: '已点击。', changes: ['出现对话框 "设置"'] };
    },
    ...overrides,
  });
  return { tools, calls, observeCalls, actCalls };
}

const toolNamed = (tools, name) => tools.find((tool) => tool.name === name);

test('registers ui_state/ui_observe read-only and ui_control/ui_act mutating', () => {
  const { tools } = buildTools();
  const state = toolNamed(tools, 'ui_state');
  const observe = toolNamed(tools, 'ui_observe');
  const control = toolNamed(tools, 'ui_control');
  const act = toolNamed(tools, 'ui_act');

  assert.ok(state && observe && control && act);
  assert.equal(state.readOnly, true);
  assert.equal(observe.readOnly, true);
  assert.equal(control.readOnly, undefined);
  assert.equal(act.readOnly, undefined);
  assert.equal(toolNamed(tools, 'ui_dom'), undefined);
  assert.ok(observe.promptSnippet && observe.promptGuidelines?.length > 0);
});

test('ui_state returns the formatted snapshot', async () => {
  const { tools } = buildTools();
  const result = await toolNamed(tools, 'ui_state').execute('call-1', {});
  assert.match(result.content[0].text, /工作区：ws（\/ws）/);
  assert.match(result.content[0].text, /权限模式：full/);
  assert.equal(result.details.state.windowId, 1);
});

test('ui_control builds settings.open with its section', async () => {
  const { tools, calls } = buildTools();
  await toolNamed(tools, 'ui_control').execute('call-1', {
    action: 'settings.open',
    params: { section: 'models' },
  });
  assert.deepEqual(calls.at(-1).command, { action: 'settings.open', section: 'models' });
});

test('ui_control carries panel params and rejects unknown actions', async () => {
  const { tools, calls } = buildTools();
  await toolNamed(tools, 'ui_control').execute('call-1', {
    action: 'panel.open',
    params: { panelId: 'plugin:com.pi.files:viewer', params: { file: '/a.txt' }, focus: false },
  });
  assert.deepEqual(calls.at(-1).command, {
    action: 'panel.open',
    panelId: 'plugin:com.pi.files:viewer',
    params: { file: '/a.txt' },
    focus: false,
  });

  await assert.rejects(
    () => toolNamed(tools, 'ui_control').execute('call-2', { action: 'self_destruct' }),
    /不支持的动作/,
  );
});

test('deleting a conversation asks first and stops on cancel', async () => {
  const { tools, calls } = buildTools({
    askService: {
      async ask() {
        return { requestId: 'ask-1', answers: [['取消']], cancelled: false };
      },
    },
  });
  await assert.rejects(
    () =>
      toolNamed(tools, 'ui_control').execute('call-1', {
        action: 'session.delete',
        params: { sessionId: 's1' },
      }),
    /用户取消/,
  );
  assert.equal(calls.length, 0);
});

test('ui_observe targets a panel tab and formats the tree', async () => {
  const { tools, observeCalls } = buildTools();
  const result = await toolNamed(tools, 'ui_observe').execute('call-1', {
    target: 'plugin:com.pi.tasks:items',
    scope: '[role=dialog]',
  });
  assert.deepEqual(observeCalls[0].request.target, {
    panelTabKey: 'plugin:com.pi.tasks:items',
  });
  assert.equal(observeCalls[0].request.scope, '[role=dialog]');
  assert.match(result.content[0].text, /目标：plugin:com\.pi\.tasks:items/);
  assert.match(result.content[0].text, /\[e1\] button "设置"/);
});

test('ui_act resolves by ref and reports the change', async () => {
  const { tools, actCalls } = buildTools();
  const result = await toolNamed(tools, 'ui_act').execute('call-1', {
    target: 'shell',
    action: 'click',
    ref: 'e12',
  });
  assert.deepEqual(actCalls[0].request, {
    target: 'shell',
    action: 'click',
    ref: 'e12',
  });
  assert.match(result.content[0].text, /已点击/);
  assert.match(result.content[0].text, /出现对话框/);
});

test('ui_act asks before a destructive name and stops on cancel', async () => {
  const { tools, actCalls } = buildTools({
    askService: {
      async ask() {
        return { requestId: 'ask-1', answers: [['取消']], cancelled: false };
      },
    },
  });
  await assert.rejects(
    () =>
      toolNamed(tools, 'ui_act').execute('call-1', {
        target: 'shell',
        action: 'click',
        role: 'button',
        name: '删除会话',
      }),
    /用户取消/,
  );
  assert.equal(actCalls.length, 1);
});

test('the permission gate auto-allows ui_state and ui_observe', async () => {
  const service = new PermissionService(() => {}, () => {});
  service.setMode(undefined, 'default');
  for (const toolName of ['ui_state', 'ui_observe']) {
    const verdict = await service.check({
      sessionKey: 's1',
      toolCallId: 'call-1',
      toolName,
      args: {},
    });
    assert.equal(verdict, undefined, `${toolName} must not ask for approval`);
  }
});
