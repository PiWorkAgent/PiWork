/**
 * `@` mention query handling: folder browsing, path resolution, ignored
 * directories, and match ordering shared by the menu and keyboard navigation.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildFileMentionItems,
  getVisibleMentionItems,
  mentionMatchScore,
  parseMentionQuery,
  resolveMentionDir,
} from '../../../packages/ui/src/components/composer/mention-items.ts';

test('parseMentionQuery splits the browsed folder from the child filter', () => {
  assert.deepEqual(parseMentionQuery(''), { dir: '', filter: '', browsing: false });
  assert.deepEqual(parseMentionQuery('comp'), { dir: '', filter: 'comp', browsing: false });
  assert.deepEqual(parseMentionQuery('src/'), { dir: 'src/', filter: '', browsing: true });
  assert.deepEqual(parseMentionQuery('src/components/But'), {
    dir: 'src/components/',
    filter: 'But',
    browsing: true,
  });
  // A leading slash is the workspace root, not the filesystem root.
  assert.deepEqual(parseMentionQuery('/src/'), { dir: 'src/', filter: '', browsing: true });
  assert.deepEqual(parseMentionQuery('\\src\\'), { dir: 'src/', filter: '', browsing: true });
});

test('resolveMentionDir joins relative paths and rejects traversal', () => {
  assert.equal(resolveMentionDir('/work/proj', ''), '/work/proj');
  assert.equal(resolveMentionDir('/work/proj', 'src/'), '/work/proj/src');
  assert.equal(resolveMentionDir('/work/proj', 'src/components/'), '/work/proj/src/components');
  assert.equal(resolveMentionDir('C:\\work\\proj', 'src/'), 'C:\\work\\proj\\src');
  assert.equal(resolveMentionDir('/work/proj', '../etc/'), null);
  assert.equal(resolveMentionDir('/work/proj', 'src/../../etc/'), null);
  assert.equal(resolveMentionDir('/work/proj', './src/'), null);
});

test('buildFileMentionItems hides ignored folders, puts folders first, keeps relative paths', () => {
  const entries = [
    { name: 'index.ts', path: '/work/proj/src/index.ts', type: 'file', size: 2048, modifiedAt: '' },
    { name: 'node_modules', path: '/work/proj/src/node_modules', type: 'directory', modifiedAt: '' },
    { name: 'components', path: '/work/proj/src/components', type: 'directory', modifiedAt: '' },
    { name: '.DS_Store', path: '/work/proj/src/.DS_Store', type: 'file', modifiedAt: '' },
    { name: 'App.tsx', path: '/work/proj/src/App.tsx', type: 'file', size: 512, modifiedAt: '' },
  ];

  const items = buildFileMentionItems(entries, 'src/');
  assert.deepEqual(
    items.map((i) => [i.type, i.path, i.label]),
    [
      ['folder', 'src/components', 'components'],
      ['file', 'src/App.tsx', 'App.tsx'],
      ['file', 'src/index.ts', 'index.ts'],
    ],
  );
});

test('getVisibleMentionItems matches the active path segment with fuzzy ranking and fixed group order', () => {
  const items = [
    { id: 'f1', type: 'file', label: 'button.tsx', path: 'src/button.tsx' },
    { id: 'd1', type: 'folder', label: 'components', path: 'src/components' },
    { id: 'd2', type: 'folder', label: 'ButtonGroup', path: 'src/ButtonGroup' },
    { id: 'w1', type: 'workspace', label: 'My button app' },
  ];

  // Browsing a folder: the composer only offers that folder's entries.
  const pathItems = items.filter((i) => i.path);
  const all = getVisibleMentionItems(pathItems, 'src/bu');
  // Only the child filter (`bu`) is matched; folders come before files.
  assert.deepEqual(all.map((i) => i.id), ['d2', 'f1']);

  const fuzzy = getVisibleMentionItems(pathItems, 'src/btg');
  assert.deepEqual(fuzzy.map((i) => i.id), ['d2']);

  // No slash: workspace/session entries participate, grouped before folders/files.
  const root = getVisibleMentionItems(items, 'but');
  assert.deepEqual(root.map((i) => i.id), ['w1', 'd2', 'f1']);
});

test('mentionMatchScore prefers exact, then prefix, then substring, then subsequence', () => {
  const exact = mentionMatchScore('button', 'button');
  const prefix = mentionMatchScore('button.tsx', 'button');
  const substring = mentionMatchScore('my-button.tsx', 'button');
  const subsequence = mentionMatchScore('big-button-type', 'bt');
  assert.ok(exact > prefix);
  assert.ok(prefix > substring);
  assert.ok(substring > subsequence);
  assert.equal(mentionMatchScore('index.ts', 'zzz'), null);
  assert.equal(mentionMatchScore('anything', ''), 0);
});
