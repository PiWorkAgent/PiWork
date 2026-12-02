/**
 * Anti-bot challenge classification (apps/desktop/src/main/browser/browser-challenge.ts).
 *
 * The panel's "needs a human check" strip may only come from signals the host
 * reads natively — response headers and the document title. Misclassifying is
 * worse than missing: a false banner on a normal page trains the user to
 * ignore it, so pin the exact header/status shapes Cloudflare uses.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { challengeKindOf, isChallengeTitle } from '../src/main/browser/browser-challenge.ts';

test('cf-mitigated: challenge is a Cloudflare challenge (case-insensitive keys/values)', () => {
  assert.equal(challengeKindOf(403, { 'cf-mitigated': 'challenge' }), 'cloudflare');
  assert.equal(challengeKindOf(200, { 'CF-Mitigated': 'Challenge' }), 'cloudflare');
  assert.equal(challengeKindOf(200, { 'cf-mitigated': ['challenge'] }), 'cloudflare');
});

test('a Cloudflare edge 403/503 is a block, not a solvable challenge', () => {
  assert.equal(challengeKindOf(403, { server: 'cloudflare' }), 'cloudflare-block');
  assert.equal(challengeKindOf(503, { Server: 'cloudflare' }), 'cloudflare-block');
});

test('an ordinary error or success from Cloudflare is not a challenge', () => {
  assert.equal(challengeKindOf(404, { server: 'cloudflare' }), null);
  assert.equal(challengeKindOf(200, { server: 'cloudflare' }), null);
  assert.equal(challengeKindOf(200, {}), null);
  assert.equal(challengeKindOf(403, { server: 'nginx' }), null);
});

test('cf-mitigated wins over status: a 403 with the marker is still a challenge', () => {
  assert.equal(
    challengeKindOf(403, { server: 'cloudflare', 'cf-mitigated': 'challenge' }),
    'cloudflare',
  );
});

test('challenge titles are recognized in the languages the pages ship', () => {
  for (const title of [
    'Just a moment...',
    'Checking your browser before accessing',
    '请稍候…',
    '正在进行安全验证',
    'Attention Required! | Cloudflare',
  ]) {
    assert.equal(isChallengeTitle(title), true, title);
  }
});

test('ordinary titles are not challenge titles', () => {
  for (const title of ['Product Hunt', 'BOSS直聘-找工作', 'Example Domain', '']) {
    assert.equal(isChallengeTitle(title), false, title);
  }
});
