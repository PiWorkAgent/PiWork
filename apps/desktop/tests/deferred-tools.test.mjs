/**
 * Tools outside the coding core are deferred and discovered on demand.
 *
 * Plugin tools and host automation tools carry `exposure: 'deferred'`: their
 * schemas stay out of the prompt until the model calls `tool_search`. The
 * coding core and the interaction / panels tools stay direct.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHostAgentTools } from '../src/main/agent-tools.ts';

function hostTools() {
  return createHostAgentTools({
    readContextConfig: async () => ({}),
    todoService: {},
    askService: {},
    fileIndex: {},
  });
}

test('coding and interaction tools stay direct; automation tools are deferred', () => {
  const byName = new Map(hostTools().map((tool) => [tool.name, tool]));
  for (const name of ['read', 'bash', 'asktool', 'todotool', 'panels_list', 'panels_read']) {
    assert.notEqual(byName.get(name)?.exposure, 'deferred', `${name} should be available up front`);
  }
  for (const name of [
    'context_audit',
    'ui_state',
    'ui_control',
    'ui_observe',
    'ui_act',
    'workspace_search',
    'workspace_map',
  ]) {
    assert.equal(byName.get(name)?.exposure, 'deferred', `${name} should be discovered on demand`);
  }
});

test('deferred custom tools stay out of the prompt until tool_search loads them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-deferred-tools-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  const {
    createAgentSession,
    SessionManager,
    DefaultResourceLoader,
    SettingsManager,
    getAgentDir,
    createToolSearchExtension,
  } = await import('@earendil-works/pi-coding-agent');

  const settingsManager = SettingsManager.inMemory({});
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: getAgentDir(),
    settingsManager,
    extensionFactories: [
      { name: 'tool-search', factory: createToolSearchExtension(), builtin: true, replaceable: true },
    ],
  });
  await loader.reload();

  const deferred = {
    name: 'deferred_x',
    label: 'deferred_x',
    description: 'A deferred tool about spreadsheets and excel',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    exposure: 'deferred',
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: {} }),
  };
  const direct = {
    name: 'direct_y',
    label: 'direct_y',
    description: 'A direct tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: {} }),
  };

  const { session } = await createAgentSession({
    cwd: dir,
    sessionManager: SessionManager.inMemory(),
    settingsManager,
    resourceLoader: loader,
    customTools: [deferred, direct],
    tools: ['+read', '+bash', '+edit', '+write', '+grep', '+find', '+ls', '+tool_search'],
  });

  // Direct custom tool is declared; the deferred one is registered but hidden.
  assert.equal(session.getActiveToolNames().includes('direct_y'), true);
  assert.equal(session.getActiveToolNames().includes('deferred_x'), false);
  assert.equal(session.agent.state.tools.some((tool) => tool.name === 'deferred_x'), false);

  const search = session.agent.state.tools.find((tool) => tool.name === 'tool_search');
  assert.ok(search, 'tool_search is always active');
  const result = await search.execute('call-1', { query: 'spreadsheets excel' }, undefined);
  assert.match(result.content[0].text, /Loaded 1 tool/);
  assert.equal(session.getActiveToolNames().includes('deferred_x'), true);
  assert.equal(session.agent.state.tools.some((tool) => tool.name === 'deferred_x'), true);
});
