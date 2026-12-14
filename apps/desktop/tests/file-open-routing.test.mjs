/**
 * One text/binary classification, one routing rule.
 *
 * Text opens in the editor by default (the same boundary the agent's grep/edit
 * use); non-text goes to a viewer when one claims it and to the system
 * otherwise. A per-extension preference can invert the default, but never
 * makes a binary file editable or a text file unreachable.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isTextPath } from '../../../packages/types/src/files.ts';
import {
  decideFileOpen,
  extensionKey,
} from '../../../packages/ui/src/lib/file-open.ts';

test('text classification matches the agent boundary', () => {
  for (const path of [
    'src/app.ts',
    'README.md',
    'data.csv',
    'config.json',
    'notes.txt',
    'page.html',
    'Makefile',
    '.gitignore',
    'Dockerfile',
  ]) {
    assert.equal(isTextPath(path), true, path);
  }
  for (const path of [
    'logo.svg',
    'report.pdf',
    'deck.pptx',
    'sheet.xlsx',
    'photo.avif',
    'archive.zip',
    'clip.mp4',
    'app.exe',
    'C:\\ws\\doc.docx',
  ]) {
    assert.equal(isTextPath(path), false, path);
  }
});

test('default routing: text → editor, non-text → viewer or system', () => {
  assert.equal(decideFileOpen({ isText: true, hasPreview: true }), 'editor');
  assert.equal(decideFileOpen({ isText: true, hasPreview: false }), 'editor');
  assert.equal(decideFileOpen({ isText: false, hasPreview: true }), 'viewer');
  assert.equal(decideFileOpen({ isText: false, hasPreview: false }), 'system');
});

test('an extension preference inverts the default safely', () => {
  // Text with a viewer preferred and a viewer available.
  assert.equal(
    decideFileOpen({ isText: true, preference: 'viewer', hasPreview: true }),
    'viewer',
  );
  // Viewer preferred but nothing claims it: the text editor is still there.
  assert.equal(
    decideFileOpen({ isText: true, preference: 'viewer', hasPreview: false }),
    'editor',
  );
  // Editor preferred on a binary file: never editable; fall back sensibly.
  assert.equal(
    decideFileOpen({ isText: false, preference: 'editor', hasPreview: true }),
    'viewer',
  );
  assert.equal(
    decideFileOpen({ isText: false, preference: 'editor', hasPreview: false }),
    'system',
  );
  // System is always honored.
  assert.equal(
    decideFileOpen({ isText: true, preference: 'system', hasPreview: true }),
    'system',
  );
});

test('preferences are keyed by extension, dotfiles have none', () => {
  assert.equal(extensionKey('src/app.ts'), '.ts');
  assert.equal(extensionKey('README.MD'), '.md');
  assert.equal(extensionKey('C:\\ws\\x.tsx'), '.tsx');
  assert.equal(extensionKey('Makefile'), '');
  assert.equal(extensionKey('.gitignore'), '');
});
