/**
 * Geometry for freezing only the native panes a floating layer covers.
 *
 * Plugin panes are native `WebContentsView`s stacked above the renderer, so a
 * DOM menu / popover that overlaps one must freeze it first (see
 * `overlay-freeze-store`). Freezing costs a `capturePage()` round trip and
 * hides then re-shows the real view, so the tab strip measures the layer's
 * own rect and freezes only the panes that rect intersects — a menu opened in
 * the left editor group of a split never touches the right column's pane.
 *
 * Everything here is viewport-space (`getBoundingClientRect`) and kept free
 * of React so it can be tested directly.
 */

/** An axis-aligned viewport rectangle. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** A native slot in the shell's DOM and the rect it occupies. */
export interface SlotBox {
  slotId: string;
  box: Box;
}

/**
 * Slack added before testing overlap. Radix positions its layer a frame or
 * two after mount and may shift it to stay inside the viewport; a few pixels
 * of slop keep a shifted layer from drifting off a pane it overlaps.
 */
export const OVERLAY_HIT_MARGIN = 8;

export function boxOf(rect: { left: number; top: number; width: number; height: number }): Box {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
  };
}

export function inflateBox(box: Box, margin: number): Box {
  return {
    left: box.left - margin,
    top: box.top - margin,
    right: box.right + margin,
    bottom: box.bottom + margin,
  };
}

export function boxesIntersect(a: Box, b: Box): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * Slot ids whose pane the overlay rect overlaps. A slot with a zero-area
 * rect is hidden (inactive tab, display:none, occluded) and never matches.
 */
export function slotsUnderOverlay(
  overlay: Box,
  slotBoxes: readonly SlotBox[],
  margin: number = OVERLAY_HIT_MARGIN,
): string[] {
  const hit = inflateBox(overlay, margin);
  const slots: string[] = [];
  for (const { slotId, box } of slotBoxes) {
    if (box.right <= box.left || box.bottom <= box.top) continue;
    if (boxesIntersect(hit, box)) slots.push(slotId);
  }
  return slots;
}

interface SlotElementLike {
  dataset: { liveSlot?: string };
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}

interface QueryRootLike {
  querySelectorAll(selector: string): Iterable<SlotElementLike> | ArrayLike<SlotElementLike>;
}

/**
 * The visible native panes in the shell's DOM, in viewport space. Reads the
 * `[data-live-slot]` containers `LiveSlot` renders, rather than deriving slot
 * ids from the tab registry: the DOM is the authority on what is actually on
 * screen (keepAlive tabs, split columns, hidden columns).
 */
export function visibleSlotBoxes(root?: QueryRootLike): SlotBox[] {
  const scope =
    root ?? (typeof document !== 'undefined' ? (document as unknown as QueryRootLike) : null);
  if (!scope) return [];
  const out: SlotBox[] = [];
  for (const el of Array.from(scope.querySelectorAll('[data-live-slot]'))) {
    const slotId = el.dataset.liveSlot;
    if (!slotId) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    out.push({ slotId, box: boxOf(rect) });
  }
  return out;
}
