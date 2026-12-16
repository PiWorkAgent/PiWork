/**
 * Context-window occupancy computed from a persisted session.
 *
 * Reopening a conversation has no live AgentSession, so this mirrors the
 * SDK's getContextUsage()/estimateProjectedContextTokens on the file: last
 * trusted assistant usage + estimate of what follows, compaction/context-edit
 * invalidation, and the system-prompt replay when no usage exists. Mirrors
 * are only useful if they agree with the SDK, so these pin every branch.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager, estimateTokens } from '@earendil-works/pi-coding-agent';
import { contextUsageForWindow } from '../../../packages/sdk-wrapper/src/adapters/context-usage.ts';

const BASE = 1_790_000_000_000;

function entry(id, parentId, ts, rest) {
  return { id, parentId, timestamp: new Date(ts).toISOString(), ...rest };
}

function sessionMessage(id, parentId, ts, message) {
  return entry(id, parentId, ts, { type: 'message', message });
}

function systemEntry(id, parentId, ts, fields) {
  return sessionMessage(id, parentId, ts, {
    role: 'system',
    content: fields.content ?? [],
    ...(fields.sections ? { sections: fields.sections } : {}),
    ...(fields.toolsAdded ? { toolsAdded: fields.toolsAdded } : {}),
    ...(fields.toolsRemoved ? { toolsRemoved: fields.toolsRemoved } : {}),
    timestamp: ts,
  });
}

function open(t, entries) {
  const root = mkdtempSync(join(tmpdir(), 'pi-context-usage-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const file = join(root, 'ctx.jsonl');
  const header = {
    type: 'session',
    version: 3,
    id: 'context-usage-test',
    timestamp: new Date(BASE).toISOString(),
    cwd: root,
  };
  writeFileSync(file, [header, ...entries].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const sm = SessionManager.open(file);
  return { sm, branch: sm.getBranch() };
}

function assertPercent(actual, tokens, contextWindow) {
  assert.equal(actual.tokens, tokens);
  assert.equal(actual.contextWindow, contextWindow);
  assert.ok(Math.abs(actual.percent - (tokens / contextWindow) * 100) < 1e-9);
}

const ANTHROPIC_USAGE = { input: 10, output: 20, cacheRead: 100, cacheWrite: 30, totalTokens: 160 };
const OPENAI_USAGE = { input: 15, output: 5, cacheRead: 100, cacheWrite: 0, totalTokens: 120 };

test('Anthropic-style usage: input + output + cache read + cache write, plus trailing user estimate', (t) => {
  const userTrailing = { role: 'user', content: [{ type: 'text', text: 'z'.repeat(40) }], timestamp: BASE + 4 };
  const { sm, branch } = open(t, [
    entry('m1', null, BASE, { type: 'model_change', provider: 'anthropic', modelId: 'claude-sonnet-4-5' }),
    systemEntry('s1', 'm1', BASE + 1, { content: [{ type: 'text', text: 'sys prompt' }] }),
    sessionMessage('u1', 's1', BASE + 2, { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: BASE + 2 }),
    sessionMessage('a1', 'u1', BASE + 3, {
      role: 'assistant',
      content: [{ type: 'text', text: 'hello' }],
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      stopReason: 'stop',
      usage: ANTHROPIC_USAGE,
      timestamp: BASE + 3,
    }),
    sessionMessage('u2', 'a1', BASE + 4, userTrailing),
  ]);

  const usage = contextUsageForWindow(sm, branch, 200_000);
  // 160 (last usage) + ceil(40 chars / 4) for the user message written after it.
  assertPercent(usage, 160 + estimateTokens(userTrailing), 200_000);
});

test('OpenAI-style usage uses the normalized totalTokens', (t) => {
  const { sm, branch } = open(t, [
    entry('m1', null, BASE, { type: 'model_change', provider: 'openai', modelId: 'gpt-5' }),
    systemEntry('s1', 'm1', BASE + 1, { content: [{ type: 'text', text: 'sys' }] }),
    sessionMessage('u1', 's1', BASE + 2, { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: BASE + 2 }),
    sessionMessage('a1', 'u1', BASE + 3, {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      provider: 'openai',
      model: 'gpt-5',
      stopReason: 'stop',
      usage: OPENAI_USAGE,
      timestamp: BASE + 3,
    }),
  ]);

  assertPercent(contextUsageForWindow(sm, branch, 400_000), 120, 400_000);
});

test('no usage: estimates the collapsed system prompt (sections + tools) and the messages', (t) => {
  const sys1 = {
    sections: { preamble: 'a'.repeat(400), rules: 'b'.repeat(200) },
    toolsAdded: [
      { name: 'read', description: 'd'.repeat(100), parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'bash', description: 'b'.repeat(40), parameters: { type: 'object' } },
    ],
  };
  const sys2 = {
    content: [{ type: 'text', text: 'late system text '.repeat(5) }],
    sections: { rules: 'R'.repeat(80), preamble: null },
    toolsAdded: [{ name: 'grep', description: 'g'.repeat(40), parameters: { type: 'object' } }],
    toolsRemoved: [{ name: 'read' }],
  };
  const u1 = { role: 'user', content: [{ type: 'text', text: 'first question' }], timestamp: BASE + 2 };
  const u2 = { role: 'user', content: [{ type: 'text', text: 'second question '.repeat(4) }], timestamp: BASE + 4 };
  const { sm, branch } = open(t, [
    entry('m1', null, BASE, { type: 'model_change', provider: 'google', modelId: 'gemini-2.5-pro' }),
    systemEntry('s1', 'm1', BASE + 1, sys1),
    sessionMessage('u1', 's1', BASE + 2, u1),
    systemEntry('s2', 'u1', BASE + 3, sys2),
    sessionMessage('u2', 's2', BASE + 4, u2),
  ]);

  // What the SDK's getCurrentSystemMessage would hand to the estimator:
  // later content appended, sections patched by name (null removes), tools
  // replayed through removes/adds.
  const collapsedSystem = {
    role: 'system',
    content: sys2.content[0].text,
    sections: { rules: sys2.sections.rules },
    toolsAdded: [sys1.toolsAdded[1], sys2.toolsAdded[0]],
  };
  const expected =
    estimateTokens(collapsedSystem) +
    estimateTokens({ ...u1, role: 'user' }) +
    estimateTokens({ ...u2, role: 'user' });

  assertPercent(contextUsageForWindow(sm, branch, 1_048_576), expected, 1_048_576);
});

test('an aborted/error assistant message never becomes the trusted usage', (t) => {
  const failed = {
    role: 'assistant',
    content: [{ type: 'text', text: 'x'.repeat(40) }],
    provider: 'openai',
    model: 'gpt-5',
    stopReason: 'error',
    usage: { input: 9999, output: 9999, cacheRead: 0, cacheWrite: 0, totalTokens: 19998 },
    timestamp: BASE + 4,
  };
  const { sm, branch } = open(t, [
    entry('m1', null, BASE, { type: 'model_change', provider: 'openai', modelId: 'gpt-5' }),
    systemEntry('s1', 'm1', BASE + 1, { content: [{ type: 'text', text: 'sys' }] }),
    sessionMessage('u1', 's1', BASE + 2, { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: BASE + 2 }),
    sessionMessage('a1', 'u1', BASE + 3, {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      provider: 'openai',
      model: 'gpt-5',
      stopReason: 'stop',
      usage: OPENAI_USAGE,
      timestamp: BASE + 3,
    }),
    sessionMessage('a2', 'a1', BASE + 4, failed),
  ]);

  // The error attempt is estimated as trailing text instead of trusted usage.
  assertPercent(contextUsageForWindow(sm, branch, 100_000), 120 + estimateTokens(failed), 100_000);
});

test('compaction: usage before it is stale until a response lands in the compacted context', (t) => {
  const entries = [
    entry('m1', null, BASE, { type: 'model_change', provider: 'anthropic', modelId: 'claude-sonnet-4-5' }),
    systemEntry('s1', 'm1', BASE + 1, { content: [{ type: 'text', text: 'sys' }] }),
    sessionMessage('u1', 's1', BASE + 2, { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: BASE + 2 }),
    sessionMessage('a1', 'u1', BASE + 3, {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      stopReason: 'stop',
      usage: ANTHROPIC_USAGE,
      timestamp: BASE + 3,
    }),
    entry('c1', 'a1', BASE + 4, {
      type: 'compaction',
      summary: 'summary of the earlier turn',
      firstKeptEntryId: 'u1',
      tokensBefore: 160,
    }),
    sessionMessage('u2', 'c1', BASE + 5, { role: 'user', content: [{ type: 'text', text: 'after compaction' }], timestamp: BASE + 5 }),
  ];
  const before = open(t, entries);
  assert.deepEqual(contextUsageForWindow(before.sm, before.branch, 200_000), {
    tokens: null,
    contextWindow: 200_000,
    percent: null,
  });

  entries.push(
    sessionMessage('a2', 'u2', BASE + 6, {
      role: 'assistant',
      content: [{ type: 'text', text: 'final' }],
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      stopReason: 'stop',
      usage: { input: 300, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 340 },
      timestamp: BASE + 6,
    }),
  );
  const after = open(t, entries);
  assertPercent(contextUsageForWindow(after.sm, after.branch, 200_000), 340, 200_000);
});

test('empty conversation and zero window produce no occupancy', (t) => {
  const { sm, branch } = open(t, [
    entry('m1', null, BASE, { type: 'model_change', provider: 'openai', modelId: 'gpt-5' }),
  ]);
  assert.equal(contextUsageForWindow(sm, branch, 128_000), undefined);

  const withUsage = open(t, [
    entry('m1', null, BASE, { type: 'model_change', provider: 'openai', modelId: 'gpt-5' }),
    sessionMessage('a1', 'm1', BASE + 1, {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      provider: 'openai',
      model: 'gpt-5',
      stopReason: 'stop',
      usage: OPENAI_USAGE,
      timestamp: BASE + 1,
    }),
  ]);
  assert.equal(contextUsageForWindow(withUsage.sm, withUsage.branch, 0), undefined);
});
