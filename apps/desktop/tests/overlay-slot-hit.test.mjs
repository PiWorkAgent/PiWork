/**
 * Overlap geometry for freezing native panes under a floating layer.
 *
 * The tab strip's picker / context menu measure their own rect once Radix has
 * placed them and freeze only the panes that rect covers: a menu in the left
 * column of a split must not snapshot the right column's pane, and a layer
 * that overlaps nothing must not snapshot at all. These tests pin the
 * intersection contract those decisions depend on.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  OVERLAY_HIT_MARGIN,
  boxOf,
  boxesIntersect,
  inflateBox,
  slotsUnderOverlay,
  visibleSlotBoxes,
} from '../../../packages/ui/src/lib/overlay-slot-hit.ts';

const LEFT = {
  slotId: 'com.pi.files:viewer',
  box: { left: 1000, top: 60, right: 1500, bottom: 800 },
};
const RIGHT = {
  slotId: 'com.pi.browser:page',
  box: { left: 1508, top: 60, right: 2000, bottom: 800 },
};

test('boxOf turns a DOMRect-like rect into edges', () => {
  assert.deepEqual(boxOf({ left: 10, top: 20, width: 30, height: 40 }), {
    left: 10,
    top: 20,
    right: 40,
    bottom: 60,
  });
});

test('inflateBox grows every edge by the margin', () => {
  assert.deepEqual(inflateBox({ left: 10, top: 20, right: 40, bottom: 60 }, 8), {
    left: 2,
    top: 12,
    right: 48,
    bottom: 68,
  });
});

test('boxesIntersect requires positive overlap on both axes', () => {
  const a = { left: 0, top: 0, right: 10, bottom: 10 };
  assert.equal(boxesIntersect(a, { left: 5, top: 5, right: 20, bottom: 20 }), true);
  // Touching edges are not overlap.
  assert.equal(boxesIntersect(a, { left: 10, top: 0, right: 20, bottom: 10 }), false);
  assert.equal(boxesIntersect(a, { left: 0, top: 10, right: 10, bottom: 20 }), false);
  assert.equal(boxesIntersect(a, { left: 20, top: 20, right: 30, bottom: 30 }), false);
});

test('a layer over one split column freezes only that column', () => {
  // A tab context menu (~180×150) under a tab in the left column.
  const menu = { left: 1010, top: 40, right: 1190, bottom: 190 };
  assert.deepEqual(slotsUnderOverlay(menu, [LEFT, RIGHT]), [LEFT.slotId]);
});

test('a layer crossing the splitter freezes both panes', () => {
  // The picker is 320px wide and starts at the group's `+`.
  const picker = { left: 1400, top: 46, right: 1720, bottom: 410 };
  assert.deepEqual(slotsUnderOverlay(picker, [LEFT, RIGHT]), [LEFT.slotId, RIGHT.slotId]);
});

test('a layer that overlaps no pane freezes nothing', () => {
  // Above the pane body, e.g. a menu hanging over the header band alone.
  const headerOnly = { left: 1010, top: 0, right: 1190, bottom: 20 };
  assert.deepEqual(slotsUnderOverlay(headerOnly, [LEFT, RIGHT]), []);
  // Left of every pane.
  assert.deepEqual(
    slotsUnderOverlay({ left: 0, top: 60, right: 200, bottom: 200 }, [LEFT, RIGHT]),
    [],
  );
  // No visible panes at all.
  assert.deepEqual(slotsUnderOverlay({ left: 0, top: 0, right: 2000, bottom: 1000 }, []), []);
});

test('a near miss inside the margin still counts; outside it does not', () => {
  const justOutside = {
    left: LEFT.box.left - 4,
    top: LEFT.box.top,
    right: LEFT.box.left - 1,
    bottom: 200,
  };
  assert.deepEqual(slotsUnderOverlay(justOutside, [LEFT, RIGHT]), [LEFT.slotId]);
  assert.deepEqual(slotsUnderOverlay(justOutside, [LEFT, RIGHT], 0), []);
  assert.ok(OVERLAY_HIT_MARGIN > 0);
  const beyond = { left: 0, top: 0, right: LEFT.box.left - OVERLAY_HIT_MARGIN - 1, bottom: 100 };
  assert.deepEqual(slotsUnderOverlay(beyond, [LEFT, RIGHT]), []);
});

test('hidden panes (zero-area rects) never freeze', () => {
  const hidden = {
    slotId: 'com.pi.files:viewer:inst-2',
    box: { left: 0, top: 0, right: 0, bottom: 0 },
  };
  const overlay = { left: 0, top: 0, right: 2000, bottom: 1000 };
  assert.deepEqual(slotsUnderOverlay(overlay, [hidden, LEFT]), [LEFT.slotId]);
});

test('visibleSlotBoxes reads rendered slot rects and skips hidden ones', () => {
  const elements = [
    {
      dataset: { liveSlot: 'com.pi.files:viewer' },
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 300, height: 400 }),
    },
    {
      dataset: { liveSlot: 'com.pi.browser:page' },
      // display:none keepAlive tab
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
    },
    {
      dataset: {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    },
  ];
  const root = { querySelectorAll: () => elements };
  assert.deepEqual(visibleSlotBoxes(root), [
    {
      slotId: 'com.pi.files:viewer',
      box: { left: 10, top: 20, right: 310, bottom: 420 },
    },
  ]);
});
