/**
 * The right column's open panels and tabs, as the shell reports them to the
 * agent.
 *
 * The renderer owns this state (the panel store); a host tool asks the window
 * showing the calling conversation for a snapshot on demand. It is deliberately
 * NOT part of the standing prompt: open tabs change constantly, and a tool
 * call names exactly the conversation it is asking about.
 */

/** The agent tool that returns this snapshot. */
export const PANELS_TOOL_NAME = 'panels_list';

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
  /** True for the tab the user is looking at. */
  focused: boolean;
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
}
