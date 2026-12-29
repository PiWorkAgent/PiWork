import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import { clearFreeze, freezeSlots } from '@/stores/overlay-freeze-store';
import { boxOf, slotsUnderOverlay, visibleSlotBoxes } from './overlay-slot-hit';

/**
 * How long to wait for the popper to place its layer before falling back to
 * freezing every visible pane. Radix mounts the content at
 * `translate(0, -200%)` and applies the real position a frame or two later;
 * a layer that never settles inside the viewport is frozen the old,
 * conservative way instead of being left uncovered.
 */
const PLACE_TIMEOUT_MS = 150;

export interface FrozenOverlay<T> {
  /** The overlay's payload while it is open, `null` when closed. */
  payload: T | null;
  /** Mount the Radix content for this payload. */
  open: boolean;
  /** True while the content is mounted but not yet visible (measuring). */
  measuring: boolean;
  /**
   * Classes for the Radix content: hidden and inert until its rect has been
   * measured and the panes it covers are frozen.
   *
   * Hidden with opacity rather than `visibility: hidden` on purpose: the
   * content must stay focusable while it is measuring, so Radix's focus
   * scope and the picker's search input have focus the moment it appears.
   */
  contentClassName: string;
  /**
   * Inline style for the Radix content: cancels the open animation while
   * hidden (its fade-in would otherwise reveal the layer mid-measurement).
   */
  contentStyle: CSSProperties | undefined;
  /** Attach to the Radix content (`PopoverContent` / `DropdownMenuContent`). */
  contentRef: RefObject<HTMLDivElement | null>;
  show: (payload: T) => void;
  hide: () => void;
}

/**
 * Open a floating layer so it never paints over a live native pane.
 *
 * `show(payload)` mounts the layer invisible, waits until Radix has placed it,
 * measures its real viewport rect and freezes only the native slots that rect
 * intersects. Once those panes show their frozen frames, the layer is
 * revealed on top. When nothing intersects, no snapshot is taken at all.
 *
 * Freezing before the layer is visible is the contract from CLAUDE.md —
 * freezing afterwards would expose the live pane for as long as the capture
 * takes.
 */
export function useFrozenOverlay<T>(): FrozenOverlay<T> {
  const [state, setState] = useState<{ payload: T | null; revealed: boolean }>({
    payload: null,
    revealed: false,
  });
  const contentRef = useRef<HTMLDivElement | null>(null);
  // Bumped on every show/hide so a snapshot that resolves after the layer
  // closed (or was replaced) is dropped instead of revealing a dead layer.
  const seq = useRef(0);
  // Identity for this overlay so its close cannot clear another overlay's freeze.
  const ownerRef = useRef<symbol | null>(null);
  if (ownerRef.current === null) ownerRef.current = Symbol('frozen-overlay');

  // Never leave a pane frozen if the owner unmounts while its layer is open.
  useEffect(
    () => () => {
      seq.current++;
      if (ownerRef.current) clearFreeze(ownerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (state.payload === null || state.revealed) return;
    const mine = seq.current;
    let cancelled = false;
    let raf = 0;
    const deadline = performance.now() + PLACE_TIMEOUT_MS;

    const measure = () => {
      if (cancelled) return;
      const rect = contentRef.current?.getBoundingClientRect();
      // A placed layer is inside the viewport; before placement the wrapper
      // sits at -200% and its rect has a negative top.
      const placed = !!rect && rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.left >= 0;
      if (!placed && performance.now() < deadline) {
        raf = requestAnimationFrame(measure);
        return;
      }
      const visible = visibleSlotBoxes();
      const slots = placed
        ? slotsUnderOverlay(boxOf(rect), visible)
        : visible.map((slot) => slot.slotId);
      void (async () => {
        if (slots.length > 0) await freezeSlots(slots, ownerRef.current ?? undefined);
        if (cancelled || seq.current !== mine) return;
        setState((current) =>
          current.payload === null ? current : { ...current, revealed: true },
        );
      })();
    };
    raf = requestAnimationFrame(measure);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [state.payload, state.revealed]);

  const show = useCallback((payload: T) => {
    seq.current++;
    // Drop frames frozen by whatever layer was open before (but never another
    // still-open overlay's freeze).
    if (ownerRef.current) clearFreeze(ownerRef.current);
    setState({ payload, revealed: false });
  }, []);

  const hide = useCallback(() => {
    seq.current++;
    if (ownerRef.current) clearFreeze(ownerRef.current);
    setState({ payload: null, revealed: false });
  }, []);

  const measuring = state.payload !== null && !state.revealed;
  return {
    payload: state.payload,
    open: state.payload !== null,
    measuring,
    contentClassName: measuring ? 'pointer-events-none opacity-0' : '',
    contentStyle: measuring ? { animation: 'none' } : undefined,
    contentRef,
    show,
    hide,
  };
}
