/**
 * The transcript must be able to say WHAT an `edit` call changed.
 *
 * pi's edit tool already computes a display diff (`details.diff`), a unified
 * patch and the first changed line; the wrapper used to drop all of it and
 * keep only a plugin card, so the UI could only render "Successfully
 * replaced …". These pin the two halves of the fix:
 *
 *   - only the diff fields survive the pick (never a whole card tree twice)
 *   - a reloaded session still carries them on the tool_result block
 *   - the display diff parses into added/removed/context/skip lines
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickToolResultDetails } from '../../../packages/sdk-wrapper/src/utils/tool-details.ts';
import {
  parseDisplayDiff,
  countDiffLines,
  parseUnifiedDiff,
} from '../../../packages/ui/src/lib/diff-display.ts';
// Review data is computed in main since protocol 13 (the panel is a plugin);
// the grouping rules live there now and this pins them.
import { collectAgentChanges } from '../src/main/checkpoints/agent-changes.ts';
import { createRealSessionService } from '../../../packages/sdk-wrapper/src/adapters/session.ts';

const BASE = 1_790_000_000_000;

function messageEntry(id, parentId, ts, message) {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message,
  };
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-tool-details-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const file = join(root, 'tool-details.jsonl');
  const header = {
    type: 'session',
    version: 3,
    id: 'tool-details-test',
    timestamp: new Date(BASE).toISOString(),
    cwd: root,
  };
  const entries = [
    messageEntry('u1', null, BASE, {
      role: 'user',
      content: [{ type: 'text', text: 'fix it' }],
      timestamp: BASE,
    }),
    messageEntry('a1', 'u1', BASE + 1000, {
      role: 'assistant',
      content: [{ type: 'text', text: 'editing' }],
      provider: 'test',
      model: 'test-model',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: 'stop',
      timestamp: BASE + 1000,
    }),
    messageEntry('tr1', 'a1', BASE + 2000, {
      role: 'toolResult',
      toolCallId: 'tc1',
      toolName: 'edit',
      content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in a.ts.' }],
      details: {
        diff: '  1 const a = 1;\n-2 const b = 2;\n+2 const b = 3;',
        patch: '@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;',
        firstChangedLine: 2,
        card: { component: 'Card', props: {}, children: [] },
      },
      isError: false,
      timestamp: BASE + 2000,
    }),
  ];
  writeFileSync(file, [header, ...entries].map((item) => JSON.stringify(item)).join('\n') + '\n');
  return file;
}

test('pickToolResultDetails keeps only the diff fields', () => {
  assert.deepEqual(
    pickToolResultDetails({
      diff: '+1 new',
      patch: '@@',
      firstChangedLine: 7,
      card: { component: 'Card' },
      unrelated: true,
    }),
    { diff: '+1 new', patch: '@@', firstChangedLine: 7 },
  );
});

test('pickToolResultDetails ignores payloads with nothing renderable', () => {
  assert.equal(pickToolResultDetails(undefined), undefined);
  assert.equal(pickToolResultDetails(null), undefined);
  assert.equal(pickToolResultDetails({ card: { component: 'Card' } }), undefined);
  assert.equal(pickToolResultDetails({ diff: '' }), undefined);
});

test('a reloaded session carries the edit diff on its tool_result block', async (t) => {
  const session = await createRealSessionService().get(fixture(t));
  const result = session.messages
    .flatMap((message) => message.blocks ?? [])
    .find((block) => block.type === 'tool_result' && block.toolCallId === 'tc1');

  assert.ok(result, 'the tool_result block is present');
  assert.equal(result.details?.diff, '  1 const a = 1;\n-2 const b = 2;\n+2 const b = 3;');
  assert.equal(result.details?.firstChangedLine, 2);
  assert.match(result.details?.patch ?? '', /^@@/);
});

test('display diffs parse into typed lines and count their changes', () => {
  const lines = parseDisplayDiff(
    ['  1 context', '-2 old', '+2 new', '+3 more', '   ...', '  9 tail'].join('\n'),
  );
  assert.deepEqual(
    lines.map((line) => line.kind),
    ['context', 'removed', 'added', 'added', 'skip', 'context'],
  );
  assert.deepEqual(countDiffLines(lines), { added: 2, removed: 1 });
  assert.deepEqual(parseDisplayDiff('+1 a\n'), [{ kind: 'added', text: '+1 a' }]);
});

test('git unified diffs split into files with counts and hunks', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 123..456 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,2 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    'diff --git a/b.txt b/b.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/b.txt',
    '@@ -0,0 +1 @@',
    '+hello',
  ].join('\n');

  const files = parseUnifiedDiff(diff);
  assert.deepEqual(files.map((file) => file.path), ['src/a.ts', 'b.txt']);
  assert.deepEqual(
    { added: files[0].added, removed: files[0].removed },
    { added: 1, removed: 1 },
  );
  assert.deepEqual(
    files[0].lines.map((line) => line.kind),
    ['hunk', 'context', 'removed', 'added'],
  );
  assert.equal(files[1].added, 1);
  assert.equal(files[1].removed, 0);
});

test('agent changes group edits by file and sum their stats', () => {
  const edit = (id, path, diff) => [
    {
      id: `call-${id}`,
      type: 'tool_call',
      toolCallId: id,
      toolName: 'edit',
      args: { path },
      content: '',
    },
    {
      id: `result-${id}`,
      type: 'tool_result',
      toolCallId: id,
      result: 'ok',
      content: 'ok',
      details: { diff, firstChangedLine: 1 },
    },
  ];
  const message = (id, blocks) => ({
    id,
    sessionId: 's',
    role: 'assistant',
    status: 'complete',
    content: '',
    createdAt: '',
    updatedAt: '',
    blocks,
  });
  const messages = [
    message('m1', edit('c1', 'src/a.ts', '+1 a\n-2 b')),
    message('m2', edit('c2', 'src/a.ts', '+4 c\n-5 d')),
    message('m3', edit('c3', 'src/b.ts', '+9 e')),
  ];

  const files = collectAgentChanges(messages);
  assert.equal(files.length, 2);
  const a = files.find((file) => file.path === 'src/a.ts');
  const b = files.find((file) => file.path === 'src/b.ts');
  assert.equal(a?.edits.length, 2);
  assert.deepEqual({ added: a?.added, removed: a?.removed }, { added: 2, removed: 2 });
  assert.deepEqual({ added: b?.added, removed: b?.removed }, { added: 1, removed: 0 });
});

test('a successful write shows up as a created file', () => {
  const messages = [
    {
      id: 'm1',
      sessionId: 's',
      role: 'assistant',
      status: 'complete',
      content: '',
      createdAt: '',
      updatedAt: '',
      blocks: [
        {
          id: 'call',
          type: 'tool_call',
          toolCallId: 'w1',
          toolName: 'write',
          args: { path: 'src/new.ts', content: 'line one\nline two\n' },
          content: '',
        },
        {
          id: 'result',
          type: 'tool_result',
          toolCallId: 'w1',
          result: 'ok',
          content: 'ok',
          isError: false,
        },
      ],
    },
  ];

  const files = collectAgentChanges(messages);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'src/new.ts');
  assert.deepEqual(
    { added: files[0].added, removed: files[0].removed },
    { added: 2, removed: 0 },
  );
  assert.equal(files[0].edits[0].kind, 'create');
  assert.match(files[0].edits[0].diff, /^\+1 line one/);
  assert.match(files[0].edits[0].diff, /\+2 line two/);
});

test('a failed write contributes nothing', () => {
  const messages = [
    {
      id: 'm1',
      sessionId: 's',
      role: 'assistant',
      status: 'complete',
      content: '',
      createdAt: '',
      updatedAt: '',
      blocks: [
        {
          id: 'call',
          type: 'tool_call',
          toolCallId: 'w1',
          toolName: 'write',
          args: { path: 'src/new.ts', content: 'x\n' },
          content: '',
        },
        {
          id: 'result',
          type: 'tool_result',
          toolCallId: 'w1',
          result: 'failed',
          content: 'failed',
          isError: true,
        },
      ],
    },
  ];
  assert.deepEqual(collectAgentChanges(messages), []);
});
