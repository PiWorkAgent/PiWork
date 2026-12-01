/**
 * Auto-fit zoom math (apps/desktop/src/main/browser/browser-fit.ts).
 *
 * Guards the behaviour the display path relies on now that measurement no
 * longer needs a CDP evaluate: shrink a too-wide page, grow a too-narrow one,
 * leave an exact/fluid fit alone, and never shrink past the floor.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeFitZoom } from '../src/main/browser/browser-fit.ts';

const MIN = 0.75;
const fit = (panelW, s, c, current = 1) =>
  computeFitZoom({ panelW, s, c, current, minZoom: MIN });

test('content wider than the viewport shrinks to fit', () => {
  // 600px panel, content 1200 vs viewport 300 at zoom 1 → 0.5, clamped to 0.75.
  assert.equal(fit(600, 1200, 300), MIN);
  // Not clamped when it still fits above the floor.
  assert.equal(fit(600, 800, 700), 0.75); // 600/800
});

test('content with a dead margin grows to fill the panel', () => {
  // Narrow table on a wide panel: 600 / 300 = 2.0
  assert.equal(fit(600, 300, 500), 2);
});

test('an exact or fluid fit is a fixed point (current zoom kept)', () => {
  assert.equal(fit(600, 300, 300, 1.3), 1.3); // s == c
  assert.equal(fit(600, 302, 300, 1.3), 1.3); // within the 2px slack
  assert.equal(fit(600, 298, 300, 0.9), 0.9); // within the 2px slack
});

test('missing measurements / empty panel keep the current zoom', () => {
  assert.equal(fit(0, 1000, 300, 1.1), 1.1);
  assert.equal(fit(600, 0, 300, 1.1), 1.1);
  assert.equal(fit(600, 1000, 0, 1.1), 1.1);
});

test('shrink never goes below the floor', () => {
  assert.equal(fit(600, 100000, 300), MIN);
});
