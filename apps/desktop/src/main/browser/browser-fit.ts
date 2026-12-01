/**
 * Auto-fit zoom math, kept pure so it can be tested without Electron.
 *
 * The embedded engine renders a page into a narrow panel. The page's natural
 * width is measured (scrollWidth) and compared with its viewport (clientWidth):
 * content wider than the viewport is shrunk to fit, content with a dead margin
 * is grown to fill the panel, and a page that already fits is left alone. This
 * math used to live inline in `BrowserManager.computeAutoZoom`, tied to a CDP
 * evaluate; it is pure here so the display path needs no debugger.
 */

export interface FitZoomInput {
  /** Visible panel width, CSS px. */
  panelW: number;
  /** Page content width — max of documentElement/body scrollWidth. */
  s: number;
  /** Viewport width — documentElement.clientWidth. */
  c: number;
  /** Current zoom, returned unchanged when the page already fits. */
  current: number;
  /** Floor so shrinking never makes text unreadably small (BrowserManager.AUTO_FIT_MIN). */
  minZoom: number;
}

/**
 * Target zoom that fits `s` px of content into `panelW` px of panel.
 *
 * `overflow-x: clip` pages report documentElement.scrollWidth == clientWidth no
 * matter how wide their content is, so callers pass the max over both html and
 * body scrollWidth; this function only does the arithmetic.
 */
export function computeFitZoom({ panelW, s, c, current, minZoom }: FitZoomInput): number {
  if (panelW <= 0 || !s || !c) return current;
  // Exact fit and fluid pages (content width == viewport at any zoom) are fixed
  // points — leave them. The 2px slack absorbs scrollbar rounding.
  if (Math.abs(s - c) <= 2) return current;
  // Wider than the viewport → shrink to fit; narrower → grow to fill the dead
  // margin. Both resolve to "scale panel width to content width".
  return Math.max(minZoom, panelW / s);
}
