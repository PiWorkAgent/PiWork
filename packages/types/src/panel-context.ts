/**
 * The right column's open panels and tabs, as the host tracks them and as the
 * agent sees them.
 *
 * The renderer (panel store) owns the presentation state and reports a full
 * ledger snapshot to main on every change. Main keeps the semantic record —
 * open/closed lifecycle, focus, plugin-provided state summaries and a short
 * closed history — and is what plugins and agent tools read. The ledger is
 * deliberately NOT part of the standing prompt: open tabs change constantly,
 * and the host injects a compact per-turn ambient snapshot plus pull tools.
 */

/** The agent tool that lists the open tabs. */
export const PANELS_TOOL_NAME = 'panels_list';

/** The agent tool that reads one tab's current state/detail. */
export const PANELS_READ_TOOL_NAME = 'panels_read';

/** Why a host tab was closed. Reported to plugins and kept in the ledger. */
export type PanelCloseReason =
  | 'user'
  | 'agent'
  | 'window-close'
  | 'session-delete'
  | 'plugin-disabled'
  | 'uninstall';

/**
 * Model-visible state a plugin publishes for one of its tabs (protocol 14).
 * Mirrors MCP Apps' `ui/update-model-context`: each update replaces the
 * previous one for that tab; the host caps sizes, dedupes and treats it as
 * untrusted third-party data.
 */
export interface PanelTabState {
  /** Monotonic per tab; the host ignores stale revisions. */
  revision?: number;
  /** One-line summary, plain text, capped by the host (e.g. 300 chars). */
  summary?: string;
  /** Small structured fields (string/number/boolean only). */
  fields?: Record<string, string | number | boolean>;
  /** The resource this tab is showing (path/URL), if different from params. */
  resource?: string;
  dirty?: boolean;
  updatedAt?: number;
}

/** One open tab in the right column. */
export interface PanelSnapshotTab {
  /** Stable tab key: `<panelId>` or `<panelId>##<instanceId>`. */
  key: string;
  /** The panel entry's id (e.g. `plugin:com.pi.files:viewer`). */
  panelId: string;
  /** The plugin that provides the panel; absent on host panels. */
  pluginId?: string;
  /** The panel's own title (e.g. 文件查看器). */
  panelTitle: string;
  /** The tab's label when the panel set one (file name, page title). */
  tabTitle?: string;
  /** Open params the panel was given — `{ file }` / `{ url }` by convention. */
  params?: Record<string, unknown>;
  /** Stable document identity (canonical URL / absolute path). */
  identity?: string;
  /** The resource the tab is showing, when known. */
  resource?: string;
  /** True for the tab the user is looking at. */
  focused: boolean;
  /** True while the tab's native view is mounted (informational). */
  mounted?: boolean;
  /** Latest plugin-published summary state (protocol 14). */
  stateSummary?: string;
  stateFields?: Record<string, string | number | boolean>;
  dirty?: boolean;
  stateRevision?: number;
  updatedAt?: number;
}

/** A tab that was closed recently (short-lived tombstone for agent/plugin lookups). */
export interface PanelClosedTab {
  key: string;
  panelId: string;
  pluginId?: string;
  panelTitle?: string;
  tabTitle?: string;
  resource?: string;
  closedAt: number;
  reason: PanelCloseReason;
  lastState?: PanelTabState;
}

/**
 * The right column for one conversation.
 *
 * A window shows one conversation at a time; a tool call can belong to another
 * one (a background run). In that case the reply comes from the state that
 * conversation kept when it was switched away — `onScreen: false` says so.
 */
export interface PanelSnapshot {
  /** The conversation the snapshot describes ('default' = no conversation). */
  sessionId: string | null;
  /** Whether this conversation is the one the window currently shows. */
  onScreen: boolean;
  /** Whether the right column is expanded in that window. */
  columnOpen: boolean;
  /** Open tabs in strip order. */
  tabs: PanelSnapshotTab[];
  /** Recently closed tabs, only when the caller asked for them. */
  recentlyClosed?: PanelClosedTab[];
}

/** One tab as reported by the renderer's ledger sync (protocol 14). */
export interface PanelLedgerTab {
  tabKey: string;
  panelId: string;
  pluginId?: string;
  panelTitle: string;
  tabTitle?: string;
  params?: Record<string, unknown>;
  identity?: string;
  resource?: string;
  region?: 'left' | 'right';
  /** The conversation this tab belongs to; null/undefined for global panels. */
  sessionId?: string | null;
  /** True for cross-session (global) panels. */
  global?: boolean;
  focused: boolean;
  mounted?: boolean;
}

/** Renderer → main full ledger snapshot for one window. */
export interface PanelLedgerSync {
  currentSessionId: string | null;
  columnOpen: boolean;
  workspaceId?: string | null;
  tabs: PanelLedgerTab[];
  /** Close reasons captured since the previous sync, keyed by tab key. */
  reasons?: Record<string, PanelCloseReason>;
}

/** Result of `panels_read` (host tool → plugin onTabDescribe or cached state). */
export interface PanelTabReadResult {
  available: boolean;
  tabKey: string;
  level: 'summary' | 'detail';
  title?: string;
  resource?: string;
  state?: PanelTabState;
  text?: string;
  error?: string;
}
