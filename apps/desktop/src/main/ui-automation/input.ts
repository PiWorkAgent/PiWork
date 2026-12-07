/**
 * Browser-level input for the UI automation runtime.
 *
 * Everything here goes through CDP `Input.*` on the target's webContents, so
 * the page sees the same events a mouse and keyboard produce: hover states,
 * focus rings, menus opening, animations running. A synthetic `element.click()`
 * would not do any of that.
 */

export type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

export interface Point {
  x: number;
  y: number;
}

const MODIFIER_BITS: Record<'alt' | 'ctrl' | 'meta' | 'shift', number> = {
  alt: 1,
  ctrl: 2,
  meta: 4,
  shift: 8,
};

export function modifierMask(modifiers: readonly string[] | undefined): number {
  let mask = 0;
  for (const modifier of modifiers ?? []) {
    const bit = MODIFIER_BITS[modifier as keyof typeof MODIFIER_BITS];
    if (bit) mask |= bit;
  }
  return mask;
}

interface LayoutMetricsResult {
  cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
  layoutViewport?: { clientWidth?: number; clientHeight?: number };
}

export async function viewportSize(send: CdpSend): Promise<{ width: number; height: number }> {
  const metrics = (await send('Page.getLayoutMetrics')) as LayoutMetricsResult;
  const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport ?? {};
  return {
    width: viewport.clientWidth ?? 0,
    height: viewport.clientHeight ?? 0,
  };
}

interface DescribeNodeResult {
  node?: { attributes?: string[]; nodeName?: string };
}

/** `DOM.describeNode` attributes, flattened into a name → value map. */
export async function attributesOf(
  send: CdpSend,
  backendNodeId: number,
): Promise<Record<string, string>> {
  try {
    const result = (await send('DOM.describeNode', { backendNodeId })) as DescribeNodeResult;
    const flat = result.node?.attributes ?? [];
    const out: Record<string, string> = {};
    for (let i = 0; i + 1 < flat.length; i += 2) {
      out[flat[i]!] = flat[i + 1]!;
    }
    return out;
  } catch {
    return {};
  }
}

interface NodeAtLocationResult {
  nodeId?: number;
  backendNodeId?: number;
}

export interface HitNode {
  nodeId: number;
  backendNodeId: number;
}

/** What actually sits at a point — used to warn when the target is covered. */
export async function nodeAt(
  send: CdpSend,
  x: number,
  y: number,
): Promise<HitNode | null> {
  try {
    const result = (await send('DOM.getNodeForLocation', {
      x,
      y,
      includeUserAgentShadowDOM: true,
    })) as NodeAtLocationResult;
    if (typeof result.nodeId !== 'number' || typeof result.backendNodeId !== 'number') {
      return null;
    }
    return { nodeId: result.nodeId, backendNodeId: result.backendNodeId };
  } catch {
    return null;
  }
}

/**
 * Whether the hit node is the target or a descendant of it.
 *
 * A click lands on the innermost element (a span inside a button, an icon
 * inside a tab), so a plain "hit !== target" check produces false alarms.
 * Walking the DOM parent chain is cheap (only when the ids differ) and keeps
 * the warning meaningful: it fires only when something else really covers the
 * target.
 */
export async function isWithinTarget(
  send: CdpSend,
  hit: HitNode,
  targetBackendNodeId: number,
): Promise<boolean> {
  if (hit.backendNodeId === targetBackendNodeId) return true;
  let nodeId: number | undefined = hit.nodeId;
  for (let depth = 0; depth < 16 && nodeId; depth += 1) {
    const described = (await send('DOM.describeNode', { nodeId })) as {
      node?: { backendNodeId?: number; parentId?: number };
    };
    if (described.node?.backendNodeId === targetBackendNodeId) return true;
    nodeId = described.node?.parentId;
  }
  return false;
}

export async function clickAt(send: CdpSend, point: Point): Promise<void> {
  await send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: point.x,
    y: point.y,
  });
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
}

export async function hoverAt(send: CdpSend, point: Point): Promise<void> {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
}

export async function scrollAt(
  send: CdpSend,
  point: Point,
  amount: number,
): Promise<void> {
  const deltaY = amount === 0 ? 400 : amount;
  await send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: point.x,
    y: point.y,
    deltaX: 0,
    deltaY,
  });
}

interface KeyInfo {
  key: string;
  code: string;
  vk: number;
  text?: string;
}

const NAMED_KEYS: Record<string, KeyInfo> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};

function keyInfo(key: string): KeyInfo {
  const named = NAMED_KEYS[key];
  if (named) return named;
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(key);
    return {
      key,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${key}` : '',
      vk: upper.charCodeAt(0),
      text: key,
    };
  }
  return { key, code: key, vk: 0 };
}

/**
 * Press one key. Shortcuts (ctrl/meta/alt) deliberately carry no text: sending
 * text for Meta+A would insert an "a" instead of selecting all.
 */
export async function pressKey(
  send: CdpSend,
  key: string,
  modifiers: readonly string[] | undefined,
): Promise<void> {
  const info = keyInfo(key);
  const mask = modifierMask(modifiers);
  const isShortcut = (mask & (MODIFIER_BITS.ctrl | MODIFIER_BITS.meta | MODIFIER_BITS.alt)) !== 0;
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: info.key,
    code: info.code,
    windowsVirtualKeyCode: info.vk,
    nativeVirtualKeyCode: info.vk,
    modifiers: mask,
    ...(info.text && !isShortcut ? { text: info.text, unmodifiedText: info.text } : {}),
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: info.key,
    code: info.code,
    windowsVirtualKeyCode: info.vk,
    nativeVirtualKeyCode: info.vk,
    modifiers: mask,
  });
}

/**
 * Select the focused field's contents.
 *
 * A plain Meta/Ctrl+A key event is not enough over CDP: Chromium's editing
 * commands run only when the event carries `commands`, which is how Playwright
 * drives select-all too. Without it the shortcut is dispatched to the page but
 * the selection never happens — and a following insert replaces nothing.
 */
export async function selectAll(send: CdpSend, platform: NodeJS.Platform): Promise<void> {
  const mask = platform === 'darwin' ? MODIFIER_BITS.meta : MODIFIER_BITS.ctrl;
  await send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
    modifiers: mask,
    commands: ['selectAll'],
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    nativeVirtualKeyCode: 65,
    modifiers: mask,
  });
}

/** Delete the current selection (used to clear a field: insertText('') is a no-op). */
export async function clearSelection(send: CdpSend): Promise<void> {
  await send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Delete',
    code: 'Delete',
    windowsVirtualKeyCode: 46,
    nativeVirtualKeyCode: 46,
    commands: ['deleteForward'],
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Delete',
    code: 'Delete',
    windowsVirtualKeyCode: 46,
    nativeVirtualKeyCode: 46,
  });
}

/**
 * Insert text at the focused element. `Input.insertText` fires `beforeinput` /
 * `input` with the text, which React-controlled inputs accept exactly like
 * typing. Falls back to per-character key events on engines that lack it.
 */
export async function insertText(send: CdpSend, text: string): Promise<void> {
  try {
    await send('Input.insertText', { text });
    return;
  } catch {
    /* older engines: fall through to key events */
  }
  for (const char of text) {
    const info = keyInfo(char);
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
      text: char,
      unmodifiedText: char,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
    });
  }
}

/**
 * Mark the element the agent is about to touch and draw the cue that follows
 * it.
 *
 * The outline is positioned from the element's own `getBoundingClientRect` and
 * kept in sync every animation frame for the life of the cue. That matters:
 * a one-shot rect captured before a scroll/animation is exactly how a
 * highlight ends up pointing at the wrong place. Using the element rect also
 * outlines the whole control (padding/border included), not just its text.
 *
 * The element is marked with a temporary attribute by the caller (via
 * `DOM.setAttributeValue`), so this script needs no object handle.
 * Returns the border-box rect for the click coordinates.
 */
export function prepareTargetScript(token: string): string {
  const safeToken = JSON.stringify(token);
  return `(() => {
    const el = document.querySelector('[data-pi-ai-target=' + ${safeToken} + ']');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;

    const old = document.querySelector('[data-pi-ai-highlight]');
    if (old) old.remove();
    const box = document.createElement('div');
    box.setAttribute('data-pi-ai-highlight', '');
    box.style.cssText = 'position:fixed;left:' + r.left + 'px;top:' + r.top + 'px;' +
      'width:' + r.width + 'px;height:' + r.height + 'px;pointer-events:none;z-index:2147483647;' +
      'border-radius:6px;transition:opacity 260ms ease;' +
      'box-shadow:0 0 0 2px rgba(59,130,246,.95),0 0 0 6px rgba(59,130,246,.20);';
    document.documentElement.appendChild(box);

    const started = performance.now();
    let alive = true;
    const tick = () => {
      if (!alive) return;
      if (!el.isConnected || performance.now() - started > 1400) {
        alive = false;
        box.style.opacity = '0';
        setTimeout(() => {
          box.remove();
          if (el.isConnected) el.removeAttribute('data-pi-ai-target');
        }, 280);
        return;
      }
      const q = el.getBoundingClientRect();
      box.style.left = q.left + 'px';
      box.style.top = q.top + 'px';
      box.style.width = q.width + 'px';
      box.style.height = q.height + 'px';
      requestAnimationFrame(tick);
    };
    tick();

    return {
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
    };
  })();`;
}
