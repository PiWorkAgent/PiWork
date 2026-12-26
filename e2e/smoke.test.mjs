/**
 * PiWork desktop smoke tests (real Electron app, isolated profile).
 *
 * Run with `pnpm test:e2e` (builds apps/desktop first) or
 * `PI_E2E_SKIP_BUILD=1 node --test e2e/smoke.test.mjs` after a build.
 *
 * These are deliberately thin: each one walks the real user path through the
 * renderer (real clicks), then asserts against main-process state and the
 * native WebContentsView — the layers unit tests stub out.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createProfile,
  evalInPluginView,
  launchApp,
  mainState,
  nativePanes,
  waitForShell,
  webContentsUrls,
} from './harness.mjs';

const PLUGIN_ID = 'pi.e2e-fixture';
const PROBE_PANEL = 'plugin:pi.e2e-fixture:probe';
const PROBE_URL = 'pi-plugin://pi.e2e-fixture/panel/probe.html';

/** Poll a synchronous or async predicate until it returns truthy. */
async function waitUntil(fn, { timeout = 10_000, interval = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

/**
 * Open the right column and pick the fixture probe panel through the picker.
 *
 * The picker popover freezes the pane and animates open before it accepts a
 * pick, so each step settles briefly — the same beat a person gives it.
 */
async function openProbePanel(page) {
  await page.click('[data-layout-toggle="right"]');
  await page.waitForSelector('[data-panel-picker-trigger="right"]');
  await page.waitForTimeout(300);
  await page.click('[data-panel-picker-trigger="right"]');
  await page.waitForSelector(`[data-panel-pick="${PROBE_PANEL}"]`);
  await page.waitForTimeout(400);
  await page.click(`[data-panel-pick="${PROBE_PANEL}"]`);
  await page.waitForSelector(`[data-panel-tab="${PROBE_PANEL}"][data-state="active"]`);
}

/** Wait until the shell has selected the fixture workspace (and a session). */
async function waitForWorkspace(page, workspacePath) {
  await waitUntil(
    async () => {
      const s = await mainState(page);
      const win = s.windows[0];
      return win && win.workspacePath === workspacePath && win.activeSessionId;
    },
    { label: 'window to select the fixture workspace' },
  );
}

function ledgerTab(state, tabKey) {
  return state.panelTabs.find((t) => t.tabKey === tabKey);
}

test('cold start: one window opens on the fixture workspace, plugins loaded', { timeout: 120_000 }, async () => {
  const h = await launchApp();
  try {
    await waitForShell(h.page);
    assert.equal(await h.page.locator('[data-testid="header-band"]').count(), 1);

    const state = await waitUntil(
      async () => {
        const s = await mainState(h.page);
        return s.windows.length === 1 && s.windows[0].workspacePath ? s : null;
      },
      { label: 'window to learn its workspace' },
    );
    const win = state.windows[0];
    assert.equal(win.workspacePath, h.profile.workspace);
    assert.ok(win.activeSessionId, 'a session is opened for the fixture workspace');
    assert.equal(win.focused, true);

    // The fixture plugin contributes right-region panels, so the title bar
    // must offer the right-column toggle.
    await h.page.waitForSelector('[data-layout-toggle="right"]');

    assert.deepEqual(h.pageErrors, []);
    assert.match(h.logs.stdout, /\[plugins\] kernel ready — 1 plugin\(s\) discovered/);
  } finally {
    await h.close();
  }
});

test('panel tab lifecycle: open mounts a native view; close unmounts it everywhere', { timeout: 120_000 }, async () => {
  const h = await launchApp();
  try {
    await waitForShell(h.page);
    await h.page.waitForTimeout(500);

    await openProbePanel(h.page);

    // 1. Tab pill and native slot exist in the shell DOM.
    const slot = h.page.locator('[data-panel-slots="right"] [data-live-slot]').first();
    await slot.waitFor({ state: 'visible' });
    const slotBox = await slot.boundingBox();

    // 2. Main's logical ledger has the tab (protocol 14).
    const ledger = await waitUntil(
      async () => {
        const tab = ledgerTab(await mainState(h.page), PROBE_PANEL);
        return tab?.mounted ? tab : null;
      },
      { label: 'ledger to contain the probe tab' },
    );
    assert.equal(ledger.pluginId, PLUGIN_ID);
    assert.equal(ledger.panelTitle, 'E2E 探针');
    assert.equal(ledger.region, 'right');
    assert.equal(ledger.focused, true);
    assert.equal(ledger.workspaceId, h.profile.workspace);

    // 3. The native WebContentsView exists at exactly the DOM slot's rect —
    //    the renderer cannot paint this pane, so geometry is checked against
    //    the real view.
    const panes = await waitUntil(
      async () => {
        const p = await nativePanes(h.app);
        return p[0]?.length === 1 ? p[0] : null;
      },
      { label: 'native panel view to attach' },
    );
    assert.ok(panes[0].visible);
    assert.ok(slotBox, 'slot has a layout box');
    assert.deepEqual(
      {
        x: Math.round(slotBox.x),
        y: Math.round(slotBox.y),
        width: Math.round(slotBox.width),
        height: Math.round(slotBox.height),
      },
      panes[0].bounds,
    );

    // 4. The plugin page really loaded in its own origin with the host SDK.
    const probe = await waitUntil(
      async () => {
        const res = await evalInPluginView(
          h.app,
          PROBE_URL,
          `({
            text: document.querySelector('[data-e2e-panel]')?.textContent?.trim() ?? '',
            sdk: document.getElementById('sdk')?.textContent ?? '',
            href: location.href,
          })`,
        );
        return res && res.href?.startsWith(PROBE_URL) ? res : null;
      },
      { label: 'fixture plugin panel to load' },
    );
    assert.match(probe.text, /E2E 探针面板/);
    assert.equal(probe.sdk, 'object');

    // 5. Close through the tab's own close button.
    await h.page.click(`[data-panel-tab-close="${PROBE_PANEL}"]`);

    await waitUntil(
      async () => (await h.page.locator(`[data-panel-tab="${PROBE_PANEL}"]`).count()) === 0,
      { label: 'tab pill to disappear' },
    );
    await waitUntil(
      async () => !ledgerTab(await mainState(h.page), PROBE_PANEL),
      { label: 'ledger to drop the closed tab' },
    );
    await waitUntil(async () => {
      const p = await nativePanes(h.app);
      const urls = await webContentsUrls(h.app);
      return p[0]?.length === 0 && !urls.some((u) => u.startsWith(PROBE_URL));
    }, { label: 'native view + plugin webContents to be torn down' });

    assert.equal(await h.page.locator('[data-panel-kind="live-slot"]').count(), 0);
    assert.deepEqual(h.pageErrors, []);
  } finally {
    await h.close();
  }
});

test('full-window modal hides the native pane and restores it on close', { timeout: 120_000 }, async () => {
  const h = await launchApp();
  try {
    await waitForShell(h.page);
    await h.page.waitForTimeout(500);
    await openProbePanel(h.page);

    const before = await waitUntil(
      async () => {
        const p = await nativePanes(h.app);
        return p[0]?.length === 1 ? p[0][0].bounds : null;
      },
      { label: 'native pane to attach' },
    );

    // Settings is the one host modal that legitimately covers the window; it
    // must take every native pane out of the way (0×0 / detached) so the
    // dialog is not painted underneath it.
    await h.page.click('[data-testid="settings-rail-button"]');
    await h.page.waitForSelector('[data-testid="settings-dialog"]');
    await waitUntil(
      async () => {
        const p = await nativePanes(h.app);
        return (p[0] ?? []).every((v) => v.bounds.width === 0 || v.bounds.height === 0);
      },
      { label: 'native pane to hide for settings' },
    );

    await h.page.keyboard.press('Escape');
    await h.page.waitForSelector('[data-testid="settings-dialog"]', { state: 'detached' });

    const after = await waitUntil(
      async () => {
        const p = await nativePanes(h.app);
        return p[0]?.length === 1 && p[0][0].bounds.width > 0 ? p[0][0].bounds : null;
      },
      { label: 'native pane to come back' },
    );
    assert.deepEqual(after, before);
    assert.ok(ledgerTab(await mainState(h.page), PROBE_PANEL), 'tab is still open in the ledger');
  } finally {
    await h.close();
  }
});

test('open panel tabs survive a restart', { timeout: 180_000 }, async () => {
  let h = await launchApp();
  const root = h.profile.root;
  try {
    await waitForShell(h.page);
    await h.page.waitForTimeout(500);
    await openProbePanel(h.page);
    await waitUntil(
      async () => (await nativePanes(h.app))[0]?.length === 1,
      { label: 'native pane before quit' },
    );
  } finally {
    await h.close({ keepProfile: true });
  }

  h = await launchApp({ profile: createProfile(root) });
  try {
    await waitForShell(h.page);
    await waitForWorkspace(h.page, h.profile.workspace);
    await h.page.waitForTimeout(500);

    // The right column itself comes back collapsed (a deliberate view choice),
    // but its tabs are restored — opening the column must remount the pane.
    await h.page.click('[data-layout-toggle="right"]');
    await h.page.waitForSelector(`[data-panel-tab="${PROBE_PANEL}"][data-state="active"]`);

    await waitUntil(
      async () => (await nativePanes(h.app))[0]?.length === 1,
      { label: 'restored native pane to mount' },
    );
    await waitUntil(
      async () => {
        const res = await evalInPluginView(h.app, PROBE_URL, 'document.documentElement.dataset.e2eReady');
        return res === '1';
      },
      { label: 'restored panel page to load' },
    );
    const tab = await waitUntil(
      async () => ledgerTab(await mainState(h.page), PROBE_PANEL),
      { label: 'restored tab in the ledger' },
    );
    assert.equal(tab.mounted, true);
    assert.equal(tab.workspaceId, h.profile.workspace);
  } finally {
    await h.close();
  }
});

test('developer tools panel opens in the right column', { timeout: 120_000 }, async () => {
  const h = await launchApp();
  try {
    await waitForShell(h.page);
    await waitUntil(
      async () => {
        const s = await mainState(h.page);
        const win = s.windows[0];
        return win && win.workspacePath && win.activeSessionId;
      },
      { label: 'window to learn its workspace and session' },
    );

    // Open the host-owned Developer Tools panel through the right-column picker.
    await h.page.click('[data-layout-toggle="right"]');
    await h.page.waitForSelector('[data-panel-picker-trigger="right"]');
    await h.page.waitForTimeout(300);
    await h.page.click('[data-panel-picker-trigger="right"]');
    await h.page.waitForSelector('[data-panel-pick="host:devtools"]');
    await h.page.waitForTimeout(400);
    await h.page.click('[data-panel-pick="host:devtools"]');
    await h.page.waitForSelector('[data-panel-tab="host:devtools"][data-state="active"]');

    const panel = h.page.locator('[data-panel-container="host:devtools"]');
    await panel.waitFor({ state: 'visible' });
    await panel.getByText('开发者工具', { exact: true }).first().waitFor({ timeout: 10_000 });
    await panel.getByText('当前会话还没有 Trace 记录。').waitFor({ timeout: 10_000 });
    // Tabs of the developer tools shell are present.
    for (const label of ['轨迹', '历史', '概览', '事件', '工具', '模型', '设置']) {
      assert.ok(await panel.getByRole('button', { name: label }).count(), `tab ${label} missing`);
    }
    assert.deepEqual(h.pageErrors, []);
  } finally {
    await h.close();
  }
});


test('developer tools renders a seeded trace: list, detail, graph and context', { timeout: 120_000 }, async () => {
  const profile = createProfile();
  const T = Date.now() - 10_000;
  const traceId = 'seed-trace-1';
  const sessionId = '/tmp/other-session.jsonl';
  const usage = {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 30,
    cacheWriteTokens: 5,
    totalTokens: 155,
    estimatedCost: 0.0012,
    currency: 'USD',
    usageSource: 'catalog-estimate',
  };
  const trace = {
    traceId,
    sessionId,
    title: 'E2E Seeded Trace',
    input: 'Fix the bug',
    output: [{ type: 'text', text: 'Done.' }],
    status: 'completed',
    startTime: T,
    endTime: T + 2650,
    duration: 2650,
    model: 'claude-sonnet',
    provider: 'anthropic',
    totalInputTokens: 100,
    totalOutputTokens: 20,
    totalCacheReadTokens: 30,
    totalCacheWriteTokens: 5,
    totalTokens: 155,
    totalCost: 0.0012,
    costSource: 'catalog-estimate',
    errorCount: 0,
    llmCalls: 1,
    toolCalls: 1,
    metadata: { cwd: '/work' },
    evaluation: {
      ai: {
        status: 'completed',
        model: 'judge-model',
        overallScore: 4.5,
        summary: '测试评估：回答完整',
        dimensions: [
          { id: 'task_completion', label: '任务完成度', score: 5, reason: '完成请求' },
          { id: 'correctness', label: '正确性', score: 4, reason: '基本正确' },
        ],
        issues: ['可补充细节'],
        promptVersion: '1',
        createdAt: T + 2700,
        durationMs: 320,
      },
      human: { rating: 'up', note: '测试备注', updatedAt: T + 2800 },
    },
  };
  const detail = {
    trace,
    spans: [
      {
        spanId: 'agent-1',
        traceId,
        sessionId,
        type: 'agent',
        name: 'Agent',
        status: 'completed',
        startTime: T,
        endTime: T + 2650,
        duration: 2650,
      },
      {
        spanId: 'turn-1',
        traceId,
        parentSpanId: 'agent-1',
        sessionId,
        type: 'turn',
        name: 'Turn 1',
        status: 'completed',
        startTime: T + 10,
        endTime: T + 2600,
        duration: 2590,
        metadata: { turnIndex: 1, stopReason: 'toolUse' },
      },
      {
        spanId: 'llm-1',
        traceId,
        parentSpanId: 'turn-1',
        sessionId,
        type: 'llm',
        name: 'anthropic/claude-sonnet',
        status: 'completed',
        startTime: T + 20,
        endTime: T + 1220,
        duration: 1200,
        output: [{ type: 'text', text: 'Let me read the file.' }],
        metadata: {
          provider: 'anthropic',
          model: 'claude-sonnet',
          api: 'anthropic-messages',
          stopReason: 'toolUse',
          responseId: 'resp-1',
          thinkingLevel: 'high',
          ttftMs: 60,
          decodeMs: 1140,
          textChars: 10,
          thinkingChars: 0,
          toolCalls: 1,
          usage,
          contextSnapshotId: 'snap-1',
          blocks: [{ type: 'text', index: 0, startAt: T + 80, endAt: T + 120, chars: 10 }],
          streaming: false,
        },
        http: {
          requestId: 'req-seed-1',
          provider: 'anthropic',
          model: 'claude-sonnet',
          api: 'anthropic-messages',
          startedAt: T + 15,
          finishedAt: T + 1220,
          capturedVia: 'fetch',
          attempts: [
            {
              request: {
                url: 'https://api.anthropic.com/v1/messages?api_key=%5BREDACTED%5D',
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: '[REDACTED]' },
                body: JSON.stringify({
                  model: 'claude-sonnet',
                  stream: true,
                  messages: [{ role: 'user', content: 'Fix the bug' }],
                }),
                bodyBytes: 90,
                bodyTruncated: false,
                contentType: 'application/json',
                startedAt: T + 15,
              },
              response: {
                status: 200,
                statusText: 'OK',
                headers: { 'content-type': 'text/event-stream', 'x-request-id': 'r-seed' },
                body: [
                  'event: message_start',
                  'data: {"type":"message_start","message":{"id":"msg_seed_1","type":"message","role":"assistant","model":"claude-sonnet","content":[],"stop_reason":null,"usage":{"input_tokens":100,"output_tokens":1,"cache_read_input_tokens":30,"cache_creation_input_tokens":5}}}',
                  '',
                  'event: content_block_start',
                  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
                  '',
                  'event: content_block_delta',
                  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Let me read the file."}}',
                  '',
                  'event: content_block_stop',
                  'data: {"type":"content_block_stop","index":0}',
                  '',
                  'event: message_delta',
                  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":20}}',
                  '',
                  'event: message_stop',
                  'data: {"type":"message_stop"}',
                  '',
                  '',
                ].join('\n'),
                bodyBytes: 112,
                bodyTruncated: false,
                contentType: 'text/event-stream',
                receivedAt: T + 40,
                completedAt: T + 1220,
                durationMs: 1205,
              },
            },
          ],
        },
      },
      {
        spanId: 'ctx-1',
        traceId,
        parentSpanId: 'llm-1',
        sessionId,
        type: 'context',
        name: 'Context Snapshot',
        status: 'completed',
        startTime: T + 20,
        endTime: T + 20,
        duration: 0,
        metadata: {
          snapshotId: 'snap-1',
          captureLevel: 'pre-request',
          source: 'pi-session',
          messageCount: 1,
          toolCount: 1,
          estimatedTokenCount: 120,
          payloadOmitted: false,
        },
      },
      {
        spanId: 'tool-1',
        traceId,
        parentSpanId: 'turn-1',
        sessionId,
        type: 'tool',
        name: 'read',
        status: 'completed',
        startTime: T + 1300,
        endTime: T + 1600,
        duration: 300,
        input: { path: 'a.ts' },
        output: [{ type: 'text', text: 'export const bug = true;' }],
        metadata: {
          toolCallId: 'call_1',
          argsPreview: '{"path":"a.ts"}',
          isError: false,
          timing: 'exact',
          outputChars: 25,
          durationMs: 300,
        },
      },
    ],
    events: [
      { eventId: 'e1', traceId, spanId: 'agent-1', sessionId, sequence: 1, eventType: 'trace.started', timestamp: T, source: 'chat-adapter', payload: { inputPreview: 'Fix the bug' } },
      { eventId: 'e2', traceId, spanId: 'llm-1', parentSpanId: 'turn-1', sessionId, sequence: 2, eventType: 'llm.completed', timestamp: T + 1220, source: 'observability', payload: { model: 'claude-sonnet', durationMs: 1200, stopReason: 'toolUse' } },
      { eventId: 'e3', traceId, spanId: 'tool-1', parentSpanId: 'turn-1', sessionId, sequence: 3, eventType: 'tool.completed', timestamp: T + 1600, source: 'observability', payload: { toolName: 'read', durationMs: 300, isError: false } },
      { eventId: 'e4', traceId, spanId: 'agent-1', sessionId, sequence: 4, eventType: 'trace.completed', timestamp: T + 2650, source: 'observability', payload: { status: 'completed' } },
    ],
    contextSnapshots: [
      {
        snapshotId: 'snap-1',
        traceId,
        spanId: 'ctx-1',
        sessionId,
        timestamp: T + 20,
        provider: 'anthropic',
        model: 'claude-sonnet',
        systemPrompt: 'You are a helpful coding agent.',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Fix the bug' }] }],
        tools: [{ name: 'read', description: 'Read a file' }],
        requestParameters: { provider: 'anthropic', model: 'claude-sonnet' },
        tokenUsage: usage,
        estimatedTokenCount: 120,
        actualTokenCount: 135,
        captureLevel: 'pre-request',
        source: 'pi-session',
        metadata: {
          contextUsage: { tokens: 21764, contextWindow: 128000, percent: 17.003125 },
        },
      },
    ],
    toolExecutions: [
      {
        toolExecutionId: 'te-1',
        traceId,
        spanId: 'tool-1',
        sessionId,
        toolName: 'read',
        input: { path: 'a.ts' },
        output: [{ type: 'text', text: 'export const bug = true;' }],
        status: 'completed',
        startTime: T + 1300,
        endTime: T + 1600,
        duration: 300,
        metadata: { toolCallId: 'call_1', timing: 'exact' },
      },
    ],
    usage: [{ ...usage, usageId: 'u1', traceId, spanId: 'llm-1', sessionId, provider: 'anthropic', model: 'claude-sonnet', timestamp: T + 1220 }],
  };
  const tracesDir = join(profile.userData, 'observability', 'traces');
  mkdirSync(tracesDir, { recursive: true });
  writeFileSync(join(tracesDir, `${traceId}.json`), JSON.stringify(detail));

  const h = await launchApp({ profile });
  try {
    await waitForShell(h.page);
    await waitUntil(
      async () => {
        const s = await mainState(h.page);
        const win = s.windows[0];
        return win && win.workspacePath && win.activeSessionId;
      },
      { label: 'window to learn its workspace and session' },
    );

    // Open Developer Tools.
    await h.page.click('[data-layout-toggle="right"]');
    await h.page.waitForSelector('[data-panel-picker-trigger="right"]');
    await h.page.waitForTimeout(300);
    await h.page.click('[data-panel-picker-trigger="right"]');
    await h.page.waitForSelector('[data-panel-pick="host:devtools"]');
    await h.page.waitForTimeout(400);
    await h.page.click('[data-panel-pick="host:devtools"]');
    await h.page.waitForSelector('[data-panel-tab="host:devtools"][data-state="active"]');

    const panel = h.page.locator('[data-panel-container="host:devtools"]');
    await panel.waitFor({ state: 'visible' });

    // The seeded trace belongs to another session: open 历史 and click it.
    await panel.getByRole('button', { name: '历史' }).click();
    await panel.getByText('E2E Seeded Trace').waitFor({ timeout: 10_000 });
    const historyRowText = await panel.locator('[data-trace-row="seed-trace-1"]').innerText();
    assert.ok(historyRowText.includes('通过'), 'history row shows integrity pass');
    assert.ok(historyRowText.includes('AI 4.5'), 'history row shows AI score');
    assert.ok(historyRowText.includes('👍'), 'history row shows human feedback');
    // Date range filters use the themed picker instead of native date inputs.
    assert.equal(await panel.locator('input[type="date"]').count(), 0, 'no native date inputs');
    const fromPicker = panel.locator('[data-date-picker="from"]');
    const today = new Date();
    const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    assert.ok((await fromPicker.innerText()).includes('开始日期'));
    await fromPicker.locator('button').first().click();
    const datePopover = h.page.locator('[data-date-picker-popover]');
    await datePopover.waitFor({ state: 'visible' });
    await datePopover.getByRole('button', { name: '今天' }).click();
    await waitUntil(async () => (await fromPicker.innerText()).includes(todayIso), {
      label: 'date picker to apply today',
    });
    await panel.getByText('E2E Seeded Trace').waitFor({ timeout: 10_000 });
    await fromPicker.locator('button[title="清除日期"]').click();
    await waitUntil(async () => (await fromPicker.innerText()).includes('开始日期'), {
      label: 'date picker clear button to reset',
    });
    await panel.getByText('E2E Seeded Trace').click();

    // Trajectory view: timeline, list rows, bottom bar.
    await panel.getByText('执行时间轴').waitFor({ timeout: 10_000 });
    const assessment = panel.locator('[data-trace-assessment]');
    await assessment.waitFor({ timeout: 10_000 });
    const assessmentText = await assessment.innerText();
    assert.ok(assessmentText.includes('链路自检通过'));
    assert.ok(assessmentText.includes('AI 评估 4.5/5'));
    assert.ok(assessmentText.includes('重新评估'));
    assert.equal(await assessment.getByPlaceholder('人工备注…').inputValue(), '测试备注');
    // Human feedback toggles via IPC and comes back through the trace-updated push.
    await assessment.getByTitle('人工评价：没帮助').click();
    await waitUntil(
      async () => (await assessment.getByTitle('取消“没帮助”评价').getAttribute('aria-pressed')) === 'true',
      { label: 'down-vote feedback to apply' },
    );
    await assessment.getByTitle('人工评价：有帮助').click();
    await waitUntil(
      async () => (await assessment.getByTitle('取消“有帮助”评价').getAttribute('aria-pressed')) === 'true',
      { label: 'up-vote feedback to apply' },
    );
    // Editing the human note persists through IPC; clearing and re-applying the vote keeps it.
    const noteInput = assessment.getByPlaceholder('人工备注…');
    await noteInput.fill('复核后更新的备注');
    await assessment.getByRole('button', { name: '保存备注' }).click();
    await waitUntil(async () => assessment.getByRole('button', { name: '保存备注' }).isDisabled(), {
      label: 'note save round-trip',
    });
    await assessment.getByTitle('取消“有帮助”评价').click();
    await waitUntil(
      async () => (await assessment.getByTitle('人工评价：有帮助').getAttribute('aria-pressed')) === 'false',
      { label: 'up-vote feedback to clear' },
    );
    await assessment.getByTitle('人工评价：有帮助').click();
    await waitUntil(
      async () => (await assessment.getByTitle('取消“有帮助”评价').getAttribute('aria-pressed')) === 'true',
      { label: 'up-vote feedback to re-apply' },
    );
    await assessment.getByRole('button', { name: /AI 评估 4\.5\/5/ }).click();
    assert.ok((await assessment.innerText()).includes('测试评估：回答完整'));
    await assessment.getByRole('button', { name: /AI 评估 4\.5\/5/ }).click();
    await panel.getByText('LLM 浅色段 = TTFT').waitFor();
    await panel.getByText('anthropic/claude-sonnet').first().waitFor();
    await panel.getByText('Context Snapshot').first().waitFor();
    await panel.getByText('Turn 1').first().waitFor();
    await panel.getByText('当前 Turn').waitFor();

    // Select the LLM row: detail panel opens with usage and context snapshot.
    await panel.locator('[data-trajectory-row][data-span-id="llm-1"]').click();
    await panel.getByText('请求上下文快照（pre-request）').waitFor({ timeout: 10_000 });
    await panel.getByText('Token 用量与成本').waitFor();
    await panel.getByText('17.0%').first().waitFor({ timeout: 5_000 });
    assert.equal(await panel.getByText('1700.3%').count(), 0, 'SDK percent (0–100) is not multiplied again');
    await panel.getByText('You are a helpful coding agent.').waitFor({ state: 'attached', timeout: 5_000 }).catch(async () => {
      // system prompt is inside a collapsed <details>; its text node still exists in the DOM
      const text = await panel.innerText();
      assert.ok(text.includes('系统提示词'), 'context viewer rendered');
    });

    // Close detail: panel disappears and the list gets full width.
    await panel.getByTitle('关闭详情面板').click();
    await panel.getByText('请求上下文快照（pre-request）').waitFor({ state: 'detached' }).catch(() => undefined);
    assert.equal(await panel.getByText('请求上下文快照（pre-request）').count(), 0, 'detail panel is unmounted after close');

    // Graph view renders the seeded spans.
    await panel.getByRole('button', { name: '图谱' }).click();
    const graphSvg = panel.locator('svg[data-trajectory-graph]');
    await graphSvg.waitFor({ timeout: 10_000 });
    assert.equal(await graphSvg.locator('g[data-graph-node]').count(), 5, 'graph renders all seeded spans');
    await graphSvg.locator('g[data-graph-node="llm-1"]').click();
    await panel.getByText('请求上下文快照（pre-request）').waitFor({ timeout: 10_000 });

    // Replay controls: pause / resume / single-step / end restart.
    await panel.getByRole('button', { name: '列表' }).click();
    await panel.getByRole('button', { name: '回放' }).click();
    const clock = panel.locator('[data-replay-clock]');
    await clock.waitFor({ timeout: 5_000 });
    const initialClock = await clock.innerText();
    await h.page.waitForTimeout(300);
    const runningClock = await clock.innerText();
    assert.notEqual(runningClock, initialClock, 'playback advances the clock');

    // Closing the detail panel during replay keeps it closed while playback continues.
    await panel.getByTitle('关闭详情面板').waitFor({ timeout: 5_000 });
    await panel.getByTitle('关闭详情面板').click();
    await waitUntil(async () => (await panel.getByTitle('关闭详情面板').count()) === 0, {
      label: 'detail panel to close during replay',
    });
    const closedClock = await clock.innerText();
    await h.page.waitForTimeout(350);
    assert.notEqual(await clock.innerText(), closedClock, 'playback continues with detail closed');
    assert.equal(
      await panel.getByTitle('关闭详情面板').count(),
      0,
      'closed detail panel is not reopened by replay auto-selection',
    );

    await panel.getByTitle('暂停回放').click();
    const pausedClock = await clock.innerText();
    await h.page.waitForTimeout(400);
    assert.equal(await clock.innerText(), pausedClock, 'pause stops the clock');

    // Clicking a record while paused opens the detail without moving the clock.
    await panel.locator('[data-trajectory-row][data-span-id="llm-1"]').click();
    await panel.getByTitle('关闭详情面板').waitFor({ timeout: 5_000 });
    await panel.getByText('Token 用量与成本').waitFor();
    assert.equal(await clock.innerText(), pausedClock, 'selecting a record while paused keeps the clock');
    await panel.getByTitle('关闭详情面板').click();
    await waitUntil(async () => (await panel.getByTitle('关闭详情面板').count()) === 0, {
      label: 'detail panel to close again',
    });

    await panel.getByTitle('继续播放回放').click();
    await h.page.waitForTimeout(300);
    const resumedClock = await clock.innerText();
    assert.notEqual(resumedClock, pausedClock, 'resume continues the clock');

    await panel.getByTitle('单步前进到下一个轨迹记录').click();
    const steppedClock = await clock.innerText();
    assert.notEqual(steppedClock, resumedClock, 'step jumps to the next trajectory record');

    await panel.locator('select[title="回放倍速"]').selectOption('4');
    await panel.getByTitle('继续播放回放').click();
    await waitUntil(async () => (await clock.innerText()) === '+2.65s', {
      timeout: 6_000,
      interval: 50,
      label: 'replay to reach the end',
    });
    await panel.getByTitle('从头重新播放').click();
    await h.page.waitForTimeout(120);
    assert.notEqual(await clock.innerText(), '+2.65s', 'play at end restarts from the beginning');
    await panel.getByTitle('退出回放模式').click();

    // 概览: real aggregate from the seeded trace.
    await panel.getByRole('button', { name: '概览' }).click();
    await panel.getByText('运行概览（全部会话）').waitFor({ timeout: 10_000 });
    const overviewText = await panel.innerText();
    assert.ok(overviewText.toLowerCase().includes('trace 总数'));
    assert.ok(overviewText.includes('anthropic/claude-sonnet'));
    assert.ok(overviewText.includes('链路自检'));
    assert.ok(overviewText.includes('1 通过'));
    assert.ok(overviewText.includes('4.5/5'));
    assert.ok(overviewText.includes('👍 1'));

    // 事件: seeded normalized events, clicking a row shows its payload.
    await panel.getByRole('button', { name: '事件' }).click();
    await panel.getByText('共 4 条').waitFor({ timeout: 10_000 });
    await panel.getByText('Trace 开始').first().click();
    await panel.getByText('Payload').waitFor();
    // Events keep the raw payload locally and offer an explicit locate action.
    await panel.getByTitle('在轨迹中定位对应记录').click();
    await panel.getByText('执行时间轴').waitFor({ timeout: 10_000 });

    // 工具: stats + click a call jumps to the matching tool span in Trajectory.
    await panel.getByRole('button', { name: '工具' }).click();
    await panel.getByText('工具统计').waitFor({ timeout: 10_000 });
    await panel.getByPlaceholder('按工具名搜索…').fill('read');
    await panel.locator('[data-tool-call="tool-1"]').first().click();
    await panel.getByText('执行时间轴').waitFor({ timeout: 10_000 });
    await panel.getByText('输入参数').waitFor({ timeout: 10_000 });
    assert.ok((await panel.innerText()).includes('a.ts'));
    // Returning preserves the tool search filter.
    await panel.getByRole('button', { name: '工具' }).click();
    await panel.getByText('工具统计').waitFor({ timeout: 10_000 });
    assert.equal(await panel.getByPlaceholder('按工具名搜索…').inputValue(), 'read');

    // 模型: stats + recent calls.
    await panel.getByRole('button', { name: '模型' }).click();
    await panel.getByText('模型统计').waitFor({ timeout: 10_000 });
    await panel.getByPlaceholder('按 provider / model 搜索…').fill('claude');
    const llmText = await panel.innerText();
    assert.ok(llmText.includes('anthropic/claude-sonnet'));
    assert.ok(llmText.includes('60ms'), 'average TTFT from the seeded span is shown');
    assert.ok(llmText.includes('HTTP 200'), 'HTTP status shown in the call list');

    // Clicking a model call jumps directly to the corresponding record in Trajectory.
    await panel.locator('[data-llm-call="llm-1"]').click();
    await panel.getByText('执行时间轴').waitFor({ timeout: 10_000 });
    await panel.getByText('Token 用量与成本').waitFor({ timeout: 10_000 });
    await panel.getByText('请求上下文快照（pre-request）').waitFor({ timeout: 10_000 });
    await panel.getByText('流式内容块（1）').waitFor({ state: 'attached' });
    await panel.locator('[data-http-capture]').waitFor({ timeout: 10_000 });
    // Raw HTTP is collapsed by default at the bottom of the detail panel.
    await panel.locator('[data-http-capture] > summary').click();
    const llmDetailText = await panel.innerText();
    for (const needle of [
      'anthropic-messages',
      'resp-1',
      'toolUse',
      'Let me read the file.',
      '原始 HTTP 请求 / 响应',
      'api.anthropic.com',
    ]) {
      assert.ok(llmDetailText.includes(needle), `LLM detail shows ${needle}`);
    }
    // Basic call info stays visible at the top of the raw HTTP section.
    const basicInfoText = await panel.locator('[data-http-basic-info]').innerText();
    for (const needle of ['完成', 'HTTP 200', 'anthropic/claude-sonnet', 'resp-1', 'toolUse', 'anthropic-messages']) {
      assert.ok(basicInfoText.includes(needle), `HTTP basic info shows ${needle}`);
    }
    // Postman-style HTTP sections: headers + body, all collapsed by default.
    const httpSection = (name) => panel.locator(`[data-http-section="${name}"]`);
    const httpToggle = (name) => httpSection(name).locator('button[aria-expanded]').first();
    for (const name of ['request-headers', 'request-body', 'response-headers', 'response-body']) {
      assert.equal(await httpToggle(name).getAttribute('aria-expanded'), 'false', `${name} is collapsed by default`);
    }
    assert.ok(
      !(await httpSection('request-body').innerText()).includes('Fix the bug'),
      'request body is hidden while collapsed',
    );
    await httpToggle('request-headers').click();
    const reqHeadersText = await httpSection('request-headers').innerText();
    assert.ok(reqHeadersText.includes('content-type'), 'request headers are listed');
    assert.ok(reqHeadersText.includes('application/json'), 'request header values are listed');
    assert.ok(reqHeadersText.includes('[REDACTED]'), 'sensitive request headers stay redacted');
    await httpToggle('request-body').click();
    const reqBodyText = await httpSection('request-body').innerText();
    assert.ok(reqBodyText.includes('Fix the bug'), 'request body is shown when expanded');
    assert.ok(reqBodyText.includes('"model": "claude-sonnet"'), 'request body is pretty-printed by default');
    assert.ok(
      (await panel.locator('[data-http-attempt="1"] button[title*="cURL"]').count()) > 0,
      'copy-as-cURL action is available',
    );
    await httpToggle('response-headers').click();
    const resHeadersText = await httpSection('response-headers').innerText();
    assert.ok(resHeadersText.includes('x-request-id'), 'response headers are listed');
    assert.ok(resHeadersText.includes('r-seed'), 'response header values are listed');
    await httpToggle('response-body').click();
    const resBodyText = await httpSection('response-body').innerText();
    // SSE response defaults to the merged complete (non-streaming) response.
    assert.ok(resBodyText.includes('已把 6 个 SSE 分片合并为完整响应'), 'SSE response is merged into one complete response');
    assert.ok(resBodyText.includes('"id": "msg_seed_1"'), 'merged response keeps the message id');
    assert.ok(resBodyText.includes('"text": "Let me read the file."'), 'merged response assembles streamed text');
    assert.ok(resBodyText.includes('"stop_reason": "tool_use"'), 'merged response includes the stop reason');
    assert.ok(resBodyText.includes('"output_tokens": 20'), 'merged response includes final usage');
    await httpSection('response-body').getByRole('button', { name: 'SSE', exact: true }).click();
    const sseBodyText = await httpSection('response-body').innerText();
    assert.ok(sseBodyText.includes('event: message_start'), 'SSE chunks view is still available');
    assert.ok(sseBodyText.includes('"type": "message_start"'), 'SSE data chunks are pretty-printed');
    await httpSection('response-body').getByRole('button', { name: 'Raw' }).click();
    assert.ok((await httpSection('response-body').innerText()).includes('data: {"type":"message_start",'), 'Raw toggle shows original SSE');
    // Detail pane can be widened by dragging its left divider (and reset via double-click).
    const resizeHandle = panel.locator('[data-detail-resize]');
    const detailPane = panel.locator('[data-detail-panel]');
    const paneBefore = await detailPane.boundingBox();
    const handleBox = await resizeHandle.boundingBox();
    await h.page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await h.page.mouse.down();
    await h.page.mouse.move(handleBox.x - 100, handleBox.y + handleBox.height / 2, { steps: 5 });
    await h.page.mouse.up();
    const paneAfter = await detailPane.boundingBox();
    assert.ok(paneAfter.width > paneBefore.width + 40, 'detail pane widens when dragging its divider left');
    await resizeHandle.dblclick();
    const paneReset = await detailPane.boundingBox();
    assert.ok(Math.abs(paneReset.width - paneBefore.width) < 4, 'double-click resets the detail pane width');
    // Returning preserves the model tab search filter.
    await panel.getByRole('button', { name: '模型' }).click();
    await panel.getByText('模型统计').waitFor({ timeout: 10_000 });
    assert.equal(await panel.getByPlaceholder('按 provider / model 搜索…').inputValue(), 'claude');

    // 设置: renders switches and clear-data control.
    await panel.getByRole('button', { name: '设置' }).click();
    await panel.getByText('启用采集').waitFor({ timeout: 10_000 });
    await panel.getByText('清理全部监控数据…').waitFor();
    assert.deepEqual(h.pageErrors, []);
  } finally {
    await h.close();
  }
});


/** Minimal persisted trace for UI/E2E checks (shapes match ObservabilityTraceDetail). */
function seedTraceDetail({ traceId, sessionId, title, start, model, provider = 'test', prompt }) {
  const duration = 2000;
  const usage = {
    inputTokens: 50,
    outputTokens: 10,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
    totalTokens: 65,
    estimatedCost: 0.001,
    currency: 'USD',
    usageSource: 'catalog-estimate',
  };
  const trace = {
    traceId,
    sessionId,
    title,
    input: prompt,
    output: [{ type: 'text', text: `answer: ${title}` }],
    status: 'completed',
    startTime: start,
    endTime: start + duration,
    duration,
    model,
    provider,
    totalInputTokens: 50,
    totalOutputTokens: 10,
    totalCacheReadTokens: 5,
    totalCacheWriteTokens: 0,
    totalTokens: 65,
    totalCost: 0.001,
    costSource: 'catalog-estimate',
    errorCount: 0,
    llmCalls: 1,
    toolCalls: 0,
    metadata: { cwd: '/work' },
  };
  const snapId = `snap-${traceId}`;
  return {
    trace,
    spans: [
      { spanId: `agent-${traceId}`, traceId, sessionId, type: 'agent', name: 'Agent', status: 'completed', startTime: start, endTime: start + duration, duration },
      { spanId: `turn-${traceId}`, traceId, parentSpanId: `agent-${traceId}`, sessionId, type: 'turn', name: 'Turn 1', status: 'completed', startTime: start + 10, endTime: start + 1900, duration: 1890, metadata: { turnIndex: 1, stopReason: 'stop' } },
      { spanId: `llm-${traceId}`, traceId, parentSpanId: `turn-${traceId}`, sessionId, type: 'llm', name: `${provider}/${model}`, status: 'completed', startTime: start + 20, endTime: start + 1220, duration: 1200, output: [{ type: 'text', text: `answer: ${title}` }], metadata: { provider, model, api: 'api', stopReason: 'stop', ttftMs: 60, decodeMs: 1140, textChars: 10, thinkingChars: 0, toolCalls: 0, usage, contextSnapshotId: snapId, streaming: false } },
      { spanId: `ctx-${traceId}`, traceId, parentSpanId: `llm-${traceId}`, sessionId, type: 'context', name: 'Context Snapshot', status: 'completed', startTime: start + 20, endTime: start + 20, duration: 0, metadata: { snapshotId: snapId, captureLevel: 'pre-request', source: 'pi-session', messageCount: 1, toolCount: 0, estimatedTokenCount: 50, payloadOmitted: false } },
    ],
    events: [
      { eventId: `ev-start-${traceId}`, traceId, spanId: `agent-${traceId}`, sessionId, sequence: 1, eventType: 'trace.started', timestamp: start, source: 'chat-adapter', payload: { inputPreview: prompt } },
      { eventId: `ev-user-${traceId}`, traceId, parentSpanId: `turn-${traceId}`, sessionId, sequence: 2, eventType: 'context.changed', timestamp: start + 5, source: 'observability', payload: { change: 'user_message', role: 'user', preview: prompt, chars: prompt.length } },
      { eventId: `ev-llm-${traceId}`, traceId, spanId: `llm-${traceId}`, parentSpanId: `turn-${traceId}`, sessionId, sequence: 3, eventType: 'llm.completed', timestamp: start + 1220, source: 'observability', payload: { provider, model, durationMs: 1200, stopReason: 'stop' } },
      { eventId: `ev-end-${traceId}`, traceId, spanId: `agent-${traceId}`, sessionId, sequence: 4, eventType: 'trace.completed', timestamp: start + duration, source: 'observability', payload: { status: 'completed' } },
    ],
    contextSnapshots: [
      { snapshotId: snapId, traceId, spanId: `ctx-${traceId}`, sessionId, timestamp: start + 20, provider, model, systemPrompt: 'You are a helpful coding agent.', messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], tools: [], requestParameters: { provider, model }, tokenUsage: usage, estimatedTokenCount: 50, actualTokenCount: 55, captureLevel: 'pre-request', source: 'pi-session', metadata: {} },
    ],
    toolExecutions: [],
    usage: [{ ...usage, usageId: `usage-${traceId}`, traceId, spanId: `llm-${traceId}`, sessionId, provider, model, timestamp: start + 1220 }],
  };
}

test('developer tools defaults to the session-wide trajectory and supports per-trace focus', { timeout: 120_000 }, async () => {
  const profile = createProfile();
  // First launch: discover the active session id, then persist two runs for it.
  const first = await launchApp({ profile });
  let sessionId;
  try {
    await waitForShell(first.page);
    sessionId = await waitUntil(
      async () => {
        const s = await mainState(first.page);
        return s.windows[0]?.activeSessionId ?? null;
      },
      { label: 'window to learn its session' },
    );
  } finally {
    await first.close();
  }

  const now = Date.now();
  const tracesDir = join(profile.userData, 'observability', 'traces');
  mkdirSync(tracesDir, { recursive: true });
  const t1 = now - 3_600_000;
  const t2 = now - 60_000;
  writeFileSync(
    join(tracesDir, 'sess-run-1.json'),
    JSON.stringify(
      seedTraceDetail({ traceId: 'sess-run-1', sessionId, title: 'First prompt', start: t1, model: 'claude-sonnet', provider: 'anthropic', prompt: 'First prompt' }),
    ),
  );
  writeFileSync(
    join(tracesDir, 'sess-run-2.json'),
    JSON.stringify(
      seedTraceDetail({ traceId: 'sess-run-2', sessionId, title: 'Second prompt', start: t2, model: 'gpt-4o', provider: 'openai', prompt: 'Second prompt' }),
    ),
  );

  const h = await launchApp({ profile });
  try {
    await waitForShell(h.page);
    await waitUntil(
      async () => {
        const s = await mainState(h.page);
        const win = s.windows[0];
        return win && win.activeSessionId === sessionId;
      },
      { label: 'window to restore the same session' },
    );

    await h.page.click('[data-layout-toggle="right"]');
    await h.page.waitForSelector('[data-panel-picker-trigger="right"]');
    await h.page.waitForTimeout(300);
    await h.page.click('[data-panel-picker-trigger="right"]');
    await h.page.waitForSelector('[data-panel-pick="host:devtools"]');
    await h.page.waitForTimeout(400);
    await h.page.click('[data-panel-pick="host:devtools"]');
    await h.page.waitForSelector('[data-panel-tab="host:devtools"][data-state="active"]');

    const panel = h.page.locator('[data-panel-container="host:devtools"]');
    await panel.waitFor({ state: 'visible' });

    // Default = 全部（当前会话）, both runs merged into one trajectory.
    await panel.getByText('全部 · 2 次运行').waitFor({ timeout: 10_000 });
    const sessionAssessment = panel.locator('[data-trace-assessment]');
    await sessionAssessment.waitFor({ timeout: 10_000 });
    const sessionAssessmentText = await sessionAssessment.innerText();
    assert.ok(sessionAssessmentText.includes('链路自检：2 项警告'), 'session view aggregates integrity across runs');
    assert.ok(!sessionAssessmentText.includes('尚未执行'));
    assert.ok(
      sessionAssessmentText.includes('AI 评估 / 人工反馈请切换到单条 Trace 使用'),
      'session view points evaluation/feedback to a single trace',
    );
    const selector = panel.locator('select[title="查看当前会话全部运行，或聚焦其中某一条 Trace"]');
    assert.equal(await selector.inputValue(), '__all__');
    assert.match(await selector.locator('option').first().innerText(), /全部（当前会话 · 2 次运行）/);
    await panel.getByText('多模型').waitFor();
    await panel.getByText('运行').first().waitFor();
    const followToggle = panel.getByRole('button', { name: '跟随最新' });
    assert.match(
      await followToggle.getAttribute('class'),
      /border-primary/,
      'follow-latest is active by default in session view',
    );
    await followToggle.click();
    await panel.getByRole('button', { name: '回到最新' }).waitFor({ timeout: 5_000 });
    assert.doesNotMatch(
      await panel.getByRole('button', { name: '回到最新' }).getAttribute('class'),
      /border-primary/,
      'clicking the active follow button pauses following',
    );
    await panel.getByRole('button', { name: '回到最新' }).click();
    await panel.getByRole('button', { name: '跟随最新' }).waitFor({ timeout: 5_000 });
    assert.match(
      await panel.getByRole('button', { name: '跟随最新' }).getAttribute('class'),
      /border-primary/,
      'clicking again resumes following',
    );

    const traceRows = panel.locator('[data-trajectory-row][data-row-kind="trace"]');
    await waitUntil(async () => (await traceRows.count()) === 2, { label: 'two trace headers' });
    await traceRows.nth(0).getByText(/轮次 #1 · First prompt/).waitFor({ timeout: 10_000 });
    await traceRows.nth(1).getByText(/轮次 #2 · Second prompt/).waitFor({ timeout: 10_000 });
    await panel.locator('[data-trajectory-row][data-span-id="llm-sess-run-1"]').waitFor({ state: 'attached' });
    await panel.locator('[data-trajectory-row][data-span-id="llm-sess-run-2"]').waitFor({ state: 'attached' });

    // Searching a run title keeps that run's subtree visible.
    const searchInput = panel.getByPlaceholder('搜索事件…');
    await searchInput.fill('First prompt');
    await panel.locator('[data-trajectory-row][data-span-id="llm-sess-run-1"]').waitFor({ state: 'attached' });
    await waitUntil(
      async () => (await panel.locator('[data-trajectory-row][data-span-id="llm-sess-run-2"]').count()) === 0,
      { label: 'search to hide the other run' },
    );
    await searchInput.fill('');
    await panel.locator('[data-trajectory-row][data-span-id="llm-sess-run-2"]').waitFor({ state: 'attached' });

    // The 用户轮次 type filter shows run headers only (no span rows).
    const typeSelect = panel.locator('select[title="按记录类型筛选"]');
    await typeSelect.selectOption('trace');
    await waitUntil(
      async () => (await panel.locator('[data-trajectory-row]').count()) === 2,
      { label: 'type filter to show only run headers' },
    );
    assert.equal(await panel.locator('[data-trajectory-row][data-row-kind="trace"]').count(), 2);
    assert.equal(await panel.locator('[data-trajectory-row][data-span-id]').count(), 0);
    await typeSelect.selectOption('all');
    await panel.locator('[data-trajectory-row][data-span-id="llm-sess-run-2"]').waitFor({ state: 'attached' });

    // Cross-run gaps are compressed by default; switch to actual time and back.
    await panel.getByText('轮次间空档已压缩').waitFor();
    await panel.getByRole('button', { name: '实际时间' }).click();
    await panel.getByText('轮次间空档已压缩').waitFor({ state: 'detached' });
    await panel.getByRole('button', { name: '压缩空档' }).click();
    await panel.getByText('轮次间空档已压缩').waitFor();

    // Collapsing a run hides its subtree, expanding restores it.
    await traceRows.nth(0).click();
    await waitUntil(
      async () => (await panel.locator('[data-trajectory-row][data-span-id="llm-sess-run-1"]').count()) === 0,
      { label: 'first run subtree to collapse' },
    );
    await panel.locator('[data-trajectory-row][data-trace-id="sess-run-1"]').click();
    await panel.locator('[data-trajectory-row][data-span-id="llm-sess-run-1"]').waitFor({ state: 'attached' });

    // Focus one run via the selector: no trace headers, only that run's spans.
    await selector.selectOption('sess-run-2');
    await panel.locator('[data-trajectory-row][data-span-id="llm-sess-run-2"]').waitFor({ state: 'attached' });
    await waitUntil(
      async () => (await panel.locator('[data-trajectory-row][data-span-id="llm-sess-run-1"]').count()) === 0,
      { label: 'single-trace view to exclude run 1' },
    );
    assert.equal(await panel.locator('[data-trajectory-row][data-row-kind="trace"]').count(), 0);

    // Single-trace focus exposes 「回到全部」, which returns to the session-wide view.
    await panel.getByRole('button', { name: '回到全部' }).click();
    await panel.getByText('全部 · 2 次运行').waitFor({ timeout: 10_000 });
    assert.equal(await selector.inputValue(), '__all__');
    await waitUntil(async () => (await panel.locator('[data-trajectory-row][data-row-kind="trace"]').count()) === 2, {
      label: 'trace headers to return',
    });
    assert.match(
      await panel.getByRole('button', { name: '跟随最新' }).getAttribute('class'),
      /border-primary/,
      'follow-latest stays active after returning to the session view',
    );

    // Replay in session view skips the one-hour idle gap instead of playing it.
    await panel.getByRole('button', { name: '回放' }).click();
    await panel.locator('select[title="回放倍速"]').selectOption('4');
    const clock = panel.locator('[data-replay-clock]');
    await waitUntil(
      async () => /\+59\.0m|\+59\.\dm/.test((await clock.innerText()) ?? ''),
      { timeout: 8_000, interval: 50, label: 'replay to skip the idle gap to the second run' },
    );
    await panel.getByTitle('退出回放模式').click();
    assert.deepEqual(h.pageErrors, []);
  } finally {
    await h.close();
  }
});

/** Visible native panes in the shell DOM, with their rects and frozen state. */
async function nativePaneState(page) {
  return page.evaluate(() => {
    const panes = [];
    for (const el of document.querySelectorAll('[data-live-slot]')) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      panes.push({
        id: el.dataset.liveSlot,
        rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
        frozen: el.querySelectorAll('img').length > 0,
      });
    }
    return panes;
  });
}

/** Which panes a viewport rect overlaps, with the layer's 8px slop. */
function overlappedPaneIds(box, panes, margin = 8) {
  const left = box.x - margin;
  const top = box.y - margin;
  const right = box.x + box.width + margin;
  const bottom = box.y + box.height + margin;
  return panes
    .filter((p) => left < p.rect.right && right > p.rect.left && top < p.rect.bottom && bottom > p.rect.top)
    .map((p) => p.id)
    .sort();
}

test('floating layers freeze only the native panes they overlap', { timeout: 120_000 }, async () => {
  const h = await launchApp();
  try {
    await waitForShell(h.page);
    await h.page.waitForTimeout(500);

    // Two native panels so a split gives each column one.
    await openProbePanel(h.page);
    await h.page.locator('[data-live-slot]').first().waitFor({ state: 'visible' });

    await h.page.click('[data-panel-picker-trigger="right"]');
    await h.page.waitForSelector('[data-panel-picker="right"]:not(.opacity-0)');
    await h.page.waitForTimeout(400);
    await h.page.click('[data-panel-pick$=":doc"]');
    await h.page.waitForSelector('[data-panel-tab^="plugin:pi.e2e-fixture:doc"][data-state="active"]');

    // Split the doc tab to the right: probe stays left, doc moves right.
    await h.page.locator('[data-panel-tab^="plugin:pi.e2e-fixture:doc"]').click({ button: 'right' });
    await h.page.waitForSelector('[data-tab-menu]:not(.opacity-0)');
    await h.page.locator('[data-tab-menu] [role="menuitem"]').last().click();
    await waitUntil(async () => (await nativePaneState(h.page)).length === 2, {
      label: 'two visible native panes after split',
    });
    await h.page.waitForTimeout(200);

    const assertFrozenMatchesGeometry = async (selector, label) => {
      const box = await h.page.locator(selector).boundingBox();
      assert.ok(box, `${label} has a box`);
      return waitUntil(
        async () => {
          const panes = await nativePaneState(h.page);
          const expected = overlappedPaneIds(box, panes);
          const frozen = panes
            .filter((p) => p.frozen)
            .map((p) => p.id)
            .sort();
          return JSON.stringify(expected) === JSON.stringify(frozen) ? { panes, expected, frozen } : null;
        },
        { label: `${label} to freeze exactly the panes it covers` },
      );
    };
    const assertNothingFrozen = async (label) => {
      await waitUntil(async () => (await nativePaneState(h.page)).every((p) => !p.frozen), {
        label: `${label} to clear the freeze`,
      });
    };

    // 1. Tab context menu in the left column: its 160px menu stays inside the
    //    left column, so the right column's pane must not be snapshotted.
    await h.page.locator(`[data-panel-tab="${PROBE_PANEL}"]`).click({ button: 'right' });
    await h.page.waitForSelector('[data-tab-menu]:not(.opacity-0)');
    // The menu was mounted hidden while it measured; keyboard focus must have
    // landed on it all the same.
    assert.equal(
      await h.page.evaluate(() => !!document.activeElement?.closest('[data-tab-menu]')),
      true,
      'menu takes keyboard focus while it was measuring',
    );
    const menu = await assertFrozenMatchesGeometry('[data-tab-menu]', 'tab menu');
    assert.equal(menu.expected.length, 1, 'left-column menu covers only its own column');
    assert.equal(menu.expected[0], 'pi.e2e-fixture:probe');
    assert.ok(
      !menu.frozen.some((id) => id.startsWith('pi.e2e-fixture:doc')),
      'the sibling column pane stays live',
    );

    await h.page.keyboard.press('Escape');
    await h.page.waitForSelector('[data-tab-menu]', { state: 'detached' });
    await assertNothingFrozen('closing the tab menu');

    // 2. The left group's `+` picker is 320px wide and crosses the splitter,
    //    so it freezes both panes — exactly the ones its rect overlaps.
    await h.page.locator('[data-group-add]').first().click();
    await h.page.waitForSelector('[data-panel-picker="right"]:not(.opacity-0)');
    // Same for the picker's search box: it must be focused even though it
    // mounted hidden for the measurement.
    assert.equal(
      await h.page.evaluate(() => {
        const el = document.activeElement;
        return el?.tagName === 'INPUT' && !!el.closest('[data-plugin-picker]');
      }),
      true,
      'search input has focus once the picker is revealed',
    );
    const picker = await assertFrozenMatchesGeometry('[data-panel-picker="right"]', 'group picker');
    assert.equal(picker.expected.length, 2);
    assert.ok(picker.expected.includes('pi.e2e-fixture:probe'));
    assert.ok(picker.expected.some((id) => id.startsWith('pi.e2e-fixture:doc:')), 'multi-instance doc pane frozen');

    await h.page.keyboard.press('Escape');
    await h.page.waitForSelector('[data-panel-picker="right"]', { state: 'detached' });
    await assertNothingFrozen('closing the group picker');

    assert.deepEqual(h.pageErrors, []);
  } finally {
    await h.close();
  }
});
