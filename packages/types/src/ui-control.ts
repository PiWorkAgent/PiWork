/**
 * Agent-driven control of the desktop client's own UI.
 *
 * The renderer owns every piece of view state — which column is open, which
 * settings page is showing, which conversation is on screen, which panel tab
 * has focus. A host tool therefore cannot change them from main; it asks the
 * window that shows the calling conversation to perform a command, and that
 * renderer answers with the result plus a state snapshot the model can use to
 * verify what happened.
 *
 * Commands are deliberately high-level: `settings.open` rather than
 * "click the button at x=42". The renderer finds the control a person would
 * click and clicks it, so the change is visible (dialogs animate, tabs switch,
 * the theme repaints) instead of a silent store write.
 */

import type { PanelSnapshot } from './panel-context.js';

/** The settings dialog's pages. Mirrors `SettingsSection` in @pi/ui. */
export type UiSettingsSection =
  | 'general'
  | 'models'
  | 'context'
  | 'storage'
  | 'voice'
  | 'tools'
  | 'skills'
  | 'mcp'
  | 'about';

/**
 * Which view an automation action runs against.
 *
 * `shell` is the app's own renderer (settings dialog, sidebar, tab strip).
 * A panel tab is a separate native `WebContentsView` (`pi-plugin://`); it is
 * observed and driven through Chrome DevTools Protocol in main, which is what
 * makes the input real browser input rather than a synthetic DOM event.
 */
export type UiTarget = 'shell' | { panelTabKey: string };

export interface UiWorkspaceSummary {
  id: string;
  name: string;
}

export interface UiSessionSummary {
  id: string;
  title: string;
}

/** Everything the model needs to decide what to do next. */
export interface UiStateSnapshot {
  windowId: number | null;
  workspace: UiWorkspaceSummary | null;
  session: UiSessionSummary | null;
  layout: {
    sidebarOpen: boolean;
    rightPanelOpen: boolean;
    centerPanelOpen: boolean;
    chatRightOfPanels: boolean;
    compactMode: boolean;
  };
  settings: {
    open: boolean;
    section: UiSettingsSection;
  };
  appearance: {
    theme: string;
    fontScale: number;
    language: string;
  };
  permissionMode: 'default' | 'full';
  defaultModelId: string | null;
  /** Right-column panels/tabs, from the panel store. */
  panels: PanelSnapshot;
  workspaces: UiWorkspaceSummary[];
  /** Conversations of the active workspace. */
  sessions: UiSessionSummary[];
}

/**
 * A UI action. Each variant names what the user wants, not how to click it;
 * the renderer resolves the control and performs a visible interaction.
 */
export type UiCommand =
  | { action: 'state.get' }
  | {
      action: 'layout.set';
      sidebarOpen?: boolean;
      rightPanelOpen?: boolean;
      centerPanelOpen?: boolean;
      chatRightOfPanels?: boolean;
      leftPanelWidth?: number;
      rightPanelWidth?: number;
      compactMode?: boolean;
    }
  | { action: 'settings.open'; section?: UiSettingsSection }
  | { action: 'settings.close' }
  | {
      action: 'settings.set';
      theme?: 'light' | 'dark' | 'system';
      fontScale?: number;
      language?: string;
      permissionMode?: 'default' | 'full';
      defaultModelId?: string;
      defaultThinkLevel?: string;
      tool?: { name: string; enabled: boolean };
      skill?: { id: string; enabled: boolean };
    }
  | { action: 'workspace.list' }
  | { action: 'workspace.switch'; workspaceId: string }
  | { action: 'workspace.create'; path: string }
  | { action: 'session.list' }
  | { action: 'session.create' }
  | { action: 'session.switch'; sessionId: string }
  | { action: 'session.rename'; sessionId: string; title: string }
  | { action: 'session.clear'; sessionId: string }
  | { action: 'session.delete'; sessionId: string }
  | {
      action: 'panel.open';
      panelId: string;
      params?: Record<string, unknown>;
      focus?: boolean;
    }
  | { action: 'panel.close'; panelId?: string; tabKey?: string }
  | { action: 'panel.focus'; tabKey: string }
  | { action: 'panel.split'; tabKey: string }
  | { action: 'file.open'; path: string }
  | { action: 'window.new' };

/**
 * How the action was achieved. `ui` means a real control was clicked;
 * `state` means the button's own action was invoked because no visible
 * control existed (the UI still updates); `main` means a main-process
 * operation (native panel input, new window).
 */
export type UiCommandVia = 'ui' | 'state' | 'main';

export interface UiCommandResult {
  ok: boolean;
  /** Human/model-readable account of what happened. */
  summary?: string;
  error?: string;
  via?: UiCommandVia;
  /** Present on `state.get`, and refreshed after mutating actions when cheap. */
  state?: UiStateSnapshot;
}

// ── general UI automation (accessibility tree + real input) ─────────────

/** One accessible element, as the model sees it. */
export interface UiAxNode {
  /** Stable within one snapshot; pass it back to ui_act. */
  ref: string;
  role: string;
  name: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  focused?: boolean;
  /** The current tab/section/page, when the role carries that state. */
  current?: boolean;
  expanded?: boolean;
  description?: string;
  children?: UiAxNode[];
}

export interface UiObserveRequest {
  target: UiTarget;
  /** Optional CSS selector narrowing the observation to one subtree. */
  scope?: string;
  /** Default true: only elements a person can interact with or orient by. */
  interactiveOnly?: boolean;
  /** Default 200. */
  maxNodes?: number;
  includeScreenshot?: boolean;
}

export interface UiObserveResult {
  ok: boolean;
  error?: string;
  /** Human-readable target label (e.g. `shell` or the tab key). */
  target: string;
  url: string;
  title: string;
  /** False when a panel is mounted but detached from the view tree or covered. */
  visible: boolean;
  /** Compact indented tree; this is what the model reads. */
  tree: string;
  nodes: UiAxNode[];
  /** Raw base64 PNG (no data: prefix), matching tool image blocks. */
  screenshot?: { data: string; width: number; height: number };
  truncated?: boolean;
}

export type UiActAction = 'click' | 'type' | 'press' | 'hover' | 'scroll';

export interface UiActRequest {
  target: UiTarget;
  ref?: string;
  role?: string;
  name?: string;
  action: UiActAction;
  /** type */
  text?: string;
  /** press */
  key?: string;
  modifiers?: Array<'meta' | 'ctrl' | 'shift' | 'alt'>;
  /** scroll, in CSS px; default 400 */
  amount?: number;
  /** type: replace the current value (default true) */
  replace?: boolean;
}

/** What the resolved target looks like, for the confirmation policy. */
export interface UiActTargetInfo {
  role: string;
  name: string;
  attributes?: Record<string, string>;
  backendNodeId?: number;
}

export interface UiActResult {
  ok: boolean;
  summary?: string;
  error?: string;
  /** What changed, one short line each. */
  changes?: string[];
  visible?: boolean;
  /** Set when the hit test suggests another element covers the target. */
  warning?: string;
}

/** The mutating commands a host tool may issue (everything but state.get). */
export const UI_MUTATING_ACTIONS = [
  'layout.set',
  'settings.open',
  'settings.close',
  'settings.set',
  'workspace.switch',
  'workspace.create',
  'session.create',
  'session.switch',
  'session.rename',
  'session.clear',
  'session.delete',
  'panel.open',
  'panel.close',
  'panel.focus',
  'panel.split',
  'file.open',
  'window.new',
] as const;

export type UiMutatingAction = (typeof UI_MUTATING_ACTIONS)[number];

export function isUiMutatingAction(value: unknown): value is UiMutatingAction {
  return (
    typeof value === 'string' &&
    (UI_MUTATING_ACTIONS as readonly string[]).includes(value)
  );
}
