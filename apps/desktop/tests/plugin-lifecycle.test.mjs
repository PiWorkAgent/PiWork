/**
 * Plugin lifecycle rules that run in the renderer but have no UI of their own:
 *
 *   - which open tabs a plugin owns (they must be closed, and their
 *     beforeClose honoured, before its code is disabled/replaced/removed);
 *   - when a contributed editor counts as usable (otherwise files go to the
 *     system app and settings offers the restore button).
 *
 * Both are pure; importing the modules must not need a renderer.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { instanceIdOfTab, panelIdOfTab, tabKeyOf } from '../../../packages/ui/src/lib/tab-keys.ts';
import {
  hasUsableEditorPlugin,
  pluginTabKeys,
} from '../../../packages/ui/src/lib/plugin-lifecycle.ts';

const editor = (overrides = {}) => ({
  id: 'com.pi.editor',
  name: '代码编辑器',
  version: '0.1.0',
  state: 'active',
  enabled: true,
  editors: [{ id: 'text', panel: 'editor', match: ['*'] }],
  ...overrides,
});

test('tab keys parse the instance suffix without touching the panel id', () => {
  assert.equal(panelIdOfTab('plugin:com.pi.editor:editor##a1'), 'plugin:com.pi.editor:editor');
  assert.equal(instanceIdOfTab('plugin:com.pi.editor:editor##a1'), 'a1');
  assert.equal(panelIdOfTab('host:settings'), 'host:settings');
  assert.equal(instanceIdOfTab('host:settings'), null);
  assert.equal(tabKeyOf('plugin:com.pi.editor:editor', 'a1'), 'plugin:com.pi.editor:editor##a1');
  assert.equal(tabKeyOf('plugin:com.pi.editor:editor', null), 'plugin:com.pi.editor:editor');
});

test('a plugin owns every tab it contributed, and only those', () => {
  const open = {
    left: ['host:settings', 'host:plugins'],
    right: [
      'plugin:com.pi.editor:editor##a1',
      'plugin:com.pi.editor:editor##a2',
      'plugin:com.pi.files:viewer',
      'plugin:com.pi.editorextra:x',
      'host:plugins',
    ],
  };
  assert.deepEqual(pluginTabKeys(open, 'com.pi.editor'), [
    { region: 'right', key: 'plugin:com.pi.editor:editor##a1' },
    { region: 'right', key: 'plugin:com.pi.editor:editor##a2' },
  ]);
  // A prefix is not a plugin id: `editorextra` must not be swept up.
  assert.deepEqual(
    pluginTabKeys(open, 'com.pi.editor').map((t) => t.key).includes('plugin:com.pi.editorextra:x'),
    false,
  );
  assert.deepEqual(pluginTabKeys(open, 'com.pi.unknown'), []);
  assert.deepEqual(pluginTabKeys({ left: [], right: [] }, 'com.pi.editor'), []);
  assert.deepEqual(pluginTabKeys({ right: undefined }, 'com.pi.editor'), []);
});

test('an editor plugin is usable only while it is actually live', () => {
  assert.equal(hasUsableEditorPlugin([]), false);
  assert.equal(hasUsableEditorPlugin([editor()]), true);
  // `registered` is a backend still coming up — the file can be opened.
  assert.equal(hasUsableEditorPlugin([editor({ state: 'registered' })]), true);

  for (const state of ['disabled', 'incompatible', 'error']) {
    assert.equal(hasUsableEditorPlugin([editor({ state })]), false, state);
  }

  // A live plugin that contributes no editor does not count.
  assert.equal(hasUsableEditorPlugin([editor({ editors: undefined })]), false);
  assert.equal(hasUsableEditorPlugin([editor({ editors: [] })]), false);

  // One viable editor among broken copies is enough.
  assert.equal(
    hasUsableEditorPlugin([editor({ id: 'a', state: 'disabled' }), editor({ id: 'b' })]),
    true,
  );
});
