/**
 * Composer attachments are given the path the agent reads.
 *
 * A file that already has an OS path is referenced where it is — the user's
 * own file, not a duplicate in the project. Only pathless bytes (web build,
 * virtual files, generated content) are written into
 * `<workspace>/.piwork/attachments/`, since the agent needs a real file to
 * open. The host owns the workspace root and the destination rules, so these
 * tests also pin down name sanitizing for the pathless branch.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAttachmentPath } from '../src/main/files/resolve-attachment.ts';

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function workspace(t) {
  return tempDir(t, 'pi-attach-ws-');
}

function sourceFile(t, name, content) {
  const dir = tempDir(t, 'pi-attach-src-');
  const file = join(dir, name);
  writeFileSync(file, content);
  return file;
}

test('a file outside the workspace is referenced in place, not copied', async (t) => {
  const root = workspace(t);
  const source = sourceFile(t, 'SEP052023_01D17214.pdf', 'pdf-bytes');

  const resolved = await resolveAttachmentPath(root, {
    sourcePath: source,
    name: 'SEP052023_01D17214.pdf',
  });

  assert.equal(resolved.path, source);
  assert.equal(resolved.relativePath, source);
  assert.equal(resolved.name, 'SEP052023_01D17214.pdf');
  // No attachments folder, no copy.
  assert.equal(existsSync(join(root, '.piwork')), false);
  assert.deepEqual(readdirSync(root), []);
});

test('a file already in the workspace keeps its workspace-relative path', async (t) => {
  const root = workspace(t);
  const nested = join(root, 'docs');
  mkdirSync(nested, { recursive: true });
  const existing = join(nested, 'spec.md');
  writeFileSync(existing, '# spec');

  const resolved = await resolveAttachmentPath(root, {
    sourcePath: existing,
    name: 'spec.md',
  });

  assert.equal(resolved.path, existing);
  assert.equal(resolved.relativePath, 'docs/spec.md');
  assert.equal(existsSync(join(root, '.piwork', 'attachments')), false);
});

test('a file in the attachments folder is reused, never duplicated', async (t) => {
  const root = workspace(t);
  const dir = join(root, '.piwork', 'attachments');
  mkdirSync(dir, { recursive: true });
  const existing = join(dir, 'report.pdf');
  writeFileSync(existing, 'already here');

  const resolved = await resolveAttachmentPath(root, {
    sourcePath: existing,
    name: 'report.pdf',
  });

  assert.equal(resolved.path, existing);
  assert.equal(resolved.relativePath, '.piwork/attachments/report.pdf');
  assert.equal(existsSync(join(dir, 'report (1).pdf')), false);
});

test('pathless bytes (web / virtual files) are written into the workspace', async (t) => {
  const root = workspace(t);
  const resolved = await resolveAttachmentPath(root, {
    name: 'hello.txt',
    dataBase64: Buffer.from('hello from base64').toString('base64'),
  });

  assert.equal(resolved.relativePath, '.piwork/attachments/hello.txt');
  assert.equal(readFileSync(resolved.path, 'utf8'), 'hello from base64');
});

test('a repeated pathless name is never overwritten', async (t) => {
  const root = workspace(t);
  const a = await resolveAttachmentPath(root, {
    name: 'notes.txt',
    dataBase64: Buffer.from('first').toString('base64'),
  });
  const b = await resolveAttachmentPath(root, {
    name: 'notes.txt',
    dataBase64: Buffer.from('second').toString('base64'),
  });

  assert.equal(a.name, 'notes.txt');
  assert.equal(b.name, 'notes (1).txt');
  assert.equal(readFileSync(a.path, 'utf8'), 'first');
  assert.equal(readFileSync(b.path, 'utf8'), 'second');
});

test('a source path wins over bytes and is never copied', async (t) => {
  const root = workspace(t);
  const source = sourceFile(t, 'data.json', '{"source":true}');

  const resolved = await resolveAttachmentPath(root, {
    sourcePath: source,
    dataBase64: Buffer.from('{"bytes":true}').toString('base64'),
    name: 'renamed.json',
  });

  assert.equal(resolved.path, source);
  assert.equal(readFileSync(source, 'utf8'), '{"source":true}');
  assert.deepEqual(readdirSync(root), []);
});

test('pathless names are sanitized and cannot escape the attachment folder', async (t) => {
  const root = workspace(t);
  const dataBase64 = Buffer.from('x').toString('base64');

  const traversal = await resolveAttachmentPath(root, { name: '../../evil.pdf', dataBase64 });
  assert.equal(traversal.name, 'evil.pdf');
  assert.equal(traversal.path, join(root, '.piwork', 'attachments', 'evil.pdf'));

  // `< > : " / \ | ? *` are invalid in a Windows file name; the write must
  // still land, under a normalized name.
  const invalid = await resolveAttachmentPath(root, { name: 'a:b?.pdf', dataBase64 });
  assert.equal(invalid.name, 'a_b_.pdf');

  // Win32 silently drops trailing dots/spaces, which would defeat the
  // collision check by mapping two names onto one file.
  const trailing = await resolveAttachmentPath(root, { name: 'report. ', dataBase64 });
  assert.equal(trailing.name, 'report');

  // Reserved device names are invalid even with an extension.
  const reserved = await resolveAttachmentPath(root, { name: 'CON.txt', dataBase64 });
  assert.equal(reserved.name, '_CON.txt');
});

test('rejects relative and missing sources', async (t) => {
  const root = workspace(t);
  await assert.rejects(
    resolveAttachmentPath(root, { name: 'a.pdf', sourcePath: 'relative/a.pdf' }),
    /absolute path/,
  );
  await assert.rejects(
    resolveAttachmentPath(root, { name: 'a.pdf', sourcePath: join(root, 'missing.pdf') }),
    /not a file/,
  );
  await assert.rejects(resolveAttachmentPath(root, { name: 'a.pdf' }), /no file source/);
});
