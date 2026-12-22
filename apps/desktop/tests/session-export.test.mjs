/**
 * Session export saves the original `.jsonl` file byte-for-byte so developers
 * can analyze the lossless journal pi wrote with the repo's diagnostics tools.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionExportFileName } from '../../../packages/ui/src/lib/session-export.ts';
import { createRealSessionService } from '../../../packages/sdk-wrapper/src/adapters/session.ts';

const session = {
  id: '/tmp/sessions/2026-12-22T10-00-00_abcdef12-3456.jsonl',
  workspaceId: '/Users/dev/project',
  title: 'Fix the build',
  status: 'active',
  messageCount: 0,
  lastMessageAt: null,
  createdAt: '2026-12-22T10:00:00.000Z',
  updatedAt: '2026-12-22T10:00:00.000Z',
};

test('builds a portable .jsonl file name from the title and short session id', () => {
  assert.equal(sessionExportFileName(session), 'Fix the build-abcdef12.jsonl');
  assert.equal(
    sessionExportFileName({ ...session, title: 'a/b:c*?"<>| d' }),
    'a b c d-abcdef12.jsonl',
  );
  assert.equal(
    sessionExportFileName({ ...session, title: '   ', id: 'plain-id' }),
    'session-plain-id.jsonl',
  );
});

test('exportRaw returns the session file verbatim', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-session-export-'));
  try {
    const file = join(dir, '2026-12-22T10-00-00_abcdef12.jsonl');
    const original = [
      '{"type":"session","version":3,"id":"abcdef12","timestamp":"2026-12-22T10:00:00.000Z","cwd":"/w"}',
      '{"type":"message","id":"e1","parentId":null,"timestamp":"2026-12-22T10:00:01.000Z","message":{"role":"user","content":"hi"}}',
      '',
    ].join('\n');
    writeFileSync(file, original, 'utf8');

    const service = createRealSessionService();
    assert.equal(await service.exportRaw(file), original);
    await assert.rejects(() => service.exportRaw(join(dir, 'missing.jsonl')), /Session not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
