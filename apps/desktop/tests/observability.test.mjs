/**
 * Agent Developer Tools / Observability engine tests.
 *
 * These drive the real TraceManager through the same event boundary the pi
 * AgentSession uses (prompt submission + AgentSession events) and assert the
 * persisted/queryable result: spans, events, context snapshots, usage, cost
 * source, persistence, recovery, failures, concurrency and privacy settings.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { ObservabilityService } from '@main/observability/service';
import { computeContextDiff, ObservabilityStore } from '@main/observability/store';
import { normalizeUsage } from '@main/observability/trace-manager';
import { redactText, redactValue } from '@main/observability/redact';
import { sanitizeValue, previewText } from '@main/observability/sanitize';
import { estimateTokens, estimateContentOutput } from '@main/observability/tokens';
import { createModelHttpCaptureRecorder } from '../../../packages/sdk-wrapper/src/utils/http-capture.ts';
import { checkTraceIntegrity, usageTotalFromResponseBody } from '@main/observability/integrity';
import { buildEvaluationPrompt, extractTraceInputText, parseEvaluationResponse } from '@main/observability/evaluation';
import { bindRuntimeHttpCapture } from '../../../packages/sdk-wrapper/src/adapters/chat.ts';
import { mergeSseResponse } from '../../../packages/ui/src/components/devtools/sse-response.ts';

const SESSION = '/tmp/piwork-test-session.jsonl';
const BASE = Date.now() - 60_000;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'piwork-observability-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return dir;
}

function snapshot(overrides = {}) {
  return {
    provider: 'anthropic',
    model: 'claude-sonnet',
    api: 'anthropic-messages',
    thinkingLevel: 'high',
    systemPrompt: 'You are a careful coding agent.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Fix the bug' }] }],
    tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object' } }],
    requestParameters: {
      provider: 'anthropic',
      model: 'claude-sonnet',
      api: 'anthropic-messages',
      thinkingLevel: 'high',
      activeTools: ['read'],
    },
    modelCost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextUsage: { tokens: 120, contextWindow: 200000, percent: 0.06 },
    estimatedTokenCount: 120,
    sessionFile: SESSION,
    ...overrides,
  };
}

function emit(service, sessionId, event, timestamp, snap) {
  service.sessionEvent({
    sessionKey: sessionId,
    piSessionId: 'pi-session-1',
    cwd: '/work',
    sessionFile: sessionId,
    event,
    timestamp,
    snapshot: snap,
  });
}

/** A complete two-turn run with one tool call, ending with a settled agent. */
function runHappyPath(service, t0 = BASE, sessionId = SESSION) {
  service.promptSubmitted({
    sessionKey: sessionId,
    piSessionId: 'pi-session-1',
    cwd: '/work',
    sessionFile: sessionId,
    kind: 'prompt',
    content: 'Fix the bug',
    imageCount: 0,
    timestamp: t0,
  });
  emit(service, sessionId, { type: 'agent_start' }, t0 + 10);
  emit(service, sessionId, { type: 'turn_start' }, t0 + 20);
  emit(
    service,
    sessionId,
    { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'Fix the bug' }], timestamp: t0 + 25 } },
    t0 + 25,
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_start',
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet',
        api: 'anthropic-messages',
        thinkingLevel: 'high',
        timestamp: t0 + 30,
      },
    },
    t0 + 30,
    snapshot(),
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_start',
        contentIndex: 0,
        partial: {},
      },
      message: { role: 'assistant' },
    },
    t0 + 60,
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: 'Let me read the file.',
        partial: {},
      },
      message: { role: 'assistant' },
    },
    t0 + 90,
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex: 0,
        delta: 'STREAMING_DELTA_ONLY_MARKER',
        partial: {},
      },
      message: { role: 'assistant' },
    },
    t0 + 95,
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_start',
        contentIndex: 1,
        partial: {},
      },
      message: { role: 'assistant' },
    },
    t0 + 100,
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_delta',
        contentIndex: 1,
        delta: '{"path":"a.ts"}',
        partial: {},
      },
      message: { role: 'assistant' },
    },
    t0 + 110,
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 1,
        toolCall: { id: 'call_1', name: 'read', arguments: { path: 'a.ts' } },
        partial: {},
      },
      message: { role: 'assistant' },
    },
    t0 + 115,
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me read the file.' },
          { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'a.ts' } },
        ],
        provider: 'anthropic',
        model: 'claude-sonnet',
        api: 'anthropic-messages',
        timestamp: t0 + 30,
        durationMs: 1200,
        responseId: 'resp_1',
        stopReason: 'toolUse',
        thinkingLevel: 'high',
        usage: {
          input: 100,
          output: 20,
          cacheRead: 30,
          cacheWrite: 5,
          totalTokens: 155,
          cost: { input: 0.0003, output: 0.0003, cacheRead: 0.00001, cacheWrite: 0.00002, total: 0.0012, totalFromProvider: false },
        },
      },
    },
    t0 + 1240,
  );
  emit(
    service,
    sessionId,
    { type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'read', args: { path: 'a.ts' } },
    t0 + 1300,
  );
  emit(
    service,
    sessionId,
    {
      type: 'tool_execution_end',
      toolCallId: 'call_1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'export const bug = true;' }] },
      isError: false,
      durationMs: 300,
    },
    t0 + 1600,
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_start',
      message: { role: 'toolResult', toolCallId: 'call_1', toolName: 'read', content: [] },
    },
    t0 + 1610,
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_end',
      message: {
        role: 'toolResult',
        toolCallId: 'call_1',
        toolName: 'read',
        content: [{ type: 'text', text: 'export const bug = true;' }],
        isError: false,
        timestamp: t0 + 1610,
      },
    },
    t0 + 1615,
  );
  // Real pi agent-loop order: turn_end comes after tool execution + result.
  emit(
    service,
    sessionId,
    {
      type: 'turn_end',
      message: { stopReason: 'toolUse' },
      toolResults: [],
    },
    t0 + 1625,
  );
  emit(service, sessionId, { type: 'turn_start' }, t0 + 1650);
  emit(
    service,
    sessionId,
    {
      type: 'message_start',
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet',
        api: 'anthropic-messages',
        timestamp: t0 + 1660,
      },
    },
    t0 + 1660,
    snapshot({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Fix the bug' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Let me read the file.' }] },
        { role: 'toolResult', toolCallId: 'call_1', toolName: 'read', content: [{ type: 'text', text: 'export const bug = true;' }] },
      ],
    }),
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Done', partial: {} },
      message: { role: 'assistant' },
    },
    t0 + 1700,
  );
  emit(
    service,
    sessionId,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Done. The bug is fixed.' }],
        provider: 'anthropic',
        model: 'claude-sonnet',
        api: 'anthropic-messages',
        timestamp: t0 + 1660,
        durationMs: 900,
        stopReason: 'stop',
        usage: {
          input: 200,
          output: 40,
          cacheRead: 50,
          cacheWrite: 0,
          totalTokens: 290,
          cost: { input: 0.0006, output: 0.0006, cacheRead: 0.00002, cacheWrite: 0, total: 0.004, totalFromProvider: true },
        },
      },
    },
    t0 + 2560,
  );
  emit(service, sessionId, { type: 'turn_end', message: { stopReason: 'stop' }, toolResults: [] }, t0 + 2580);
  emit(service, sessionId, { type: 'agent_settled', aborted: false }, t0 + 2650);
}

test('redaction masks credential-shaped fields and strings', () => {
  assert.match(redactText('Authorization: Bearer abcdef123456789'), /Bearer \[REDACTED\]/);
  assert.match(redactText('key sk-abcdefghijk12345'), /\[REDACTED_API_KEY\]/);
  const redacted = redactValue({ apiKey: 'secret', nested: { authorization: 'Bearer xyz12345678' }, input: 'normal' });
  assert.equal(redacted.apiKey, '[REDACTED]');
  assert.equal(redacted.nested.authorization, '[REDACTED]');
  assert.equal(redacted.input, 'normal');
});

test('sanitize strips image base64 and truncates oversized strings', () => {
  const cleaned = sanitizeValue(
    {
      type: 'image',
      mimeType: 'image/png',
      data: 'a'.repeat(5000),
      text: 'b'.repeat(100),
    },
    { redactSecrets: true, maxStringLength: 50 },
  );
  assert.match(cleaned.data, /omitted image data/);
  assert.match(cleaned.text, /truncated/);
  assert.equal(previewText('hello   world\nagain', 8), 'hello wo…');
});

test('normalizeUsage separates provider-reported and catalog-estimated cost', () => {
  const estimated = normalizeUsage({
    input: 10,
    output: 5,
    cacheRead: 2,
    cacheWrite: 1,
    totalTokens: 18,
    cost: { total: 0.01, totalFromProvider: false },
  });
  assert.equal(estimated.usageSource, 'catalog-estimate');
  assert.equal(estimated.estimatedCost, 0.01);
  assert.equal(estimated.actualCost, undefined);
  const reported = normalizeUsage({
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { total: 0.02, totalFromProvider: true },
  });
  assert.equal(reported.usageSource, 'provider-reported');
  assert.equal(reported.actualCost, 0.02);
  assert.equal(reported.estimatedCost, undefined);
  const missing = normalizeUsage({ input: 1, output: 1, totalTokens: 2 });
  assert.equal(missing.usageSource, 'unavailable');
});

test('a settled run produces a complete, queryable trace', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const pushes = [];
  const off = service.onPush((message) => pushes.push(message));

  runHappyPath(service);
  await service.store.flushAll();

  const list = service.listTraces({});
  assert.equal(list.total, 1);
  const trace = list.traces[0];
  assert.equal(trace.status, 'completed');
  assert.equal(trace.sessionId, SESSION);
  assert.equal(trace.title, 'Fix the bug');
  assert.equal(trace.provider, 'anthropic');
  assert.equal(trace.model, 'claude-sonnet');
  assert.equal(trace.llmCalls, 2);
  assert.equal(trace.toolCalls, 1);
  assert.equal(trace.totalInputTokens, 300);
  assert.equal(trace.totalOutputTokens, 60);
  assert.equal(trace.totalCacheReadTokens, 80);
  assert.equal(trace.totalCacheWriteTokens, 5);
  assert.equal(trace.totalTokens, 445);
  assert.ok(Math.abs(trace.totalCost - 0.0052) < 1e-9);
  assert.equal(trace.costSource, 'mixed');

  const detail = service.getTraceDetail(trace.traceId);
  assert.ok(detail);
  const types = detail.spans.map((span) => span.type);
  assert.equal(types.filter((type) => type === 'turn').length, 2);
  assert.equal(types.filter((type) => type === 'llm').length, 2);
  assert.equal(types.filter((type) => type === 'tool').length, 1);
  assert.equal(types.filter((type) => type === 'context').length, 2);

  const agentSpan = detail.spans.find((span) => span.type === 'agent');
  assert.equal(agentSpan.status, 'completed');
  assert.ok(agentSpan.duration >= 0);
  for (const turn of detail.spans.filter((span) => span.type === 'turn')) {
    assert.equal(turn.parentSpanId, agentSpan.spanId);
  }

  const firstLlm = detail.spans.find((span) => span.type === 'llm');
  assert.equal(firstLlm.duration, 1200, 'assistant durationMs is used when provided');
  assert.equal(firstLlm.status, 'completed');
  assert.equal(firstLlm.metadata.stopReason, 'toolUse');
  assert.equal(firstLlm.metadata.provider, 'anthropic');
  assert.equal(firstLlm.metadata.model, 'claude-sonnet');
  // TTFT is request start (assistant msg timestamp t0+30) → first non-empty
  // token delta (t0+90). The earlier text_start at t0+60 must NOT count.
  assert.equal(firstLlm.metadata.ttftMs, 60, 'TTFT ignores block-start events');
  assert.equal(firstLlm.metadata.usage.inputTokens, 100);
  assert.equal(firstLlm.metadata.usage.usageSource, 'catalog-estimate');
  assert.equal(firstLlm.metadata.contextSnapshotId, detail.contextSnapshots[0].snapshotId);

  const toolSpan = detail.spans.find((span) => span.type === 'tool');
  assert.equal(toolSpan.name, 'read');
  assert.equal(toolSpan.duration, 300);
  assert.equal(toolSpan.status, 'completed');
  assert.equal(toolSpan.parentSpanId, detail.spans.filter((span) => span.type === 'turn')[0].spanId);
  const execution = detail.toolExecutions.find((item) => item.spanId === toolSpan.spanId);
  assert.equal(execution.duration, 300);
  assert.equal(execution.status, 'completed');
  assert.ok(JSON.stringify(execution.output).includes('export const bug = true;'));
  assert.equal(execution.metadata.timing, 'exact');

  assert.equal(detail.contextSnapshots.length, 2);
  const [firstSnapshot, secondSnapshot] = detail.contextSnapshots;
  assert.equal(firstSnapshot.captureLevel, 'pre-request');
  assert.equal(firstSnapshot.source, 'pi-session');
  assert.equal(firstSnapshot.systemPrompt, 'You are a careful coding agent.');
  assert.equal(firstSnapshot.messages.length, 1);
  assert.equal(firstSnapshot.tools.length, 1);
  assert.equal(firstSnapshot.estimatedTokenCount, 120);
  assert.equal(firstSnapshot.actualTokenCount, 135, 'input + cacheRead + cacheWrite');
  assert.equal(firstSnapshot.tokenUsage.usageSource, 'catalog-estimate');
  assert.equal(secondSnapshot.messages.length, 3);
  assert.equal(secondSnapshot.actualTokenCount, 250);
  assert.equal(secondSnapshot.metadata.payloadOmitted, false);
  const contextSpans = detail.spans.filter((span) => span.type === 'context');
  assert.equal(contextSpans[0].parentSpanId, firstLlm.spanId);
  assert.equal(contextSpans[0].status, 'completed');

  const diff = service.getContextDiff({ toSnapshotId: secondSnapshot.snapshotId });
  assert.ok(diff);
  assert.equal(diff.systemPromptChanged, false);
  assert.equal(diff.messageCountFrom, 1);
  assert.equal(diff.messageCountTo, 3);
  assert.equal(diff.addedMessages.length, 2);
  assert.equal(diff.removedMessages.length, 0);

  const eventTypes = detail.events.map((event) => event.eventType);
  for (const expected of [
    'trace.started',
    'agent.started',
    'turn.started',
    'context.captured',
    'llm.started',
    'llm.streaming',
    'llm.completed',
    'tool.started',
    'tool.completed',
    'turn.completed',
    'agent.completed',
    'trace.completed',
  ]) {
    assert.ok(eventTypes.includes(expected), `missing event ${expected}`);
  }
  assert.equal(eventTypes.filter((type) => type === 'llm.streaming').length, 2);
  const sequences = detail.events.map((event) => event.sequence);
  assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));
  assert.equal(new Set(sequences).size, sequences.length);

  const usage = detail.usage;
  assert.equal(usage.length, 2);
  assert.equal(usage[0].usageSource, 'catalog-estimate');
  assert.equal(usage[1].usageSource, 'provider-reported');

  assert.ok(pushes.some((message) => message.channel === 'trace-updated'));
  assert.ok(pushes.some((message) => message.channel === 'span-updated'));
  assert.ok(pushes.some((message) => message.channel === 'event'));
  assert.ok(pushes.some((message) => message.channel === 'usage-updated'));
  off();

  // Persistence: a fresh store over the same directory sees the trace.
  const reopened = new ObservabilityService(dir);
  await reopened.init();
  const persisted = reopened.listTraces({});
  assert.equal(persisted.total, 1);
  assert.equal(reopened.getTraceDetail(trace.traceId).spans.length, detail.spans.length);
  assert.ok(readFileSync(join(dir, 'traces', `${trace.traceId}.json`), 'utf8').includes('claude-sonnet'));

  const stats = service.getUsageStats({});
  assert.equal(stats.totals.traces, 1);
  assert.equal(stats.totals.completed, 1);
  assert.equal(stats.totals.llmCalls, 2);
  assert.equal(stats.totals.toolCalls, 1);
  assert.equal(stats.byModel.length, 1);
  assert.equal(stats.byModel[0].calls, 2);
  assert.equal(stats.byModel[0].avgLatencyMs, 1050);
  assert.ok(stats.byModel[0].ttftSamples >= 2);
  assert.equal(stats.byTool[0].toolName, 'read');
  assert.equal(stats.buckets.length, 1);

  const toolQuery = service.getToolQuery({});
  assert.equal(toolQuery.total, 1);
  assert.equal(toolQuery.slowest[0].toolName, 'read');
  const llmQuery = service.getLlmQuery({});
  assert.equal(llmQuery.total, 2);
  assert.equal(llmQuery.stats[0].model, 'claude-sonnet');
  assert.equal(llmQuery.recent[0].ttftMs, 40, 'second request TTFT from its own timestamps');
  const enriched = llmQuery.recent.find((item) => item.responseId === 'resp_1');
  assert.ok(enriched, 'recent LLM call carries the response id');
  assert.equal(enriched.api, 'anthropic-messages');
  assert.equal(enriched.thinkingLevel, 'high');
  assert.equal(enriched.contextSnapshotId, detail.contextSnapshots[0].snapshotId);
  assert.equal(enriched.toolCalls, 1);
  assert.ok(Array.isArray(enriched.blocks) && enriched.blocks.length === 2);
  assert.equal(enriched.blocks[1].toolName, 'read');
  assert.ok(enriched.outputPreview.includes('Let me read the file.'));
  assert.equal(enriched.usage.inputTokens, 100);
  assert.equal(enriched.traceTitle, 'Fix the bug');
  assert.equal(enriched.traceStatus, 'completed');

  const searched = service.searchEvents({ traceId: trace.traceId, eventType: 'tool.started' });
  assert.equal(searched.total, 1);
  assert.equal(service.searchEvents({ search: 'no-such-needle' }).total, 0);
  assert.ok(service.exportTrace(trace.traceId).includes('"traceId"'));
  assert.ok(
    !JSON.stringify(detail).includes('STREAMING_DELTA_ONLY_MARKER'),
    'raw streaming deltas are never persisted',
  );
});

test('failed model turn marks the trace failed and records the error', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const t0 = BASE;
  service.promptSubmitted({ sessionKey: SESSION, cwd: '/work', kind: 'prompt', content: 'Fail', imageCount: 0, timestamp: t0 });
  emit(service, SESSION, { type: 'agent_start' }, t0 + 5);
  emit(service, SESSION, { type: 'turn_start' }, t0 + 10);
  emit(
    service,
    SESSION,
    {
      type: 'message_start',
      message: { role: 'assistant', provider: 'openai', model: 'gpt-x', api: 'openai', timestamp: t0 + 15 },
    },
    t0 + 15,
    snapshot({ provider: 'openai', model: 'gpt-x', api: 'openai' }),
  );
  emit(
    service,
    SESSION,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        provider: 'openai',
        model: 'gpt-x',
        timestamp: t0 + 15,
        durationMs: 250,
        stopReason: 'error',
        errorMessage: 'upstream 500',
        usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0, totalFromProvider: false } },
      },
    },
    t0 + 270,
  );
  emit(service, SESSION, { type: 'turn_end', message: { stopReason: 'error' }, toolResults: [] }, t0 + 280);
  emit(service, SESSION, { type: 'agent_settled', aborted: false }, t0 + 300);
  await service.store.flushAll();

  const trace = service.listTraces({}).traces[0];
  assert.equal(trace.status, 'failed');
  assert.equal(trace.errorCount, 1);
  const detail = service.getTraceDetail(trace.traceId);
  const llm = detail.spans.find((span) => span.type === 'llm');
  assert.equal(llm.status, 'failed');
  assert.equal(llm.error.message, 'upstream 500');
  assert.ok(detail.events.some((event) => event.eventType === 'llm.failed'));
  assert.ok(detail.events.some((event) => event.eventType === 'error.occurred'));
  assert.ok(detail.events.some((event) => event.eventType === 'trace.failed'));
});

test('tool failure and cancelled run are recorded honestly', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const session = '/tmp/cancel.jsonl';
  service.promptSubmitted({ sessionKey: session, cwd: '/work', kind: 'prompt', content: 'Run tool', imageCount: 0, timestamp: BASE });
  emit(service, session, { type: 'agent_start' }, BASE + 5);
  emit(service, session, { type: 'turn_start' }, BASE + 10);
  emit(
    service,
    session,
    { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'false' } },
    BASE + 20,
  );
  emit(
    service,
    session,
    {
      type: 'tool_execution_end',
      toolCallId: 'c1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'exit code 1' }] },
      isError: true,
      durationMs: 120,
    },
    BASE + 140,
  );
  await service.store.flushAll();
  let detail = service.getTraceDetail(service.listTraces({ sessionId: session }).traces[0].traceId);
  const tool = detail.spans.find((span) => span.type === 'tool');
  assert.equal(tool.status, 'failed');
  assert.equal(tool.duration, 120);
  assert.equal(detail.trace.errorCount, 1);
  assert.equal(detail.toolExecutions[0].status, 'failed');
  assert.ok(detail.events.some((event) => event.eventType === 'tool.failed'));

  service.runSettled({
    sessionId: session,
    sessionKey: session,
    runId: 'run-1',
    aborted: true,
    outcome: 'aborted',
  });
  await service.store.flushAll();
  detail = service.getTraceDetail(detail.trace.traceId);
  assert.equal(detail.trace.status, 'cancelled');
  assert.ok(detail.events.some((event) => event.eventType === 'trace.completed'));
  const agent = detail.spans.find((span) => span.type === 'agent');
  assert.equal(agent.status, 'cancelled');
});

test('concurrent sessions stay isolated', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const a = '/tmp/session-a.jsonl';
  const b = '/tmp/session-b.jsonl';
  runHappyPath(service, BASE, a);
  service.promptSubmitted({ sessionKey: b, cwd: '/work2', kind: 'prompt', content: 'Second request', imageCount: 0, timestamp: BASE + 100 });
  emit(service, b, { type: 'agent_start' }, BASE + 110);
  emit(service, b, { type: 'turn_start' }, BASE + 120);
  await service.store.flushAll();

  assert.equal(service.manager.activeTraceIds().length, 1);
  const tracesA = service.listTraces({ sessionId: a }).traces;
  const tracesB = service.listTraces({ sessionId: b }).traces;
  assert.equal(tracesA.length, 1);
  assert.equal(tracesB.length, 1);
  assert.equal(tracesA[0].status, 'completed');
  assert.equal(tracesB[0].status, 'running');
  assert.equal(service.getTraceDetail(tracesB[0].traceId).spans.length, 2);

  service.runSettled({ sessionId: b, sessionKey: b, runId: 'r2', aborted: true, outcome: 'aborted' });
  await service.store.flushAll();
  assert.equal(service.listTraces({ sessionId: b }).traces[0].status, 'cancelled');
});

test('privacy settings omit prompt and tool payloads while keeping structure', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  await service.updateSettings({ savePromptPayloads: false, saveToolPayloads: false });
  const session = '/tmp/private.jsonl';
  service.promptSubmitted({
    sessionKey: session,
    cwd: '/work',
    kind: 'prompt',
    content: 'my secret prompt sk-abcdefghijk123',
    imageCount: 0,
    timestamp: BASE,
  });
  emit(service, session, { type: 'agent_start' }, BASE + 5);
  emit(service, session, { type: 'turn_start' }, BASE + 10);
  emit(
    service,
    session,
    {
      type: 'message_start',
      message: { role: 'assistant', provider: 'p', model: 'm', api: 'api', timestamp: BASE + 15 },
    },
    BASE + 15,
    snapshot({ systemPrompt: 'SECRET SYSTEM PROMPT', messages: [{ role: 'user', content: 'secret user content' }] }),
  );
  emit(
    service,
    session,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'secret model answer' }],
        provider: 'p',
        model: 'm',
        timestamp: BASE + 15,
        durationMs: 100,
        stopReason: 'toolUse',
        usage: { input: 5, output: 5, totalTokens: 10 },
      },
    },
    BASE + 115,
  );
  emit(
    service,
    session,
    { type: 'tool_execution_start', toolCallId: 'p1', toolName: 'read', args: { path: '/secret/path', apiKey: 'sk-1234567890abcdef' } },
    BASE + 120,
  );
  emit(
    service,
    session,
    {
      type: 'tool_execution_end',
      toolCallId: 'p1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'secret file body' }] },
      isError: false,
      durationMs: 20,
    },
    BASE + 140,
  );
  emit(service, session, { type: 'turn_end', message: { stopReason: 'toolUse' }, toolResults: [] }, BASE + 150);
  emit(service, session, { type: 'agent_settled', aborted: false }, BASE + 160);
  await service.store.flushAll();

  const detail = service.getTraceDetail(service.listTraces({ sessionId: session }).traces[0].traceId);
  assert.equal(detail.trace.input, null);
  assert.equal(detail.trace.output, null);
  assert.ok(!detail.trace.title.includes('secret'));
  assert.equal(detail.trace.metadata.inputOmitted, true);
  const snap = detail.contextSnapshots[0];
  assert.equal(snap.metadata.payloadOmitted, true);
  assert.equal(snap.systemPrompt, '');
  assert.deepEqual(snap.messages, []);
  assert.deepEqual(snap.tools, []);
  const tool = detail.spans.find((span) => span.type === 'tool');
  assert.equal(tool.input.omitted, true);
  assert.equal(tool.output.omitted, true);
  const serialized = JSON.stringify(detail);
  for (const secret of ['secret prompt', 'SECRET SYSTEM', 'secret user content', 'secret model answer', 'secret file body', '/secret/path', 'sk-1234567890abcdef']) {
    assert.ok(!serialized.includes(secret), `leaked: ${secret}`);
  }
  assert.equal(detail.trace.llmCalls, 1);
  assert.equal(detail.trace.toolCalls, 1);
});

test('redaction applies to stored payloads when enabled', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const session = '/tmp/redact.jsonl';
  service.promptSubmitted({
    sessionKey: session,
    cwd: '/work',
    kind: 'prompt',
    content: 'use key sk-abcdefghijk123 and Bearer abcdefghijklmnop',
    imageCount: 0,
    timestamp: BASE,
  });
  emit(service, session, { type: 'agent_start' }, BASE + 5);
  emit(service, session, { type: 'turn_start' }, BASE + 10);
  emit(
    service,
    session,
    {
      type: 'tool_execution_start',
      toolCallId: 'r1',
      toolName: 'http',
      args: { authorization: 'Bearer abcdefghijklmnop', apiKey: 'sk-abcdefghijk123', url: 'https://example.com' },
    },
    BASE + 20,
  );
  emit(
    service,
    session,
    {
      type: 'tool_execution_end',
      toolCallId: 'r1',
      toolName: 'http',
      result: { content: [{ type: 'text', text: 'ok' }] },
      isError: false,
      durationMs: 10,
    },
    BASE + 30,
  );
  service.runSettled({ sessionId: session, sessionKey: session, runId: 'r-redact', aborted: false, outcome: 'completed' });
  await service.store.flushAll();
  const detail = service.getTraceDetail(service.listTraces({ sessionId: session }).traces[0].traceId);
  const tool = detail.spans.find((span) => span.type === 'tool');
  assert.equal(tool.input.authorization, '[REDACTED]');
  assert.equal(tool.input.apiKey, '[REDACTED]');
  assert.equal(tool.input.url, 'https://example.com');
  const serialized = JSON.stringify(detail);
  assert.ok(!serialized.includes('sk-abcdefghijk123'));
  assert.ok(!serialized.includes('abcdefghijklmnop'));
});

test('interrupted traces are repaired on startup and expired traces pruned', async (t) => {
  const dir = tempDir(t);
  const store = new ObservabilityStore(dir);
  await store.init();
  const now = Date.now();
  const runningDetail = {
    trace: {
      traceId: 'trace-interrupted',
      sessionId: '/tmp/x.jsonl',
      title: 'Interrupted',
      input: 'hi',
      status: 'running',
      startTime: now - 5000,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      totalTokens: 0,
      errorCount: 0,
      llmCalls: 0,
      toolCalls: 0,
    },
    spans: [
      {
        spanId: 'span-1',
        traceId: 'trace-interrupted',
        sessionId: '/tmp/x.jsonl',
        type: 'llm',
        name: 'LLM Request',
        status: 'running',
        startTime: now - 4000,
      },
    ],
    events: [
      {
        eventId: 'e1',
        traceId: 'trace-interrupted',
        sessionId: '/tmp/x.jsonl',
        sequence: 1,
        eventType: 'llm.started',
        timestamp: now - 4000,
        source: 'observability',
      },
    ],
    contextSnapshots: [],
    toolExecutions: [],
    usage: [],
  };
  store.saveTrace(runningDetail, true);
  await store.flushAll();

  const reopened = new ObservabilityStore(dir);
  await reopened.init();
  const trace = reopened.getTraceDetail('trace-interrupted').trace;
  assert.equal(trace.status, 'failed');
  assert.equal(trace.metadata.recoveredFromInterruption, true);
  assert.ok(trace.endTime >= trace.startTime);
  const span = reopened.getTraceDetail('trace-interrupted').spans[0];
  assert.equal(span.status, 'failed');
  assert.ok(span.duration >= 0);

  await reopened.updateSettings({ retentionDays: 0, maxTraces: 1 });
  const old = { ...runningDetail, trace: { ...runningDetail.trace, traceId: 'trace-old', status: 'completed', startTime: now - 200_000, endTime: now - 199_000, duration: 1000 } };
  const fresh = { ...runningDetail, trace: { ...runningDetail.trace, traceId: 'trace-fresh', status: 'completed', startTime: now - 1000, endTime: now - 500, duration: 500 } };
  reopened.saveTrace(old, true);
  reopened.saveTrace(fresh, true);
  await reopened.flushAll();
  await reopened.prune(now);
  const remaining = reopened.listTraces({ limit: 10 }).traces.map((item) => item.traceId);
  assert.deepEqual(remaining, ['trace-fresh']);
});

test('computeContextDiff reports added/removed messages, system prompt and tool changes', () => {
  const from = {
    snapshotId: 's1',
    traceId: 't',
    sessionId: 's',
    timestamp: 1,
    systemPrompt: 'A',
    messages: [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
    ],
    tools: [{ name: 'read' }],
    captureLevel: 'pre-request',
    source: 'test',
  };
  const to = {
    ...from,
    snapshotId: 's2',
    timestamp: 2,
    systemPrompt: 'B',
    messages: [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'three' },
      { role: 'user', content: 'four' },
    ],
    tools: [{ name: 'read' }, { name: 'bash' }],
  };
  const diff = computeContextDiff(from, to);
  assert.equal(diff.systemPromptChanged, true);
  assert.deepEqual(diff.toolsAdded, ['bash']);
  assert.deepEqual(diff.toolsRemoved, []);
  assert.equal(diff.addedMessages.length, 2);
  assert.equal(diff.removedMessages.length, 1);
  assert.equal(diff.addedMessages[0].preview, 'three');
  assert.equal(diff.removedMessages[0].preview, 'two');
  assert.equal(diff.messageCountFrom, 2);
  assert.equal(diff.messageCountTo, 3);
});


test('context snapshot records only active tool definitions', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const session = '/tmp/active-tools.jsonl';
  service.promptSubmitted({ sessionKey: session, cwd: '/work', kind: 'prompt', content: 'hi', imageCount: 0, timestamp: Date.now() });
  emit(service, session, { type: 'agent_start' }, Date.now() + 1);
  emit(service, session, { type: 'turn_start' }, Date.now() + 2);
  emit(
    service,
    session,
    {
      type: 'message_start',
      message: { role: 'assistant', provider: 'p', model: 'm', api: 'api', timestamp: Date.now() + 3 },
    },
    Date.now() + 3,
    snapshot({
      tools: [
        { name: 'read', description: 'active tool' },
        { name: 'bash', description: 'configured but inactive' },
      ],
      requestParameters: { activeTools: ['read'] },
    }),
  );
  emit(
    service,
    session,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        provider: 'p',
        model: 'm',
        timestamp: Date.now() + 3,
        durationMs: 10,
        stopReason: 'stop',
        usage: { input: 1, output: 1, totalTokens: 2 },
      },
    },
    Date.now() + 20,
  );
  emit(service, session, { type: 'turn_end', message: { stopReason: 'stop' }, toolResults: [] }, Date.now() + 25);
  emit(service, session, { type: 'agent_settled', aborted: false }, Date.now() + 30);
  await service.store.flushAll();
  const detail = service.getTraceDetail(service.listTraces({ sessionId: session }).traces[0].traceId);
  const snap = detail.contextSnapshots[0];
  assert.deepEqual(snap.tools.map((tool) => tool.name), ['read']);
  assert.equal(snap.metadata.toolCount, 1);
});

test('disabling collection keeps an active trace finishing but blocks new traces', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const session = '/tmp/disable.jsonl';
  const t0 = Date.now();
  service.promptSubmitted({ sessionKey: session, cwd: '/work', kind: 'prompt', content: 'first', imageCount: 0, timestamp: t0 });
  emit(service, session, { type: 'agent_start' }, t0 + 1);
  emit(service, session, { type: 'turn_start' }, t0 + 2);
  await service.updateSettings({ enabled: false });
  emit(
    service,
    session,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        provider: 'p',
        model: 'm',
        timestamp: t0 + 3,
        durationMs: 10,
        stopReason: 'stop',
        usage: { input: 1, output: 1, totalTokens: 2 },
      },
    },
    t0 + 20,
  );
  emit(service, session, { type: 'turn_end', message: { stopReason: 'stop' }, toolResults: [] }, t0 + 25);
  emit(service, session, { type: 'agent_settled', aborted: false }, t0 + 30);
  await service.store.flushAll();
  const traces = service.listTraces({ sessionId: session }).traces;
  assert.equal(traces.length, 1);
  assert.equal(traces[0].status, 'completed');
  assert.equal(traces[0].llmCalls, 1);

  // A new prompt while disabled opens no trace.
  service.promptSubmitted({ sessionKey: '/tmp/disabled-2.jsonl', cwd: '/work', kind: 'prompt', content: 'second', imageCount: 0, timestamp: t0 + 40 });
  await service.store.flushAll();
  assert.equal(service.listTraces({}).total, 1);
});

test('updateSettings prunes immediately and removeTrace wins over an in-flight flush', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const now = Date.now();
  runHappyPath(service, now - 30_000, '/tmp/old-trace.jsonl');
  runHappyPath(service, now - 10_000, '/tmp/new-trace.jsonl');
  await service.store.flushAll();
  assert.equal(service.listTraces({}).total, 2);
  await service.updateSettings({ maxTraces: 1, retentionDays: 0 });
  await service.store.flushAll();
  const remaining = service.listTraces({}).traces;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].sessionId, '/tmp/new-trace.jsonl');

  // Immediate save followed by remove must not resurrect the trace file.
  const store = service.store;
  const detail = store.getTraceDetail(remaining[0].traceId);
  store.saveTrace(detail, true);
  await store.removeTrace(detail.trace.traceId);
  await store.flushAll();
  assert.equal(store.getTraceDetail(detail.trace.traceId), undefined);
  assert.equal(service.listTraces({}).total, 0);
});

test('context diff handles duplicate messages by multiplicity', () => {
  const base = {
    traceId: 't',
    sessionId: 's',
    timestamp: 1,
    systemPrompt: 'p',
    tools: [],
    captureLevel: 'pre-request',
    source: 'test',
  };
  const one = { ...base, snapshotId: 'a', messages: [{ role: 'user', content: 'same' }] };
  const two = {
    ...base,
    snapshotId: 'b',
    timestamp: 2,
    messages: [
      { role: 'user', content: 'same' },
      { role: 'user', content: 'same' },
    ],
  };
  const added = computeContextDiff(one, two);
  assert.equal(added.addedMessages.length, 1);
  assert.equal(added.removedMessages.length, 0);
  const removed = computeContextDiff(two, one);
  assert.equal(removed.addedMessages.length, 0);
  assert.equal(removed.removedMessages.length, 1);
});


test('parallel and nested tool executions keep correct parent links and timing', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const session = '/tmp/tools.jsonl';
  const t0 = Date.now() - 5000;
  service.promptSubmitted({ sessionKey: session, cwd: '/work', kind: 'prompt', content: 'run tools', imageCount: 0, timestamp: t0 });
  emit(service, session, { type: 'agent_start' }, t0 + 1);
  emit(service, session, { type: 'turn_start' }, t0 + 2);
  emit(
    service,
    session,
    { type: 'message_start', message: { role: 'assistant', provider: 'p', model: 'm', api: 'api', timestamp: t0 + 3 } },
    t0 + 3,
    snapshot(),
  );
  emit(
    service,
    session,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'c1', name: 'grep', arguments: { pattern: 'a' } },
          { type: 'toolCall', id: 'c2', name: 'run_code', arguments: { code: 'x' } },
        ],
        provider: 'p',
        model: 'm',
        timestamp: t0 + 3,
        durationMs: 50,
        stopReason: 'toolUse',
        usage: { input: 10, output: 5, totalTokens: 15 },
      },
    },
    t0 + 60,
  );
  emit(service, session, { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'grep', args: { pattern: 'a' } }, t0 + 70);
  emit(service, session, { type: 'tool_execution_start', toolCallId: 'c2', toolName: 'run_code', args: { code: 'x' } }, t0 + 75);
  emit(
    service,
    session,
    { type: 'tool_execution_start', toolCallId: 'c2-child', toolName: 'read', args: { path: 'f' }, parentToolCallId: 'c2' },
    t0 + 80,
  );
  emit(
    service,
    session,
    { type: 'tool_execution_end', toolCallId: 'c2-child', toolName: 'read', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false, durationMs: 20 },
    t0 + 100,
  );
  emit(
    service,
    session,
    { type: 'tool_execution_end', toolCallId: 'c2', toolName: 'run_code', result: { content: [{ type: 'text', text: 'done' }] }, isError: false, durationMs: 60 },
    t0 + 150,
  );
  emit(
    service,
    session,
    { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'grep', result: { content: [{ type: 'text', text: 'matches' }] }, isError: false, durationMs: 110 },
    t0 + 190,
  );
  emit(service, session, { type: 'turn_end', message: { stopReason: 'toolUse' }, toolResults: [] }, t0 + 200);
  emit(service, session, { type: 'agent_settled', aborted: false }, t0 + 210);
  await service.store.flushAll();

  const detail = service.getTraceDetail(service.listTraces({ sessionId: session }).traces[0].traceId);
  const turn = detail.spans.find((span) => span.type === 'turn');
  const toolSpans = detail.spans.filter((span) => span.type === 'tool');
  assert.equal(toolSpans.length, 3);
  const c1 = toolSpans.find((span) => span.metadata.toolCallId === 'c1');
  const c2 = toolSpans.find((span) => span.metadata.toolCallId === 'c2');
  const child = toolSpans.find((span) => span.metadata.toolCallId === 'c2-child');
  assert.equal(c1.parentSpanId, turn.spanId);
  assert.equal(c2.parentSpanId, turn.spanId);
  assert.equal(child.parentSpanId, c2.spanId, 'nested call hangs under its calling tool');
  assert.equal(c1.duration, 110);
  assert.equal(c2.duration, 60);
  assert.equal(child.duration, 20);
  assert.equal(child.metadata.parentToolCallId, 'c2');
  assert.equal(detail.trace.toolCalls, 3);
  assert.equal(detail.toolExecutions.length, 3);
  assert.equal(detail.toolExecutions.find((item) => item.spanId === child.spanId).metadata.parentToolCallId, 'c2');
  assert.equal(detail.trace.errorCount, 0);
});

test('auto-retry recovers and compaction records a span; error text is redacted', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const session = '/tmp/retry.jsonl';
  const t0 = Date.now() - 5000;
  service.promptSubmitted({ sessionKey: session, cwd: '/work', kind: 'prompt', content: 'retry me', imageCount: 0, timestamp: t0 });
  emit(service, session, { type: 'agent_start' }, t0 + 1);
  emit(service, session, { type: 'turn_start' }, t0 + 2);
  emit(
    service,
    session,
    { type: 'message_start', message: { role: 'assistant', provider: 'p', model: 'm', api: 'api', timestamp: t0 + 3 } },
    t0 + 3,
    snapshot({ provider: 'p', model: 'm' }),
  );
  emit(
    service,
    session,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        provider: 'p',
        model: 'm',
        timestamp: t0 + 3,
        durationMs: 100,
        stopReason: 'error',
        errorMessage: 'rate limited, Authorization Bearer abcdefghijklmnop',
        usage: { input: 5, output: 0, totalTokens: 5 },
      },
    },
    t0 + 110,
  );
  emit(service, session, { type: 'turn_end', message: { stopReason: 'error' }, toolResults: [] }, t0 + 120);
  emit(
    service,
    session,
    { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 500, errorMessage: 'rate limited, Authorization Bearer abcdefghijklmnop' },
    t0 + 130,
  );
  emit(service, session, { type: 'auto_retry_end', success: true, attempt: 1 }, t0 + 600);
  emit(service, session, { type: 'turn_start' }, t0 + 650);
  emit(
    service,
    session,
    { type: 'message_start', message: { role: 'assistant', provider: 'p', model: 'm', api: 'api', timestamp: t0 + 655 } },
    t0 + 655,
    snapshot({ provider: 'p', model: 'm' }),
  );
  emit(
    service,
    session,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'recovered' }],
        provider: 'p',
        model: 'm',
        timestamp: t0 + 655,
        durationMs: 200,
        stopReason: 'stop',
        usage: { input: 10, output: 3, totalTokens: 13 },
      },
    },
    t0 + 860,
  );
  emit(service, session, { type: 'turn_end', message: { stopReason: 'stop' }, toolResults: [] }, t0 + 870);
  emit(service, session, { type: 'compaction_start', reason: 'threshold' }, t0 + 900);
  emit(
    service,
    session,
    {
      type: 'compaction_end',
      reason: 'threshold',
      aborted: false,
      result: { summary: 'summary text', tokensBefore: 1000, firstKeptEntryId: 'e1' },
    },
    t0 + 950,
  );
  emit(service, session, { type: 'agent_settled', aborted: false }, t0 + 960);
  await service.store.flushAll();

  const detail = service.getTraceDetail(service.listTraces({ sessionId: session }).traces[0].traceId);
  assert.equal(detail.trace.status, 'completed');
  assert.equal(detail.trace.errorCount, 1);
  const retry = detail.spans.find((span) => span.type === 'retry');
  assert.equal(retry.status, 'completed');
  assert.equal(retry.name, 'Retry 1/3');
  assert.equal(retry.metadata.provider, 'p');
  assert.equal(retry.metadata.model, 'm');
  assert.equal(retry.metadata.errorMessage.includes('abcdefghijklmnop'), false);
  assert.ok(detail.events.some((event) => event.eventType === 'retry.started'));
  assert.ok(detail.events.some((event) => event.eventType === 'retry.completed'));
  const failedLlm = detail.spans.find((span) => span.type === 'llm' && span.status === 'failed');
  assert.ok(failedLlm.error.message.includes('[REDACTED]'));
  assert.equal(failedLlm.metadata.errorMessage.includes('abcdefghijklmnop'), false);
  const compaction = detail.spans.find((span) => span.type === 'compaction');
  assert.equal(compaction.status, 'completed');
  assert.equal(compaction.metadata.tokensBefore, 1000);
  assert.equal(compaction.output.summary, 'summary text');
  assert.ok(detail.events.some((event) => event.eventType === 'compaction.started'));
  assert.ok(detail.events.some((event) => event.eventType === 'compaction.completed'));
  assert.ok(
    detail.events.some((event) => event.eventType === 'context.changed' && event.payload?.change === 'compaction'),
  );
  const stats = service.getUsageStats({ sessionId: session });
  assert.equal(stats.byModel[0].retries, 1);
});

test('block-start only responses have no TTFT and emit no streaming event', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const session = '/tmp/no-ttft.jsonl';
  const t0 = Date.now() - 5000;
  service.promptSubmitted({ sessionKey: session, cwd: '/work', kind: 'prompt', content: 'hi', imageCount: 0, timestamp: t0 });
  emit(service, session, { type: 'agent_start' }, t0 + 1);
  emit(service, session, { type: 'turn_start' }, t0 + 2);
  emit(
    service,
    session,
    { type: 'message_start', message: { role: 'assistant', provider: 'p', model: 'm', api: 'api', timestamp: t0 + 3 } },
    t0 + 3,
    snapshot({ provider: 'p', model: 'm' }),
  );
  emit(
    service,
    session,
    { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0, partial: {} }, message: { role: 'assistant' } },
    t0 + 20,
  );
  emit(
    service,
    session,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'no delta events' }],
        provider: 'p',
        model: 'm',
        timestamp: t0 + 3,
        durationMs: 100,
        stopReason: 'stop',
        usage: { input: 1, output: 1, totalTokens: 2 },
      },
    },
    t0 + 110,
  );
  emit(service, session, { type: 'turn_end', message: { stopReason: 'stop' }, toolResults: [] }, t0 + 120);
  emit(service, session, { type: 'agent_settled', aborted: false }, t0 + 130);
  await service.store.flushAll();
  const detail = service.getTraceDetail(service.listTraces({ sessionId: session }).traces[0].traceId);
  const llm = detail.spans.find((span) => span.type === 'llm');
  assert.equal(llm.metadata.ttftMs, null);
  assert.equal(detail.events.some((event) => event.eventType === 'llm.streaming'), false);
});

test('trace queries support filtering, search, sort and pagination', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const now = Date.now();
  runHappyPath(service, now - 30_000, '/tmp/q-1.jsonl');
  runHappyPath(service, now - 20_000, '/tmp/q-2.jsonl');
  runHappyPath(service, now - 10_000, '/tmp/q-3.jsonl');
  await service.store.flushAll();

  const all = service.listTraces({});
  assert.equal(all.total, 3);
  assert.deepEqual(all.traces.map((trace) => trace.sessionId), ['/tmp/q-3.jsonl', '/tmp/q-2.jsonl', '/tmp/q-1.jsonl']);
  const page1 = service.listTraces({ limit: 2, offset: 0 });
  const page2 = service.listTraces({ limit: 2, offset: 2 });
  assert.equal(page1.traces.length, 2);
  assert.equal(page2.traces.length, 1);
  assert.equal(page1.traces[0].sessionId, '/tmp/q-3.jsonl');
  assert.equal(page2.traces[0].sessionId, '/tmp/q-1.jsonl');
  assert.equal(service.listTraces({ sort: 'oldest' }).traces[0].sessionId, '/tmp/q-1.jsonl');
  assert.equal(service.listTraces({ search: 'Fix the bug' }).total, 3);
  assert.equal(service.listTraces({ search: 'no-such-title' }).total, 0);
  assert.equal(service.listTraces({ status: 'failed' }).total, 0);
  assert.equal(service.listTraces({ sessionId: '/tmp/q-2.jsonl' }).total, 1);
  assert.equal(service.listTraces({ from: now - 15_000 }).total, 1);
  assert.equal(service.getSessionTraces('/tmp/q-2.jsonl').length, 1);

  const traceId = all.traces[0].traceId;
  const eventPage1 = service.searchEvents({ traceId, limit: 3, offset: 0 });
  const eventPage2 = service.searchEvents({ traceId, limit: 3, offset: 3 });
  assert.equal(eventPage1.total, eventPage2.total);
  assert.ok(eventPage1.events.length === 3);
  assert.ok(eventPage2.events.length > 0);
  const ids1 = new Set(eventPage1.events.map((event) => event.eventId));
  assert.equal(eventPage2.events.some((event) => ids1.has(event.eventId)), false);
  const toolEvents = service.searchEvents({ traceId, eventType: 'tool.started' });
  assert.equal(toolEvents.total, 1);
  const times = eventPage1.events.map((event) => event.timestamp);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});


test('malformed trace files do not fail startup', async (t) => {
  const dir = tempDir(t);
  const seed = new ObservabilityStore(dir);
  await seed.init();
  writeFileSync(join(dir, 'traces', 'garbage.json'), '{not json');
  writeFileSync(
    join(dir, 'traces', 'partial.json'),
    JSON.stringify({
      trace: {
        traceId: 'partial-trace',
        sessionId: '/tmp/partial.jsonl',
        title: 'Partial',
        input: null,
        status: 'running',
        startTime: Date.now() - 1000,
      },
    }),
  );
  const store = new ObservabilityStore(dir);
  await store.init();
  const detail = store.getTraceDetail('partial-trace');
  assert.ok(detail, 'structurally partial trace is still loaded');
  assert.deepEqual(detail.spans, []);
  assert.equal(detail.trace.status, 'failed');
  assert.equal(detail.trace.metadata.recoveredFromInterruption, true);
  assert.equal(detail.trace.totalTokens, 0);
  assert.equal(store.getTraceDetail('garbage'), undefined);
});


test('session trajectory merges all runs chronologically and diffs context across runs', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const session = '/tmp/session-wide.jsonl';
  const now = Date.now();
  runHappyPath(service, now - 20_000, session);
  runHappyPath(service, now - 8_000, session);
  await service.store.flushAll();

  const trajectory = service.getSessionTrajectory(session, 100);
  assert.ok(trajectory);
  assert.equal(trajectory.truncated, false);
  assert.equal(trajectory.traces.length, 2);
  assert.ok(trajectory.traces[0].startTime > trajectory.traces[1].startTime, 'traces newest-first');
  assert.equal(trajectory.detail.trace.traceId, `session:${session}`);
  assert.equal(trajectory.detail.trace.metadata.sessionWide, true);
  assert.deepEqual(trajectory.detail.trace.metadata.traceIds, [
    trajectory.traces[1].traceId,
    trajectory.traces[0].traceId,
  ]);
  assert.equal(trajectory.detail.trace.llmCalls, 4);
  assert.equal(trajectory.detail.trace.toolCalls, 2);
  assert.equal(trajectory.detail.trace.totalInputTokens, 600);
  assert.equal(trajectory.detail.trace.totalOutputTokens, 120);
  assert.equal(trajectory.detail.trace.totalTokens, 890);
  assert.ok(Math.abs(trajectory.detail.trace.totalCost - 0.0104) < 1e-9);
  assert.equal(trajectory.detail.trace.costSource, 'mixed');
  assert.equal(trajectory.detail.spans.length, 16);
  assert.equal(trajectory.detail.contextSnapshots.length, 4);
  assert.equal(trajectory.detail.toolExecutions.length, 2);
  assert.equal(trajectory.detail.usage.length, 4);
  const spanTimes = trajectory.detail.spans.map((span) => span.startTime);
  assert.deepEqual(spanTimes, [...spanTimes].sort((a, b) => a - b), 'spans are chronological');
  const snapshotTimes = trajectory.detail.contextSnapshots.map((snap) => snap.timestamp);
  assert.deepEqual(snapshotTimes, [...snapshotTimes].sort((a, b) => a - b));

  // Cross-run context diff: previous snapshot across the session, not per trace.
  const secondRunFirstSnapshot = trajectory.detail.contextSnapshots[2];
  assert.equal(secondRunFirstSnapshot.traceId, trajectory.traces[0].traceId);
  assert.equal(service.getContextDiff({ toSnapshotId: secondRunFirstSnapshot.snapshotId }), null);
  const crossDiff = service.getContextDiff({
    toSnapshotId: secondRunFirstSnapshot.snapshotId,
    sessionWide: true,
  });
  assert.ok(crossDiff);
  assert.equal(crossDiff.removedMessages.length, 2);
  assert.equal(crossDiff.addedMessages.length, 0);
  assert.equal(crossDiff.messageCountFrom, 3);
  assert.equal(crossDiff.messageCountTo, 1);

  // Limit: only the newest trace is included and the result flags truncation.
  const limited = service.getSessionTrajectory(session, 1);
  assert.ok(limited);
  assert.equal(limited.traces.length, 1);
  assert.equal(limited.truncated, true);
  assert.equal(limited.detail.spans.length, 8);
  assert.equal(limited.detail.trace.llmCalls, 2);
  assert.equal(service.getSessionTrajectory('/tmp/unknown-session.jsonl'), null);
});


test('raw HTTP capture records request/response bodies, redacts headers and URLs, handles errors', async () => {
  const emitted = [];
  let seenRequest;
  const recorder = createModelHttpCaptureRecorder({
    requestId: 'req-http-1',
    provider: 'test',
    model: 'model-x',
    api: 'openai-completions',
    emit: (capture) => emitted.push(capture),
    baseFetch: async (input, init) => {
      seenRequest = { input: String(input), init };
      return new Response('data: {"type":"delta","text":"hi"}\n\n', {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'text/event-stream', 'set-cookie': 'session=secret', 'x-trace': 'abc' },
      });
    },
  });
  const response = await recorder.fetch(
    'https://api.example.com/v1/chat/completions?api_key=supersecret&x=1',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-123',
        'x-api-key': 'key-123',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'model-x', messages: [{ role: 'user', content: 'hi' }] }),
    },
  );
  assert.equal(await response.text(), 'data: {"type":"delta","text":"hi"}\n\n');
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(seenRequest.init.body.includes('"content":"hi"'), true, 'provider fetch still receives the original body');
  const final = emitted[emitted.length - 1];
  assert.equal(final.capturedVia, 'fetch');
  assert.equal(final.attempts.length, 1);
  const attempt = final.attempts[0];
  assert.equal(attempt.request.method, 'POST');
  assert.ok(!attempt.request.url.includes('supersecret'));
  assert.ok(attempt.request.url.includes('api_key=%5BREDACTED%5D'));
  assert.ok(attempt.request.url.includes('x=1'));
  assert.equal(attempt.request.headers.Authorization, '[REDACTED]');
  assert.equal(attempt.request.headers['x-api-key'], '[REDACTED]');
  assert.equal(attempt.request.headers['content-type'], 'application/json');
  assert.ok(attempt.request.body.includes('"content":"hi"'));
  assert.equal(attempt.request.bodyTruncated, false);
  assert.equal(attempt.response.status, 200);
  assert.equal(attempt.response.headers['set-cookie'], '[REDACTED]');
  assert.equal(attempt.response.headers['x-trace'], 'abc');
  assert.equal(attempt.response.body, 'data: {"type":"delta","text":"hi"}\n\n');
  assert.equal(attempt.response.bodyTruncated, false);
  assert.ok(attempt.response.completedAt >= attempt.response.receivedAt);
  assert.ok(attempt.response.durationMs >= 0);

  // Network failure is captured, then rethrown to the provider.
  const errorEmits = [];
  const failing = createModelHttpCaptureRecorder({
    requestId: 'req-http-err',
    emit: (capture) => errorEmits.push(capture),
    baseFetch: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  await assert.rejects(() => failing.fetch('https://api.example.com/v1/chat', { method: 'POST', body: '{}' }));
  const failedCapture = errorEmits[errorEmits.length - 1];
  assert.equal(failedCapture.attempts[0].response.error, 'connect ECONNREFUSED');
  assert.equal(failedCapture.attempts[0].request.method, 'POST');

  // Providers without interceptable fetch fall back to payload + response status.
  const fallbackEmits = [];
  const fallback = createModelHttpCaptureRecorder({
    requestId: 'req-payload',
    emit: (capture) => fallbackEmits.push(capture),
  });
  fallback.recordPayload({ model: 'm', messages: [] });
  fallback.recordResponse({ status: 502, headers: { authorization: 'Bearer x', 'x-request-id': 'r1' } });
  const payloadCapture = fallbackEmits[fallbackEmits.length - 1];
  assert.equal(payloadCapture.capturedVia, 'payload');
  assert.ok(payloadCapture.requestPayload.includes('"model": "m"'));
  assert.equal(payloadCapture.response.status, 502);
  assert.equal(payloadCapture.response.headers.authorization, '[REDACTED]');
  assert.equal(payloadCapture.response.headers['x-request-id'], 'r1');
});

test('TraceManager attaches captured HTTP to the matching LLM span and respects privacy', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const session = '/tmp/http-capture.jsonl';
  const t0 = Date.now() - 5000;
  const capture = (requestId) => ({
    requestId,
    provider: 'openai',
    model: 'gpt-x',
    api: 'openai-completions',
    startedAt: t0 + 10,
    finishedAt: t0 + 400,
    capturedVia: 'fetch',
    attempts: [
      {
        request: {
          url: 'https://api.example.com/v1/chat?api_key=%5BREDACTED%5D',
          method: 'POST',
          headers: { authorization: '[REDACTED]', 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'hello sk-abcdefghijk123' }] }),
          startedAt: t0 + 10,
        },
        response: {
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'text/event-stream' },
          body: 'data: {"choices":[]}\n\n',
          receivedAt: t0 + 30,
          completedAt: t0 + 380,
          durationMs: 370,
        },
      },
    ],
    attemptsCount: 1,
  });
  service.promptSubmitted({ sessionKey: session, cwd: '/work', kind: 'prompt', content: 'hi', imageCount: 0, timestamp: t0 });
  emit(service, session, { type: 'agent_start' }, t0 + 1);
  emit(service, session, { type: 'turn_start' }, t0 + 2);
  service.modelRequestStart({
    sessionKey: session,
    piSessionId: 'pi-1',
    cwd: '/work',
    requestId: 'req-1',
    provider: 'openai',
    model: 'gpt-x',
    api: 'openai-completions',
    startedAt: t0 + 10,
  });
  // Capture arrives before message_start: must still attach once the LLM span exists.
  service.modelHttpCapture(capture('req-1'));
  emit(
    service,
    session,
    { type: 'message_start', message: { role: 'assistant', provider: 'openai', model: 'gpt-x', api: 'openai-completions', timestamp: t0 + 15 } },
    t0 + 15,
    snapshot({ provider: 'openai', model: 'gpt-x', api: 'openai-completions' }),
  );
  emit(
    service,
    session,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        provider: 'openai',
        model: 'gpt-x',
        timestamp: t0 + 15,
        durationMs: 300,
        stopReason: 'stop',
        usage: { input: 10, output: 5, totalTokens: 15 },
      },
    },
    t0 + 320,
  );
  emit(service, session, { type: 'turn_end', message: { stopReason: 'stop' }, toolResults: [] }, t0 + 330);
  emit(service, session, { type: 'agent_settled', aborted: false }, t0 + 340);
  await service.store.flushAll();

  const traceId = service.listTraces({ sessionId: session }).traces[0].traceId;
  const detail = service.getTraceDetail(traceId);
  const llm = detail.spans.find((span) => span.type === 'llm');
  assert.ok(llm.http, 'llm span carries the raw HTTP capture');
  assert.equal(llm.http.requestId, 'req-1');
  assert.equal(llm.http.attempts[0].response.status, 200);
  assert.equal(llm.metadata.httpStatus, 200);
  assert.equal(llm.metadata.httpAttempts, 1);
  assert.equal(llm.metadata.httpCapturedVia, 'fetch');
  assert.ok(llm.metadata.httpUrl.includes('api.example.com'));
  assert.ok(llm.http.attempts[0].request.body.includes('[REDACTED_API_KEY]'), 'secret text in body is redacted');
  assert.ok(!JSON.stringify(detail).includes('sk-abcdefghijk123'));
  assert.ok(detail.events.some((event) => event.eventType === 'llm.http'));
  const llmRecent = service.getLlmQuery({ sessionId: session }).recent[0];
  assert.equal(llmRecent.httpStatus, 200);
  assert.equal(llmRecent.httpAttempts, 1);
  assert.ok(llmRecent.httpUrl.includes('api.example.com'));

  // Capture arriving after the trace settled still updates persisted storage.
  const lateSession = '/tmp/http-late.jsonl';
  service.promptSubmitted({ sessionKey: lateSession, cwd: '/work', kind: 'prompt', content: 'late', imageCount: 0, timestamp: t0 });
  emit(service, lateSession, { type: 'agent_start' }, t0 + 1);
  emit(service, lateSession, { type: 'turn_start' }, t0 + 2);
  service.modelRequestStart({ sessionKey: lateSession, piSessionId: 'pi-2', cwd: '/work', requestId: 'req-late', provider: 'openai', model: 'gpt-x', api: 'openai-completions', startedAt: t0 + 10 });
  emit(service, lateSession, { type: 'message_start', message: { role: 'assistant', provider: 'openai', model: 'gpt-x', api: 'openai-completions', timestamp: t0 + 15 } }, t0 + 15, snapshot({ provider: 'openai', model: 'gpt-x', api: 'openai-completions' }));
  emit(service, lateSession, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], provider: 'openai', model: 'gpt-x', timestamp: t0 + 15, durationMs: 100, stopReason: 'stop', usage: { input: 1, output: 1, totalTokens: 2 } } }, t0 + 120);
  emit(service, lateSession, { type: 'turn_end', message: { stopReason: 'stop' }, toolResults: [] }, t0 + 125);
  emit(service, lateSession, { type: 'agent_settled', aborted: false }, t0 + 130);
  await service.store.flushAll();
  service.modelHttpCapture(capture('req-late'));
  await service.store.flushAll();
  const lateDetail = service.getTraceDetail(service.listTraces({ sessionId: lateSession }).traces[0].traceId);
  const lateLlm = lateDetail.spans.find((span) => span.type === 'llm');
  assert.equal(lateLlm.http.requestId, 'req-late');
  assert.equal(lateLlm.metadata.httpStatus, 200);

  // Privacy: disabling prompt payload saving omits HTTP request/response bodies.
  await service.updateSettings({ savePromptPayloads: false });
  const privateSession = '/tmp/http-private.jsonl';
  service.promptSubmitted({ sessionKey: privateSession, cwd: '/work', kind: 'prompt', content: 'private', imageCount: 0, timestamp: t0 });
  emit(service, privateSession, { type: 'agent_start' }, t0 + 1);
  emit(service, privateSession, { type: 'turn_start' }, t0 + 2);
  service.modelRequestStart({ sessionKey: privateSession, piSessionId: 'pi-3', cwd: '/work', requestId: 'req-private', provider: 'openai', model: 'gpt-x', api: 'openai-completions', startedAt: t0 + 10 });
  emit(service, privateSession, { type: 'message_start', message: { role: 'assistant', provider: 'openai', model: 'gpt-x', api: 'openai-completions', timestamp: t0 + 15 } }, t0 + 15, snapshot({ provider: 'openai', model: 'gpt-x', api: 'openai-completions' }));
  service.modelHttpCapture(capture('req-private'));
  emit(service, privateSession, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], provider: 'openai', model: 'gpt-x', timestamp: t0 + 15, durationMs: 100, stopReason: 'stop', usage: { input: 1, output: 1, totalTokens: 2 } } }, t0 + 120);
  emit(service, privateSession, { type: 'turn_end', message: { stopReason: 'stop' }, toolResults: [] }, t0 + 125);
  emit(service, privateSession, { type: 'agent_settled', aborted: false }, t0 + 130);
  await service.store.flushAll();
  const privateDetail = service.getTraceDetail(service.listTraces({ sessionId: privateSession }).traces[0].traceId);
  const privateLlm = privateDetail.spans.find((span) => span.type === 'llm');
  assert.equal(privateLlm.http.attempts[0].request.body, null);
  assert.equal(privateLlm.http.attempts[0].request.bodyOmitted, true);
  assert.equal(privateLlm.http.attempts[0].response.body, null);
  assert.equal(privateLlm.http.attempts[0].response.bodyOmitted, true);
  assert.equal(privateLlm.http.attempts[0].request.url.includes('api.example.com'), true);
  assert.ok(!JSON.stringify(privateDetail).includes('hello sk-abcdefghijk123'));
});


test('runtime streamSimple patch injects capturing fetch and forwards hooks without changing results', async () => {
  const starts = [];
  const captures = [];
  const calls = [];
  const runtime = {
    streamSimple(model, context, options) {
      calls.push({ model, context, options });
      return (async () => {
        const payload = { model: model.id, messages: [{ role: 'user', content: 'hello' }] };
        const next = await options.onPayload?.(payload, model);
        const finalPayload = next === undefined ? payload : next;
        const response = await options.fetch('https://api.example.com/v1/chat?token=secret', {
          method: 'POST',
          headers: { authorization: 'Bearer xyz', 'content-type': 'application/json' },
          body: JSON.stringify(finalPayload),
        });
        await options.onResponse?.({ status: response.status, headers: { 'x-request-id': 'r1' } }, model);
        return await response.text();
      })();
    },
  };
  bindRuntimeHttpCapture(runtime, 'pi-session-x', {
    sessionKey: '/tmp/s.jsonl',
    cwd: '/work',
    onModelRequestStart: (info) => starts.push(info),
    onModelHttpCapture: (capture) => captures.push(capture),
  });
  // Simulate a provider streamSimple that uses injected fetch/onPayload/onResponse.
  const result = await runtime.streamSimple(
    { id: 'model-x', provider: 'test', api: 'openai-completions' },
    {},
    {
      sessionId: 'pi-session-x',
      fetch: async () =>
        new Response('raw-response-body', { status: 200, headers: { 'x-request-id': 'r1' } }),
      onPayload: (payload) => ({ ...payload, temperature: 0 }),
      onResponse: () => undefined,
    },
  );
  assert.equal(result, 'raw-response-body');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].sessionKey, '/tmp/s.jsonl');
  assert.equal(starts[0].provider, 'test');
  assert.equal(starts[0].model, 'model-x');
  assert.equal(captures.length >= 1, true);
  const final = captures[captures.length - 1];
  assert.equal(final.requestId, starts[0].requestId);
  assert.equal(final.capturedVia, 'fetch');
  assert.equal(final.attempts[0].request.method, 'POST');
  assert.ok(!final.attempts[0].request.url.includes('secret'));
  assert.equal(final.attempts[0].request.headers.authorization, '[REDACTED]');
  assert.equal(final.attempts[0].request.body.includes('"temperature":0'), true, 'onPayload replacement is captured');
  assert.equal(final.attempts[0].response.status, 200);

  // Virtual models recurse; the outer virtual call is not captured separately.
  const before = starts.length;
  const virtualResult = await runtime.streamSimple(
    { id: 'virtual', provider: 'test', api: 'pi-virtual' },
    {},
    { sessionId: 'pi-session-x', fetch: async () => new Response('virtual-ok') },
  );
  assert.equal(virtualResult, 'virtual-ok');
  assert.equal(starts.length, before);

  // Interaction failures are contained: a throwing capture hook never fails
  // the provider call.
  const throwingRuntime = {
    streamSimple(model, context, options) {
      return options.fetch('https://api.example.com/v1/chat', { method: 'POST', body: '{}' }).then((r) => r.text());
    },
  };
  bindRuntimeHttpCapture(throwingRuntime, 'pi-throw', {
    sessionKey: 's',
    cwd: '/w',
    onModelRequestStart: () => {
      throw new Error('hook failed');
    },
    onModelHttpCapture: () => {
      throw new Error('hook failed');
    },
  });
  const text = await throwingRuntime.streamSimple(
    { id: 'm', provider: 'p', api: 'openai-completions' },
    {},
    {
      sessionId: 'pi-throw',
      fetch: async () => new Response('ok', { status: 200 }),
    },
  );
  assert.equal(typeof text, 'string');
});


function validDetailForIntegrity() {
  const T = 1_000_000;
  const usage = {
    usageId: 'u1',
    traceId: 'trace-integrity',
    spanId: 'llm-1',
    sessionId: '/tmp/s.jsonl',
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 15,
    estimatedCost: 0.001,
    currency: 'USD',
    usageSource: 'catalog-estimate',
    timestamp: T + 500,
  };
  return {
    trace: {
      traceId: 'trace-integrity',
      sessionId: '/tmp/s.jsonl',
      title: 'hi',
      input: 'hi',
      output: [{ type: 'text', text: 'ok' }],
      status: 'completed',
      startTime: T,
      endTime: T + 1000,
      duration: 1000,
      model: 'model-m',
      provider: 'provider-p',
      totalInputTokens: 10,
      totalOutputTokens: 5,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      totalTokens: 15,
      totalCost: 0.001,
      costSource: 'catalog-estimate',
      errorCount: 0,
      llmCalls: 1,
      toolCalls: 0,
    },
    spans: [
      { spanId: 'agent-1', traceId: 'trace-integrity', sessionId: '/tmp/s.jsonl', type: 'agent', name: 'Agent', status: 'completed', startTime: T, endTime: T + 1000, duration: 1000 },
      { spanId: 'turn-1', traceId: 'trace-integrity', parentSpanId: 'agent-1', sessionId: '/tmp/s.jsonl', type: 'turn', name: 'Turn 1', status: 'completed', startTime: T + 10, endTime: T + 990, duration: 980 },
      {
        spanId: 'llm-1',
        traceId: 'trace-integrity',
        parentSpanId: 'turn-1',
        sessionId: '/tmp/s.jsonl',
        type: 'llm',
        name: 'provider-p/model-m',
        status: 'completed',
        startTime: T + 20,
        endTime: T + 520,
        duration: 500,
        metadata: {
          provider: 'provider-p',
          model: 'model-m',
          api: 'openai-completions',
          contextSnapshotId: 'snap-1',
          ttftMs: 100,
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, estimatedCost: 0.001, currency: 'USD', usageSource: 'catalog-estimate' },
        },
        http: {
          requestId: 'req-1',
          provider: 'provider-p',
          model: 'model-m',
          api: 'openai-completions',
          startedAt: T + 20,
          finishedAt: T + 520,
          capturedVia: 'fetch',
          attempts: [
            {
              request: {
                url: 'https://api.example.com/v1/chat/completions',
                method: 'POST',
                headers: { authorization: '[REDACTED]' },
                body: JSON.stringify({ model: 'model-m', messages: [{ role: 'user', content: 'hi' }], tools: [] }),
                startedAt: T + 20,
              },
              response: {
                status: 200,
                headers: {},
                body: 'data: {"usage":{"total_tokens":15}}\n\n',
                receivedAt: T + 40,
                completedAt: T + 520,
                durationMs: 500,
              },
            },
          ],
        },
      },
      { spanId: 'ctx-1', traceId: 'trace-integrity', parentSpanId: 'llm-1', sessionId: '/tmp/s.jsonl', type: 'context', name: 'Context Snapshot', status: 'completed', startTime: T + 20, endTime: T + 20, duration: 0, metadata: { snapshotId: 'snap-1' } },
    ],
    events: [],
    contextSnapshots: [
      {
        snapshotId: 'snap-1',
        traceId: 'trace-integrity',
        spanId: 'ctx-1',
        sessionId: '/tmp/s.jsonl',
        timestamp: T + 20,
        provider: 'provider-p',
        model: 'model-m',
        systemPrompt: '',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: [],
        captureLevel: 'pre-request',
        source: 'pi-session',
      },
    ],
    toolExecutions: [],
    usage: [usage],
  };
}

test('trace integrity checks pass on a consistent trace and flag seeded problems', () => {
  const valid = validDetailForIntegrity();
  const ok = checkTraceIntegrity(valid);
  assert.equal(ok.ok, true, JSON.stringify(ok.issues));
  assert.equal(ok.errorCount, 0);
  assert.equal(ok.warningCount, 0);
  assert.equal(usageTotalFromResponseBody('data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n'), 15);
  // Anthropic SSE splits usage: input_tokens in message_start, final output_tokens in message_delta.
  assert.equal(
    usageTotalFromResponseBody(
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"output_tokens":1,"cache_read_input_tokens":100,"cache_creation_input_tokens":10}}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":15}}\n\n',
    ),
    150,
  );

  const broken = structuredClone(valid);
  broken.spans[1].parentSpanId = 'missing-parent';
  broken.trace.totalTokens = 99;
  broken.spans[1].status = 'running';
  broken.spans.push({
    spanId: 'tool-orphan',
    traceId: 'trace-integrity',
    parentSpanId: 'turn-1',
    sessionId: '/tmp/s.jsonl',
    type: 'tool',
    name: 'read',
    status: 'completed',
    startTime: T_OFFSET,
    endTime: T_OFFSET + 100,
    duration: 100,
  });
  broken.spans[2].http.attempts[0].response.status = 500;
  broken.spans[2].http.attempts[0].response.body = 'data: {"usage":{"total_tokens":99}}\n\n';
  const bad = checkTraceIntegrity(broken);
  const codes = new Set(bad.issues.map((issue) => issue.code));
  assert.equal(bad.ok, false);
  assert.ok(codes.has('broken-parent'));
  assert.ok(codes.has('token-total-mismatch'));
  assert.ok(codes.has('running-span-in-finished-trace'));
  assert.ok(codes.has('tool-span-without-execution'));
  assert.ok(codes.has('http-status-mismatch'));
  assert.ok(codes.has('http-usage-mismatch'));
});

const T_OFFSET = 1_005_000;

test('trace integrity covers structural, HTTP, LLM metadata and tool pairing scenarios', () => {
  const T = 1_000_000;
  const base = () => structuredClone(validDetailForIntegrity());
  const issuesOf = (detail) => checkTraceIntegrity(detail).issues;
  const codesOf = (detail) => new Set(issuesOf(detail).map((issue) => issue.code));

  // Retried HTTP: an earlier 500 followed by a successful final attempt is only a warning.
  let detail = base();
  const finalResponse = structuredClone(detail.spans[2].http.attempts[0].response);
  detail.spans[2].http.attempts = [
    {
      request: structuredClone(detail.spans[2].http.attempts[0].request),
      response: {
        status: 500,
        statusText: 'Internal Server Error',
        headers: {},
        body: '{"error":"overloaded"}',
        receivedAt: T + 40,
        completedAt: T + 120,
        durationMs: 100,
      },
    },
    {
      request: structuredClone(detail.spans[2].http.attempts[0].request),
      response: finalResponse,
    },
  ];
  let summary = checkTraceIntegrity(detail);
  assert.ok(summary.issues.some((i) => i.code === 'http-retried-after-error' && i.severity === 'warning'));
  assert.ok(!summary.issues.some((i) => i.code === 'http-status-mismatch'));
  assert.equal(summary.errorCount, 0);

  // Final 500 with a failed LLM span is consistent (no status mismatch).
  detail = base();
  detail.spans[2].status = 'failed';
  detail.spans[2].http.attempts[0].response.status = 500;
  detail.spans[2].http.attempts[0].response.body = '{"error":"bad"}';
  assert.ok(!codesOf(detail).has('http-status-mismatch'));

  // HTTP body truncation, missing response, model/messages/tools mismatches, usage mismatch.
  detail = base();
  detail.spans[2].http.attempts[0].response.bodyTruncated = true;
  assert.ok(codesOf(detail).has('http-body-truncated'));

  detail = base();
  delete detail.spans[2].http.attempts[0].response;
  assert.ok(codesOf(detail).has('http-response-missing'));

  detail = base();
  detail.spans[2].http.attempts[0].request.body = JSON.stringify({
    model: 'other-model',
    messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }],
    tools: [{ type: 'function', function: { name: 'read' } }],
  });
  const mismatches = codesOf(detail);
  assert.ok(mismatches.has('http-model-mismatch'));
  assert.ok(mismatches.has('http-messages-mismatch'));
  assert.ok(mismatches.has('http-tools-mismatch'));

  detail = base();
  detail.spans[2].http.attempts[0].response.body = 'data: {"usage":{"total_tokens":99}}\n\n';
  assert.ok(codesOf(detail).has('http-usage-mismatch'));

  detail = base();
  delete detail.spans[2].http;
  assert.ok(codesOf(detail).has('no-http-capture'));

  detail = base();
  detail.spans[2].http = { ...detail.spans[2].http, capturedVia: 'payload', attempts: [] };
  assert.ok(codesOf(detail).has('http-payload-fallback'));

  detail = base();
  detail.spans[2].http = { ...detail.spans[2].http, capturedVia: 'fetch', attempts: [] };
  assert.ok(codesOf(detail).has('http-fetch-without-attempts'));

  detail = base();
  detail.spans[2].http = { ...detail.spans[2].http, capturedVia: 'none', attempts: [] };
  assert.ok(codesOf(detail).has('http-capture-empty'));

  // LLM metadata: missing snapshot reference, dangling snapshot, missing usage, unmatched tool call.
  detail = base();
  delete detail.spans[2].metadata.contextSnapshotId;
  assert.ok(codesOf(detail).has('no-context-snapshot'));

  detail = base();
  detail.spans[2].metadata.contextSnapshotId = 'snap-missing';
  assert.ok(codesOf(detail).has('missing-context-snapshot'));

  detail = base();
  delete detail.spans[2].metadata.usage;
  assert.ok(codesOf(detail).has('llm-usage-missing'));

  detail = base();
  detail.spans[2].output = [{ type: 'toolCall', id: 'call-unmatched' }];
  assert.ok(codesOf(detail).has('tool-call-without-span'));

  // Tool pairing: status mismatch, span without execution, execution without span + missing error.
  detail = base();
  detail.spans.push({
    spanId: 'tool-1', traceId: 'trace-integrity', parentSpanId: 'turn-1', sessionId: '/tmp/s.jsonl',
    type: 'tool', name: 'read', status: 'completed', startTime: T + 100, endTime: T + 200, duration: 100,
  });
  detail.toolExecutions.push({
    toolExecutionId: 'te-1', traceId: 'trace-integrity', spanId: 'tool-1', sessionId: '/tmp/s.jsonl',
    toolName: 'read', status: 'failed', error: { message: 'boom' }, startTime: T + 100, endTime: T + 200, duration: 100,
  });
  assert.ok(codesOf(detail).has('tool-status-mismatch'));

  detail = base();
  detail.spans.push({
    spanId: 'tool-1', traceId: 'trace-integrity', parentSpanId: 'turn-1', sessionId: '/tmp/s.jsonl',
    type: 'tool', name: 'read', status: 'completed', startTime: T + 100, endTime: T + 200, duration: 100,
  });
  assert.ok(codesOf(detail).has('tool-span-without-execution'));

  detail = base();
  detail.toolExecutions.push({
    toolExecutionId: 'te-ghost', traceId: 'trace-integrity', spanId: 'span-missing', sessionId: '/tmp/s.jsonl',
    toolName: 'bash', status: 'failed', startTime: T + 100, endTime: T + 200, duration: 100,
  });
  const ghost = codesOf(detail);
  assert.ok(ghost.has('tool-execution-without-span'));
  assert.ok(ghost.has('tool-error-missing'));

  detail = base();
  detail.spans.push({
    spanId: 'tool-running', traceId: 'trace-integrity', parentSpanId: 'turn-1', sessionId: '/tmp/s.jsonl',
    type: 'tool', name: 'bash', status: 'running', startTime: T + 100, endTime: T + 200, duration: 100,
  });
  detail.toolExecutions.push({
    toolExecutionId: 'te-running', traceId: 'trace-integrity', spanId: 'tool-running', sessionId: '/tmp/s.jsonl',
    toolName: 'bash', status: 'running', input: {}, startTime: T + 100,
  });
  const running = codesOf(detail);
  assert.ok(running.has('running-span-in-finished-trace'));
  assert.ok(running.has('running-tool-in-finished-trace'));

  // Structural anomalies.
  detail = base();
  detail.spans.push({
    spanId: 'agent-2', traceId: 'trace-integrity', sessionId: '/tmp/s.jsonl',
    type: 'agent', name: 'Agent 2', status: 'completed', startTime: T, endTime: T + 500, duration: 500,
  });
  assert.ok(codesOf(detail).has('multiple-agent-spans'));

  detail = base();
  detail.spans[1].parentSpanId = 'missing-parent';
  assert.ok(codesOf(detail).has('broken-parent'));

  detail = base();
  detail.spans[0].parentSpanId = 'turn-1';
  assert.ok(codesOf(detail).has('parent-cycle'));

  detail = base();
  detail.spans[0].traceId = 'trace-other';
  const cross = codesOf(detail);
  assert.ok(cross.has('span-trace-mismatch'));
  assert.ok(cross.has('cross-trace-parent'));

  detail = base();
  detail.spans[0].duration = -5;
  assert.ok(codesOf(detail).has('negative-duration'));

  detail = base();
  detail.spans[0].startTime = T + 600; // turn child starts at T+10, >500ms before its parent
  assert.ok(codesOf(detail).has('child-before-parent'));

  detail = base();
  detail.spans[1].endTime = T + 1600; // turn ends >500ms after agent parent ends
  assert.ok(codesOf(detail).has('child-after-parent-end'));

  detail = base();
  detail.spans[3].startTime = T - 600; // context span starts before the trace
  assert.ok(codesOf(detail).has('span-before-trace-start'));

  // Cost and missing usage records.
  detail = base();
  detail.trace.totalCost = 0.5;
  assert.ok(codesOf(detail).has('cost-total-mismatch'));

  detail = base();
  detail.usage = [];
  detail.trace.totalInputTokens = 0;
  detail.trace.totalOutputTokens = 0;
  detail.trace.totalTokens = 0;
  detail.trace.totalCost = 0;
  assert.ok(codesOf(detail).has('missing-usage-records'));
});

test('evaluation parser clamps scores, normalizes dimensions and filters issues', () => {
  const parsed = parseEvaluationResponse(
    '{"overallScore":7.26,"summary":"  summary  ","dimensions":[{"id":"x","score":-2,"reason":"r"},{"id":"correctness","label":"自定义标签","score":4.567}],"issues":[" ok ","",3]}',
  );
  assert.equal(parsed.overallScore, 5);
  assert.equal(parsed.summary, 'summary');
  assert.equal(parsed.dimensions.length, 2);
  assert.equal(parsed.dimensions[0].score, 0);
  assert.equal(parsed.dimensions[0].label, 'x');
  assert.equal(parsed.dimensions[1].score, 4.6);
  assert.equal(parsed.dimensions[1].label, '自定义标签');
  assert.deepEqual(parsed.issues, ['ok']);

  const minimal = parseEvaluationResponse('{"overallScore":2.5,"summary":""}');
  assert.equal(minimal.dimensions.length, 0);
  assert.equal(minimal.summary, '（模型未提供总结）');
  assert.equal(minimal.issues, undefined);
  assert.throws(() => parseEvaluationResponse('{"summary":"no score"}'), /缺少有效分数/);
  assert.throws(() => parseEvaluationResponse('oops'), /JSON/);
});

test('AI evaluation guards concurrency and preserves human feedback given while evaluating', async (t) => {
  const dir = tempDir(t);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const service = new ObservabilityService(dir, {
    async complete() {
      await gate;
      return { text: JSON.stringify({ overallScore: 4, summary: '并发完成' }), model: 'judge-model' };
    },
  });
  await service.init();
  runHappyPath(service);
  await service.store.flushAll();
  const traceId = service.listTraces({}).traces[0].traceId;

  const first = service.evaluateTrace(traceId);
  await assert.rejects(() => service.evaluateTrace(traceId), /正在评估中/);
  const feedback = await service.setTraceFeedback(traceId, { rating: 'down', note: '评估期间的人工评价' });
  assert.equal(feedback.evaluation.human.rating, 'down');
  release();
  const result = await first;
  assert.equal(result.evaluation.ai.status, 'completed');
  assert.equal(result.evaluation.ai.overallScore, 4);
  assert.equal(result.evaluation.human.rating, 'down', 'feedback saved mid-evaluation survives completion');
  assert.equal(result.evaluation.human.note, '评估期间的人工评价');
  await service.store.flushAll();
  const persisted = service.getTraceDetail(traceId).trace.evaluation;
  assert.equal(persisted.ai.overallScore, 4);
  assert.equal(persisted.human.rating, 'down');
});

test('failed re-evaluation keeps the previous AI evaluation and human feedback', async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  const service = new ObservabilityService(dir, {
    async complete() {
      calls += 1;
      if (calls === 1) {
        return { text: JSON.stringify({ overallScore: 4.5, summary: '第一次' }), model: 'judge-model' };
      }
      if (calls === 2) throw new Error('network down');
      return { text: 'not json at all', model: 'judge-model' };
    },
  });
  await service.init();
  runHappyPath(service);
  await service.store.flushAll();
  const traceId = service.listTraces({}).traces[0].traceId;
  await service.evaluateTrace(traceId);
  await service.setTraceFeedback(traceId, { rating: 'up', note: '保留备注' });

  await assert.rejects(() => service.evaluateTrace(traceId), /AI 评估失败：network down/);
  let evaluation = service.getTraceDetail(traceId).trace.evaluation;
  assert.equal(evaluation.ai.overallScore, 4.5);
  assert.equal(evaluation.ai.summary, '第一次');
  assert.equal(evaluation.human.rating, 'up');

  await assert.rejects(() => service.evaluateTrace(traceId), /模型没有返回 JSON 格式的评估结果/);
  evaluation = service.getTraceDetail(traceId).trace.evaluation;
  assert.equal(evaluation.ai.overallScore, 4.5);
  assert.equal(evaluation.human.note, '保留备注');
});

test('evaluation prompt caps oversized evidence and summarizes truncated tool payloads', () => {
  const detail = validDetailForIntegrity();
  detail.trace.input = 'i'.repeat(50_000);
  detail.trace.output = [{ type: 'text', text: 'o'.repeat(50_000) }];
  detail.toolExecutions.push({
    toolExecutionId: 'te-big', traceId: detail.trace.traceId, spanId: 'llm-1', sessionId: '/tmp/s.jsonl',
    toolName: 'bash', status: 'completed', input: 'x'.repeat(5_000), output: 'y'.repeat(5_000),
    startTime: 1_000_000, endTime: 1_000_100, duration: 100,
  });
  const prompt = buildEvaluationPrompt(detail);
  assert.ok(prompt.length <= 18_000, `prompt stays capped (got ${prompt.length})`);
  assert.ok(prompt.includes('## 用户请求'));
  assert.ok(prompt.includes('## 最终回答'));
  assert.ok(prompt.includes('bash'));
});

test('evaluation prompt includes evidence and parser tolerates fenced JSON', () => {
  const detail = validDetailForIntegrity();
  const prompt = buildEvaluationPrompt(detail);
  assert.ok(prompt.includes('## 用户请求'));
  assert.ok(prompt.includes('hi'));
  assert.ok(prompt.includes('## 最终回答'));
  assert.ok(prompt.includes('ok'));
  assert.ok(prompt.includes('## 链路自检'));
  const parsed = parseEvaluationResponse(
    '```json\n{"overallScore":4.5,"summary":"good","dimensions":[{"id":"correctness","score":4,"reason":"ok"},{"id":"clarity","score":5}],"issues":["minor"]}\n```',
  );
  assert.equal(parsed.overallScore, 4.5);
  assert.equal(parsed.summary, 'good');
  assert.equal(parsed.dimensions.length, 2);
  assert.equal(parsed.dimensions[0].label, '正确性');
  assert.deepEqual(parsed.issues, ['minor']);
  assert.throws(() => parseEvaluationResponse('not json'), /JSON/);
  assert.throws(() => parseEvaluationResponse('{"summary":"no score"}'), /分数/);
  const derived = parseEvaluationResponse(
    '{"summary":"avg","dimensions":[{"id":"a","score":4},{"id":"b","score":3}]}',
  );
  assert.equal(derived.overallScore, 3.5);
});

test('AI evaluation stores scores and human feedback, and reports quality stats', async (t) => {
  const dir = tempDir(t);
  let receivedPrompt = '';
  const evaluator = {
    async complete(input) {
      receivedPrompt = input.prompt;
      return {
        text: JSON.stringify({
          overallScore: 4.5,
          summary: '回答完整且正确',
          dimensions: [
            { id: 'task_completion', label: '任务完成度', score: 5, reason: '完成了请求' },
            { id: 'correctness', label: '正确性', score: 4, reason: '基本正确' },
          ],
          issues: ['小问题'],
        }),
        model: 'judge-model',
        usage: { inputTokens: 100, outputTokens: 50 },
      };
    },
  };
  const service = new ObservabilityService(dir, evaluator);
  await service.init();
  runHappyPath(service);
  await service.store.flushAll();
  const traceId = service.listTraces({}).traces[0].traceId;
  const result = await service.evaluateTrace(traceId);
  assert.ok(receivedPrompt.includes('Fix the bug'));
  assert.ok(receivedPrompt.includes('Done. The bug is fixed.'));
  assert.equal(result.evaluation.ai.status, 'completed');
  assert.equal(result.evaluation.ai.overallScore, 4.5);
  assert.equal(result.evaluation.ai.model, 'judge-model');
  assert.equal(result.evaluation.ai.dimensions.length, 2);
  await service.store.flushAll();

  const feedback = await service.setTraceFeedback(traceId, { rating: 'up', note: '  很有帮助  ' });
  assert.equal(feedback.evaluation.human.rating, 'up');
  assert.equal(feedback.evaluation.human.note, '很有帮助');
  assert.equal(feedback.evaluation.ai.overallScore, 4.5, 'feedback keeps AI evaluation');
  await service.store.flushAll();

  const reopened = new ObservabilityService(dir, evaluator);
  await reopened.init();
  const persisted = reopened.getTraceDetail(traceId);
  assert.equal(persisted.trace.evaluation.ai.overallScore, 4.5);
  assert.equal(persisted.trace.evaluation.human.rating, 'up');
  assert.equal(persisted.trace.evaluation.human.note, '很有帮助');

  const stats = service.getUsageStats({});
  assert.equal(stats.quality.aiEvaluated, 1);
  assert.equal(stats.quality.avgAiScore, 4.5);
  assert.equal(stats.quality.humanUp, 1);
  assert.equal(stats.quality.humanDown, 0);

  // Missing evaluator and missing payload produce clear errors.
  const noEvaluator = new ObservabilityService(tempDir(t));
  await noEvaluator.init();
  runHappyPath(noEvaluator);
  await noEvaluator.store.flushAll();
  await assert.rejects(
    () => noEvaluator.evaluateTrace(noEvaluator.listTraces({}).traces[0].traceId),
    /未配置可用的 AI 模型/,
  );
  await service.updateSettings({ savePromptPayloads: false });
  const privateSession = '/tmp/eval-private.jsonl';
  service.promptSubmitted({ sessionKey: privateSession, cwd: '/work', kind: 'prompt', content: 'x', imageCount: 0, timestamp: Date.now() });
  emit(service, privateSession, { type: 'agent_start' }, Date.now() + 1);
  emit(service, privateSession, { type: 'turn_start' }, Date.now() + 2);
  emit(service, privateSession, { type: 'agent_settled', aborted: false }, Date.now() + 3);
  await service.store.flushAll();
  const privateId = service.listTraces({ sessionId: privateSession }).traces[0].traceId;
  await assert.rejects(() => service.evaluateTrace(privateId), /未保存 Prompt 或回答内容/);
  // Image-only requests remain unevaluable when payload saving is disabled.
  const privateImageSession = '/tmp/eval-private-image.jsonl';
  service.promptSubmitted({ sessionKey: privateImageSession, cwd: '/work', kind: 'prompt', content: '', imageCount: 1, timestamp: Date.now() });
  emit(service, privateImageSession, { type: 'agent_start' }, Date.now() + 1);
  emit(service, privateImageSession, { type: 'turn_start' }, Date.now() + 2);
  emit(service, privateImageSession, { type: 'agent_settled', aborted: false }, Date.now() + 3);
  await service.store.flushAll();
  const privateImageId = service.listTraces({ sessionId: privateImageSession }).traces[0].traceId;
  await assert.rejects(() => service.evaluateTrace(privateImageId), /未保存 Prompt 或回答内容/);

  const failing = new ObservabilityService(tempDir(t), {
    async complete() {
      throw new Error('upstream 500');
    },
  });
  await failing.init();
  runHappyPath(failing);
  await failing.store.flushAll();
  const failingId = failing.listTraces({}).traces[0].traceId;
  await assert.rejects(() => failing.evaluateTrace(failingId), /AI 评估失败：upstream 500/);
});

test('settings validation and clearTraceData', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const updated = await service.updateSettings({ retentionDays: -5, maxTraces: 999999, enabled: true });
  assert.equal(updated.retentionDays, 0);
  assert.equal(updated.maxTraces, 10000);
  runHappyPath(service);
  await service.store.flushAll();
  assert.equal(service.listTraces({}).total, 1);
  const cleared = await service.clearTraceData();
  assert.equal(cleared.cleared, 1);
  assert.equal(service.listTraces({}).total, 0);
});


test('AI evaluation handles image-only prompts and runs without a final answer', async (t) => {
  const dir = tempDir(t);
  let receivedPrompt = '';
  const evaluator = {
    async complete(input) {
      receivedPrompt = input.prompt;
      return {
        text: JSON.stringify({ overallScore: 3.5, summary: '可评估' }),
        model: 'judge-model',
      };
    },
  };
  const service = new ObservabilityService(dir, evaluator);
  await service.init();
  const t0 = BASE;

  // Image-only prompt: trace.input is an empty string, the image lives in the snapshot.
  const imageSession = '/tmp/eval-image.jsonl';
  service.promptSubmitted({
    sessionKey: imageSession,
    piSessionId: 'pi-image',
    cwd: '/work',
    sessionFile: imageSession,
    kind: 'prompt',
    content: '',
    imageCount: 1,
    timestamp: t0,
  });
  emit(service, imageSession, { type: 'agent_start' }, t0 + 1);
  emit(service, imageSession, { type: 'turn_start' }, t0 + 2);
  emit(
    service,
    imageSession,
    {
      type: 'message_start',
      message: { role: 'assistant', provider: 'anthropic', model: 'claude-sonnet', api: 'anthropic-messages', timestamp: t0 + 5 },
    },
    t0 + 5,
    snapshot({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '' },
            { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
          ],
        },
      ],
    }),
  );
  emit(
    service,
    imageSession,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '请告诉我需要做什么' }],
        provider: 'anthropic',
        model: 'claude-sonnet',
        timestamp: t0 + 5,
        durationMs: 10,
        stopReason: 'stop',
        usage: { input: 1, output: 1, totalTokens: 2 },
      },
    },
    t0 + 20,
  );
  emit(service, imageSession, { type: 'turn_end', message: { stopReason: 'stop' }, toolResults: [] }, t0 + 21);
  emit(service, imageSession, { type: 'agent_settled', aborted: false }, t0 + 22);
  await service.store.flushAll();
  const imageId = service.listTraces({ sessionId: imageSession }).traces[0].traceId;
  const imageDetail = service.getTraceDetail(imageId);
  assert.equal(imageDetail.trace.input, '');
  assert.equal(extractTraceInputText(imageDetail), '（用户发送了 1 张图片，没有文字说明）');
  const imageResult = await service.evaluateTrace(imageId);
  assert.equal(imageResult.evaluation.ai.status, 'completed');
  assert.ok(receivedPrompt.includes('1 张图片'), 'prompt describes the image-only request');
  assert.ok(receivedPrompt.includes('请告诉我需要做什么'));

  // Run that ended without any final assistant answer can still be evaluated.
  const noAnswerSession = '/tmp/eval-no-answer.jsonl';
  service.promptSubmitted({
    sessionKey: noAnswerSession,
    piSessionId: 'pi-no-answer',
    cwd: '/work',
    sessionFile: noAnswerSession,
    kind: 'prompt',
    content: 'Only a question',
    imageCount: 0,
    timestamp: t0 + 100,
  });
  emit(service, noAnswerSession, { type: 'agent_start' }, t0 + 101);
  emit(service, noAnswerSession, { type: 'turn_start' }, t0 + 102);
  emit(service, noAnswerSession, { type: 'agent_settled', aborted: false }, t0 + 103);
  await service.store.flushAll();
  const noAnswerId = service.listTraces({ sessionId: noAnswerSession }).traces[0].traceId;
  const noAnswerResult = await service.evaluateTrace(noAnswerId);
  assert.equal(noAnswerResult.evaluation.ai.status, 'completed');
  assert.ok(receivedPrompt.includes('Only a question'));
  assert.ok(receivedPrompt.includes('没有最终回答'));
});

test('mergeSseResponse: Anthropic Messages stream becomes a complete message', () => {
  const body = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-sonnet","content":[],"stop_reason":null,"usage":{"input_tokens":100,"output_tokens":1,"cache_read_input_tokens":40}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Let me "}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"read the file."}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read","input":{}}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"a.txt\\"}"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":1}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":20}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n');
  const merged = mergeSseResponse(body);
  assert.equal(merged.ok, true);
  assert.equal(merged.format, 'anthropic-messages');
  assert.equal(merged.chunkCount, 11);
  const msg = merged.data;
  assert.equal(msg.id, 'msg_1');
  assert.equal(msg.model, 'claude-sonnet');
  assert.equal(msg.stop_reason, 'tool_use');
  assert.equal(msg.content.length, 2);
  assert.equal(msg.content[0].type, 'text');
  assert.equal(msg.content[0].text, 'Let me read the file.');
  assert.equal(msg.content[1].type, 'tool_use');
  assert.equal(msg.content[1].name, 'read');
  assert.deepEqual(msg.content[1].input, { path: 'a.txt' });
  // message_start usage keeps cache reads; message_delta overwrites output tokens.
  assert.equal(msg.usage.input_tokens, 100);
  assert.equal(msg.usage.output_tokens, 20);
  assert.equal(msg.usage.cache_read_input_tokens, 40);
});

test('mergeSseResponse: OpenAI Chat Completions chunks merge content, reasoning and tool calls', () => {
  const chunk = (payload) => `data: ${JSON.stringify(payload)}\n\n`;
  const body = [
    chunk({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek/deepseek-flash', system_fingerprint: 'fp_1', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }),
    chunk({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek/deepseek-flash', choices: [{ index: 0, delta: { reasoning_content: 'think ' }, finish_reason: null }] }),
    chunk({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek/deepseek-flash', choices: [{ index: 0, delta: { reasoning_content: 'more' }, finish_reason: null }] }),
    chunk({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek/deepseek-flash', choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] }),
    chunk({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek/deepseek-flash', choices: [{ index: 0, delta: { content: 'world' }, finish_reason: null }] }),
    chunk({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek/deepseek-flash', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"cmd":' } }] }, finish_reason: null }] }),
    chunk({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek/deepseek-flash', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] }, finish_reason: null }] }),
    chunk({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek/deepseek-flash', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    chunk({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek/deepseek-flash', choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
    'data: [DONE]\n\n',
  ].join('');
  const merged = mergeSseResponse(body);
  assert.equal(merged.ok, true);
  assert.equal(merged.format, 'openai-completions');
  assert.equal(merged.chunkCount, 9);
  const res = merged.data;
  assert.equal(res.id, 'chatcmpl-1');
  assert.equal(res.object, 'chat.completion');
  assert.equal(res.model, 'deepseek/deepseek-flash');
  assert.equal(res.system_fingerprint, 'fp_1');
  const choice = res.choices[0];
  assert.equal(choice.message.role, 'assistant');
  assert.equal(choice.message.content, 'Hello world');
  assert.equal(choice.message.reasoning_content, 'think more');
  assert.equal(choice.finish_reason, 'tool_calls');
  assert.equal(choice.message.tool_calls[0].id, 'call_1');
  assert.equal(choice.message.tool_calls[0].function.name, 'bash');
  assert.deepEqual(JSON.parse(choice.message.tool_calls[0].function.arguments), { cmd: 'ls' });
  assert.equal(res.usage.total_tokens, 15);
});

test('mergeSseResponse: OpenAI Responses and Google streams merge, unknown formats fail cleanly', () => {
  const responsesBody = [
    'event: response.created',
    'data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress","output":[]}}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"Hi"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Hi"}]}]}}',
    '',
  ].join('\n');
  const responses = mergeSseResponse(responsesBody);
  assert.equal(responses.ok, true);
  assert.equal(responses.format, 'openai-responses');
  assert.equal(responses.data.id, 'resp_1');
  assert.equal(responses.data.status, 'completed');
  assert.equal(responses.data.output[0].content[0].text, 'Hi');

  const googleBody = [
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hel"}]},"index":0}],"modelVersion":"gemini-2.0","responseId":"g-1"}',
    '',
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"lo"}]},"finishReason":"STOP","index":0}],"usageMetadata":{"totalTokenCount":7}}',
    '',
  ].join('\n');
  const google = mergeSseResponse(googleBody);
  assert.equal(google.ok, true);
  assert.equal(google.format, 'google-generative-ai');
  assert.equal(google.data.candidates[0].content.parts[0].text, 'Hello');
  assert.equal(google.data.candidates[0].finishReason, 'STOP');
  assert.equal(google.data.usageMetadata.totalTokenCount, 7);

  const unknown = mergeSseResponse('data: {"hello":"world"}\n\n');
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /未识别/);
  const empty = mergeSseResponse('event: ping\n\n');
  assert.equal(empty.ok, false);
});

test('estimateTokens is a rough CJK-aware heuristic', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('打开网页'), 4);
  const out = estimateContentOutput([
    { type: 'text', text: 'hello world' },
    { type: 'image', data: 'A'.repeat(10_000), mimeType: 'image/png' },
  ]);
  assert.equal(out.images, 1);
  assert.equal(out.textChars, 'hello world'.length);
  assert.equal(out.tokensEst, estimateTokens('hello world'));
});

test('tool result details feed the trace: browser fields, truncation, child ops, token estimate', async (t) => {
  const dir = tempDir(t);
  const service = new ObservabilityService(dir);
  await service.init();
  const session = '/tmp/browser-telemetry.jsonl';
  const t0 = Date.now() - 5000;
  service.promptSubmitted({
    sessionKey: session,
    cwd: '/work',
    kind: 'prompt',
    content: 'open the site',
    imageCount: 0,
    timestamp: t0,
  });
  emit(service, session, { type: 'agent_start' }, t0 + 1);
  emit(service, session, { type: 'turn_start' }, t0 + 2);
  emit(
    service,
    session,
    { type: 'message_start', message: { role: 'assistant', provider: 'p', model: 'm', api: 'api', timestamp: t0 + 3 } },
    t0 + 3,
    snapshot(),
  );
  emit(
    service,
    session,
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'b1', name: 'browser_navigate', arguments: { url: 'https://example.com' } },
          { type: 'toolCall', id: 'r1', name: 'read', arguments: { path: 'a.ts' } },
        ],
        provider: 'p',
        model: 'm',
        timestamp: t0 + 3,
        durationMs: 50,
        stopReason: 'toolUse',
        usage: { input: 10, output: 5, totalTokens: 15 },
      },
    },
    t0 + 60,
  );
  emit(
    service,
    session,
    { type: 'tool_execution_start', toolCallId: 'b1', toolName: 'browser_navigate', args: { url: 'https://example.com' } },
    t0 + 70,
  );
  emit(
    service,
    session,
    { type: 'tool_execution_start', toolCallId: 'r1', toolName: 'read', args: { path: 'a.ts' } },
    t0 + 75,
  );
  emit(
    service,
    session,
    {
      type: 'tool_execution_end',
      toolCallId: 'b1',
      toolName: 'browser_navigate',
      result: {
        content: [{ type: 'text', text: '已打开 https://example.com — Example Domain\n\n可交互元素:\n[1] link "More information"' }],
        details: {
          __contract: { truncated: true, imagesDropped: 0, outputChars: 999 },
          observability: {
            browser: {
              site: 'example.com',
              tabId: 't1',
              authKind: null,
              injectedNotes: { count: 1, ids: ['n1'], chars: 20 },
              recipeHints: ['搜索'],
              pageText: 'SHOULD_NOT_BE_STORED',
            },
            ops: [
              { name: 'browser.load', ms: 120 },
              { name: 'browser.snapshot', ms: 30 },
              { name: 'browser.memory-inject', ms: 1, meta: '1 条 · 20 字' },
            ],
          },
        },
      },
      isError: false,
      durationMs: 200,
    },
    t0 + 270,
  );
  emit(
    service,
    session,
    {
      type: 'tool_execution_end',
      toolCallId: 'r1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'const a = 1;' }] },
      isError: false,
      durationMs: 40,
    },
    t0 + 280,
  );
  emit(service, session, { type: 'turn_end', message: { stopReason: 'toolUse' }, toolResults: [] }, t0 + 290);
  emit(service, session, { type: 'agent_settled', aborted: false }, t0 + 300);
  await service.store.flushAll();

  const trace = service.listTraces({ sessionId: session }).traces[0];
  const detail = service.getTraceDetail(trace.traceId);
  const browserSpan = detail.spans.find((span) => span.name === 'browser_navigate');
  assert.equal(browserSpan.metadata.outputTokensEst > 0, true);
  assert.equal(browserSpan.metadata.truncated, true, 'contract truncation reaches the trace');
  assert.equal(browserSpan.metadata.browser.site, 'example.com');
  assert.equal(browserSpan.metadata.browser.tabId, 't1');
  assert.deepEqual(browserSpan.metadata.browser.injectedNotes.ids, ['n1']);
  assert.deepEqual(browserSpan.metadata.browser.recipeHints, ['搜索']);
  assert.equal('pageText' in browserSpan.metadata.browser, false, 'unknown/sensitive details are dropped');
  assert.equal(JSON.stringify(browserSpan.metadata).includes('SHOULD_NOT_BE_STORED'), false);
  const browserExec = detail.toolExecutions.find((item) => item.spanId === browserSpan.spanId);
  assert.equal(browserExec.metadata.truncated, true);
  assert.equal(browserExec.metadata.browser.site, 'example.com');
  assert.ok(browserExec.metadata.outputTokensEst > 0);

  const ops = detail.spans.filter((span) => span.parentSpanId === browserSpan.spanId);
  assert.deepEqual(ops.map((span) => span.name), ['browser.load', 'browser.snapshot', 'browser.memory-inject']);
  assert.equal(ops[0].duration, 120);
  assert.equal(ops[0].type, 'custom');
  assert.equal(ops[0].metadata.kind, 'tool-op');
  assert.ok(ops.every((span) => span.startTime >= browserSpan.startTime && span.endTime <= browserSpan.endTime));
  const opIds = new Set(ops.map((span) => span.spanId));
  const opIssues = (detail.trace.integrity?.issues ?? []).filter(
    (issue) => issue.spanId && opIds.has(issue.spanId),
  );
  assert.deepEqual(opIssues, [], 'child ops introduce no integrity issues');

  assert.ok(detail.trace.toolOutputTokensEst > 0);
  const stats = service.getUsageStats({ sessionId: session });
  assert.equal(stats.totals.toolOutputTokensEst, detail.trace.toolOutputTokensEst);
  const browserStats = stats.byTool.find((item) => item.toolName === 'browser_navigate');
  assert.equal(browserStats.truncatedCalls, 1);
  assert.ok(browserStats.totalOutputTokensEst > 0);

  const onlyBrowser = service.getToolQuery({ sessionId: session, onlyBrowser: true });
  assert.equal(onlyBrowser.total, 1);
  assert.equal(onlyBrowser.recent[0].toolName, 'browser_navigate');
  assert.deepEqual(onlyBrowser.stats.map((item) => item.toolName), ['browser_navigate']);
});
