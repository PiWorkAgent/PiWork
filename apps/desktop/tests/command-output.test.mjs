/**
 * Slash-command output in the transcript.
 *
 * Two halves:
 *
 *   - Host commands (/help, /config, /model) render through a client-side
 *     store merged into the timeline, like the /compact acknowledgement.
 *     These pin the store and the Markdown formatter.
 *   - Extension commands print through pi custom messages. The session reader
 *     folds the displayed ones into `role: "system"` messages; `display:
 *     false` stays out and plugin cards are not duplicated as system messages.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRealSessionService } from '../../../packages/sdk-wrapper/src/adapters/session.ts';
import { useCommandOutputStore } from '../../../packages/ui/src/stores/command-output-store.ts';
import { formatCommandOutputMarkdown } from '../../../packages/ui/src/lib/command-output.ts';

const BASE = 1_790_000_000_000;
const PLUGIN_TYPE = 'piwork.plugin-message';

function messageEntry(id, parentId, ts, message) {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    message,
  };
}

function customMessageEntry(id, parentId, ts, customType, content, display, details) {
  return {
    type: 'custom_message',
    id,
    parentId,
    timestamp: new Date(ts).toISOString(),
    customType,
    content,
    display,
    details,
  };
}

function fixture(t, extraEntries = []) {
  const root = mkdtempSync(join(tmpdir(), 'pi-command-output-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const file = join(root, 'command-output.jsonl');
  const header = {
    type: 'session',
    version: 3,
    id: 'command-output-test',
    timestamp: new Date(BASE).toISOString(),
    cwd: root,
  };
  const entries = [
    messageEntry('u1', null, BASE, {
      role: 'user',
      content: [{ type: 'text', text: 'hi' }],
      timestamp: BASE,
    }),
    messageEntry('a1', 'u1', BASE + 1000, {
      role: 'assistant',
      content: [{ type: 'text', text: 'hello' }],
      provider: 'test',
      model: 'test-model',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: 'stop',
      timestamp: BASE + 1000,
    }),
    ...extraEntries,
  ];
  writeFileSync(file, [header, ...entries].map((item) => JSON.stringify(item)).join('\n') + '\n');
  return file;
}

test('the command echo is a user message and the output a system message', () => {
  const store = useCommandOutputStore;
  store.setState({ bySession: {} });

  const markdown = '## `/help` — PiWork\n\n### 可用命令\n- `/help` — 显示帮助信息';
  store.getState().appendCommandEcho('s1', '/help');
  store.getState().appendCommandOutput('s1', markdown);

  const messages = store.getState().bySession.s1;
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'user', 'the typed command is echoed first');
  assert.equal(messages[0].content, '/help');
  assert.equal(messages[0].sessionId, 's1');
  assert.equal(messages[1].role, 'system');
  assert.equal(messages[1].sessionId, 's1');
  assert.equal(messages[1].content, markdown);
  assert.deepEqual(messages[1].blocks, [
    { id: `${messages[1].id}-text`, type: 'text', content: markdown },
  ]);

  // Per conversation, and clearable.
  store.getState().appendCommandEcho('s2', '/session');
  assert.equal(store.getState().bySession.s1.length, 2);
  assert.equal(store.getState().bySession.s2.length, 1);
  store.getState().clearSession('s1');
  assert.equal(store.getState().bySession.s1, undefined);
  assert.equal(store.getState().bySession.s2.length, 1);
});

test('formatCommandOutputMarkdown renders sections only, without repeating the command', () => {
  const markdown = formatCommandOutputMarkdown([
    { title: 'Providers', items: [{ name: 'a/b', desc: 'current' }, { name: 'c/d' }] },
    { title: 'Empty', items: [] },
  ]);
  // The transcript already shows the outgoing `/model`; the output is payload only.
  assert.doesNotMatch(markdown, /^## /, 'no command/title heading');
  assert.match(markdown, /^### Providers\n- `a\/b` — current\n- `c\/d`/);
  assert.doesNotMatch(markdown, /### Empty/, 'empty sections are dropped');
});

test('displayed extension custom messages fold to system; hidden and plugin ones do not', async (t) => {
  const file = fixture(t, [
    customMessageEntry('m1', 'a1', BASE + 2000, 'pi.extension.output', 'extension says hi', true),
    customMessageEntry('m2', 'm1', BASE + 3000, 'pi.extension.output', 'quiet', false),
    customMessageEntry('m3', 'm2', BASE + 4000, PLUGIN_TYPE, 'plugin text', true, {
      id: 'mail-1',
      pluginId: 'com.pi.mail',
      sessionId: 'command-output-test',
      revision: 1,
      text: 'plugin text',
      createdAt: BASE + 4000,
    }),
  ]);

  const session = await createRealSessionService().get(file);
  const system = session.messages.filter((message) => message.role === 'system');
  assert.equal(system.length, 1, 'only the displayed extension message folds');
  assert.equal(system[0].entryId, 'm1');
  assert.equal(system[0].content, 'extension says hi');
  assert.equal(system[0].blocks[0].type, 'text');
  assert.equal(
    session.messages.some((message) => message.content === 'quiet'),
    false,
    'display: false stays out of the timeline',
  );
  assert.equal(
    session.messages.filter((message) => message.role === 'plugin').length,
    1,
    'the plugin card still folds exactly once (as role: plugin)',
  );
  assert.equal(
    session.messages.some(
      (message) => message.role === 'system' && message.content === 'plugin text',
    ),
    false,
    'plugin custom messages are not duplicated as system messages',
  );
});

test('unrelated custom entries stay out of the timeline', async (t) => {
  const file = fixture(t, [
    {
      type: 'custom',
      id: 'other',
      parentId: 'a1',
      timestamp: new Date(BASE + 1500).toISOString(),
      customType: 'some.other.extension',
      data: { anything: true },
    },
  ]);
  const session = await createRealSessionService().get(file);
  assert.equal(
    session.messages.filter((message) => message.role === 'system').length,
    0,
  );
});
