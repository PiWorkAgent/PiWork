/**
 * Login-shell environment resolution (macOS/Linux GUI launch).
 *
 * The pure pieces are what matter: merging must keep the shell's PATH entries
 * first (Homebrew git beats /usr/bin/git) and retain app-only entries; parsing
 * must ignore shell startup noise before the marker.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  mergeShellPath,
  parseDelimitedEnv,
} from '../src/main/shell-env.ts';

test('mergeShellPath puts the shell PATH first and keeps app-only entries', () => {
  assert.equal(
    mergeShellPath('/usr/bin:/bin', '/opt/homebrew/bin:/usr/bin:/usr/local/bin'),
    '/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin',
  );
  assert.equal(mergeShellPath('/app/bin:/usr/bin', '/opt/homebrew/bin:/usr/bin'), '/opt/homebrew/bin:/usr/bin:/app/bin');
  assert.equal(mergeShellPath(undefined, '/usr/bin:/bin'), '/usr/bin:/bin');
  assert.equal(mergeShellPath('/usr/bin', undefined), '/usr/bin');
});

test('parseDelimitedEnv ignores output before the marker and parses NUL entries', () => {
  const output =
    'motd noise\n__PI_SHELL_ENV_START__' +
    'PATH=/opt/homebrew/bin:/usr/bin\0HOME=/Users/me\0WEIRD=a=b\0' +
    '__PI_SHELL_ENV_END__trailing';
  assert.deepEqual(parseDelimitedEnv(output), {
    PATH: '/opt/homebrew/bin:/usr/bin',
    HOME: '/Users/me',
    WEIRD: 'a=b',
  });
});

test('parseDelimitedEnv returns an empty object without markers', () => {
  assert.deepEqual(parseDelimitedEnv('PATH=/usr/bin\0'), {});
  assert.deepEqual(parseDelimitedEnv('__PI_SHELL_ENV_START__PATH=/usr/bin'), {});
});
