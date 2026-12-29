/**
 * Wire protocols for the plugin system.
 *
 * Two independent channels exist between a plugin backend and the host:
 *
 * 1. Control plane — the UtilityProcess built-in `process.parentPort`.
 *    Used for lifecycle, capability calls (host.* APIs) and logging.
 *    Always routed through the main process (permission-checked).
 *
 * 2. Data plane — a MessagePort pair created at activation and transferred
 *    to the renderer on first panel open. Carries UI↔backend messages
 *    point-to-point without passing through main.
 */

// ── Control plane (backend ↔ main, via process.parentPort) ──

import type {
  PanelCloseReason,
  PanelTabState,
} from '../panel-context.js';


export interface PluginInitMessage {
  type: 'init';
  pluginId: string;
  /**
   * The protocol version this host speaks. Announced so a backend can refuse
   * to run against a host it does not understand; the manifest's `apiVersion`
   * is the other half of the handshake (checked before the backend even spawns).
   */
  apiVersion: number;
  appVersion: string;
  /** Plugin-private data directory (plugins-data/<id>). */
  dataDir: string;
}

export interface PluginUiPortMessage {
  type: 'ui-port';
  /** New UI MessagePort arrives in `event.ports[0]`; replaces any previous one. */
}

/** Backend → main: capability invocation (host.* API). */
export interface CapabilityCallMessage {
  type: 'call';
  id: string;
  /** Capability method, e.g. "panel.setStatus", "storage.get", "notify.show". */
  method: string;
  params: Record<string, unknown>;
}

/** Main → backend: capability result. */
export interface CapabilityResultMessage {
  type: 'call-result';
  id: string;
  result?: unknown;
  error?: string;
}

/** Backend → main: ready handshake after boot. */
export interface PluginReadyMessage {
  type: 'ready';
}

/** Main → backend: execute a contributed command (e.g. "/mail"). */
export interface PluginCommandMessage {
  type: 'command';
  id: string;
  /** Command name as declared in the manifest, e.g. "/mail". */
  name: string;
  args?: string;
}

/** Backend → main: result of a PluginCommandMessage. */
export interface PluginCommandResultMessage {
  type: 'command-result';
  id: string;
  result?: unknown;
  error?: string;
}

/** Main → backend: agent tool invocation (contributes.tools). */
export interface PluginToolCallMessage {
  type: 'tool-call';
  id: string;
  name: string;
  params: Record<string, unknown>;
  /**
   * The calling conversation's session key, when the call came through an
   * agent session (direct/test invocations omit it). Session-scoped backends
   * use it to resolve "the current document/page" per conversation —
   * concurrent sessions must not share one.
   */
  sessionId?: string;
  /**
   * The workspace that conversation belongs to — `Workspace.id`, which is the
   * absolute directory path. Absent when it could not be resolved (a session
   * that has never been sent from, a direct/test invocation), which a backend
   * must treat as "no workspace", never as "the focused window's".
   *
   * Resolved from the session, not from window focus: a window can switch
   * workspace while a run is in flight, and attributing that run's writes to
   * the new workspace would put them in the wrong project.
   */
  workspaceId?: string;
}

/** A text/image content block returned by plugin tools (agent-facing). */
export interface PluginToolContent {
  type: 'text' | 'image';
  text?: string;
  data?: string;
  mimeType?: string;
}

/** Backend → main: result of a PluginToolCallMessage. */
export interface PluginToolResultMessage {
  type: 'tool-result';
  id: string;
  content?: PluginToolContent[];
  /** Arbitrary structured details for logs or UI rendering. */
  details?: unknown;
  /** Declarative card tree rendered in the chat timeline (messageRenderer). */
  card?: import('./ui-tree.js').UiNode;
  error?: string;
}

/** Main → backend: collect auto context before a message send. */
export interface PluginContextRequestMessage {
  type: 'context-request';
  id: string;
  providerId: string;
  /** The user message about to be sent (for relevance filtering). */
  message: string;
}

/** Backend → main: context text to inject into the prompt. */
export interface PluginContextResultMessage {
  type: 'context-result';
  id: string;
  /** Injected context; empty/undefined = nothing relevant. */
  text?: string;
  error?: string;
}

/** Main → backend: push event (e.g. "browser.urlChanged"). */
export interface PluginHostEventMessage {
  type: 'host-event';
  event: string;
  data?: unknown;
}

/**
 * Main → backend: the user interacted with a declarative card this plugin's
 * tool returned into the chat timeline (a Button click, an Input submit —
 * see DeclarativeRenderer). One-way fire; nothing is expected back. Additive
 * in protocol 4: SDKs written for protocol 3 ignore unknown host messages
 * (their pump's default case is a no-op), so an old backend stays healthy.
 */
export interface PluginCardEventMessage {
  type: 'card-event';
  /** The tool whose result carried the card. */
  toolName: string;
  /** The event id the card node declared. */
  eventId: string;
  kind: 'click' | 'submit';
  /** Button: the node's props. Input submit: the entered value. */
  payload?: unknown;
}

/**
 * A user interacted with a card inside a plugin-originated message (see
 * `messages.post`). The backend can answer by updating/removing the same
 * message through `ctx.messages.update/remove`.
 */
export interface PluginMessageActionMessage {
  type: 'message-action';
  /** The plugin's own stable message id (PluginMessageData.id). */
  messageId: string;
  /** The event id the card node declared. */
  eventId: string;
  kind: 'click' | 'submit';
  /** Button: the node's props. Input submit: the entered value. */
  payload?: unknown;
  /** The conversation the message lives in; saves the backend a lookup. */
  sessionId?: string;
}

/** One logical host tab, as the plugin backend sees it (protocol 14). */
export interface PluginTabInfo {
  /** Host tab key (`<panelId>` or `<panelId>##<instanceId>`). */
  tabId: string;
  panelId: string;
  pluginId?: string;
  title?: string;
  resource?: string;
  params?: Record<string, unknown>;
  identity?: string;
  sessionId?: string | null;
  workspaceId?: string;
  focused: boolean;
  mounted?: boolean;
  openedAt?: number;
  updatedAt?: number;
  state?: PanelTabState;
}

/** Sent to the owning plugin when a logical host tab is closed (protocol 14). */
export interface PluginTabClosedInfo {
  tabId: string;
  panelId: string;
  pluginId?: string;
  sessionId?: string | null;
  workspaceId?: string;
  closedAt: number;
  reason: PanelCloseReason;
  last?: {
    title?: string;
    resource?: string;
    params?: Record<string, unknown>;
    state?: PanelTabState;
  };
}

/** Main → backend: a logical tab opened/activated/deactivated/updated. */
export interface PluginTabLifecycleMessage {
  type: 'tab-opened' | 'tab-activated' | 'tab-deactivated' | 'tab-updated';
  tab: PluginTabInfo;
}

/** Main → backend: a tab was finally closed; never follows a veto. */
export interface PluginTabClosedMessage {
  type: 'tab-closed';
  info: PluginTabClosedInfo;
}

/** Main → backend: complete set of still-open tabs of this plugin. */
export interface PluginTabSyncMessage {
  type: 'tab-sync';
  tabs: PluginTabInfo[];
}

/** Main → backend: ask the plugin to describe one of its tabs on demand. */
export interface PluginTabDescribeMessage {
  type: 'tab-describe';
  id: string;
  panelId: string;
  tabId: string;
  level: 'summary' | 'detail';
}

/** Backend → main: result of a PluginTabDescribeMessage. */
export interface PluginTabDescribeResultMessage {
  type: 'tab-describe-result';
  id: string;
  result?: unknown;
  error?: string;
}

export interface PluginLogMessage {
  type: 'log';
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
}

export interface PluginShutdownMessage {
  type: 'shutdown';
}

/**
 * Main → backend: a host tab is about to close. The backend may veto (e.g. an
 * editor holding an unsaved buffer). No handler, or no live backend, means
 * allow — the host never traps a user behind a dead plugin.
 */
export interface PluginPanelBeforeCloseMessage {
  type: 'panel-before-close';
  requestId: string;
  panelId: string;
  tabId: string;
  timeoutMs: number;
}

/** Backend → main: verdict for a panel-before-close request. */
export interface PluginPanelBeforeCloseResultMessage {
  type: 'panel-before-close-result';
  requestId: string;
  allow: boolean;
  reason?: string;
}

export type HostToPluginMessage =
  | PluginInitMessage
  | PluginUiPortMessage
  | CapabilityResultMessage
  | PluginCommandMessage
  | PluginToolCallMessage
  | PluginContextRequestMessage
  | PluginHostEventMessage
  | PluginCardEventMessage
  | PluginMessageActionMessage
  | PluginPanelBeforeCloseMessage
  | PluginTabLifecycleMessage
  | PluginTabClosedMessage
  | PluginTabSyncMessage
  | PluginTabDescribeMessage
  | PluginShutdownMessage;

export type PluginToHostMessage =
  | PluginReadyMessage
  | CapabilityCallMessage
  | PluginCommandResultMessage
  | PluginToolResultMessage
  | PluginContextResultMessage
  | PluginPanelBeforeCloseResultMessage
  | PluginTabDescribeResultMessage
  | PluginLogMessage;

// ── Data plane (backend ↔ plugin UI, over the MessagePort pair) ──
//
// Every message names the panel it belongs to. The host relays these payloads
// opaquely, so the panel id is what lets a plugin with more than one panel tell
// its own messages apart — and it is stamped automatically by the SDK on both
// sides, so a plugin author never writes it.
//
// A panel that sends without a panelId is a bug, not a variant: the backend
// cannot know who is talking. See `plugin-sdk-js.ts` (panel side) and
// `packages/plugin-sdk` (backend side).

/**
 * Query parameter carrying the panel id on a panel's `pi-plugin://` URL.
 *
 * The panel URL is the only channel that reaches BOTH containers (native view
 * and iframe) and that the `pi-plugin://` handler can read — a scheme request
 * carries no caller identity, so without this the host cannot tell two panels
 * of the same plugin apart. Both URL builders must append it; the handler
 * turns it into `window.__piPanelId` for the injected SDK.
 */
export const PANEL_QUERY_PARAM = '__panel';

/**
 * The URL a panel's page is served from.
 *
 * Both containers must build it through here. The query param is the only way
 * the `pi-plugin://` handler can learn which panel it is serving — and a panel
 * loaded without it gets no `__piPanelId`, so it cannot route its own messages
 * and the backend cannot tell its panels apart.
 */
export function panelUrl(pluginId: string, panelId: string, entry: string): string {
  const path = entry.replace(/^\/+/, '');
  return `pi-plugin://${pluginId}/${path}?${PANEL_QUERY_PARAM}=${encodeURIComponent(panelId)}`;
}

// The message shapes that travel over that port — `kind: 'request' | 'event'`
// from the panel, `'response' | 'event'` back — live in the two places that
// actually produce them, because nothing else needs them typed:
//   panel side:  apps/desktop/src/main/plugins/plugin-sdk-js.ts
//   backend side: packages/plugin-sdk/src/index.ts (`onPanelMessage`)
// A plugin using the SDK never sees them; one that deliberately does not can
// read them there.

// ── Capability methods (host.* API surface) ──

export type CapabilityMethod =
  | 'app.info'
  | 'storage.get'
  | 'storage.set'
  | 'storage.delete'
  | 'notify.show'
  /** Put a native file picker in front of the user and return the choice. */
  | 'dialog.openFile'
  | 'dialog.saveFile'
  | 'panel.setStatus'
  | 'panel.open'
  /** Change a host tab's title/params/identity (a page title, a new file). */
  | 'panel.updateTab'
  /** Surface an already-open host tab without opening or matching one. */
  | 'panel.focusTab'
  /** Close one of this plugin's own panels (the counterpart of panel.open). */
  | 'panel.close'
  /** Pin/release one tab's keep-alive (an unsaved editor buffer). */
  | 'panel.setTabState'
  /** Publish model-visible summary state for one of this plugin's tabs (protocol 14). */
  | 'panel.setState'
  /** List this plugin's currently open logical tabs (protocol 14). */
  | 'panel.listTabs'
  /** Workspace-scoped file IO (protocol 11): refuses paths outside the root. */
  | 'workspace.file.read'
  | 'workspace.file.write'
  | 'workspace.file.stat'
  | 'workspace.file.delete'
  /** One folder's entries (protocol 15), for breadcrumb and file pickers. */
  | 'workspace.dir.list'
  /**
   * Open a workspace file through the host's routing (protocol 15): the
   * editor or viewer that claims it, like a click in the file tree. The
   * caller never learns which plugin took it.
   */
  | 'workspace.file.open'
  /** Open the 改动 panel, whichever plugin contributes it (protocol 15). */
  | 'changes.show'
  /**
   * Conversation review data (protocol 13): the agent's edit/write history
   * grouped per file, which calls can still be reverted, the workspace's
   * working-tree diff, and the revert call itself. A plugin that owns the
   * review surface renders these; permission `workspace.changes`.
   */
  | 'changes.agent'
  | 'changes.checkpoints'
  | 'changes.git'
  | 'changes.revert'
  /**
   * Keep/undo review (protocol 15): files still differing from their
   * baseline, moving a baseline (keep), writing it back (undo).
   */
  | 'changes.pending'
  | 'git.status'
  | 'git.commit'
  | 'git.push'
  | 'git.pull'
  | 'git.log'
  | 'git.branches'
  | 'git.switch'
  | 'changes.keepFile'
  | 'changes.setBaseline'
  | 'changes.undoFile'
  /** Managed child processes (protocol 12) declared in contributes.processes. */
  | 'subprocess.spawn'
  | 'subprocess.write'
  | 'subprocess.kill'
  | 'subprocess.list'
  | 'filesystem.read'
  | 'filesystem.write'
  /** Remove a file. Same mtime conflict check as write. */
  | 'filesystem.delete'
  /** Structured text extraction from docx / xlsx / pptx / pdf. */
  | 'office.read'
  /** Post a plugin-originated message into a conversation timeline. */
  | 'messages.post'
  | 'messages.update'
  | 'messages.remove'
  | 'browser.navigate'
  /**
   * Load a URL for plain display: address bar, new tab, restored tab. The host
   * uses webContents alone (no CDP, no helper injection) so the page sees a
   * plain browser — anti-bot pages treat automation-touched tabs differently.
   */
  | 'browser.openUrl'
  /**
   * Hand a URL to the user's system browser (http/https only). The escape
   * hatch for pages the embedded engine cannot get through, e.g. an
   * interactive anti-bot check the user has to complete themselves.
   */
  | 'browser.openExternal'
  | 'browser.back'
  | 'browser.forward'
  | 'browser.reload'
  | 'browser.getUrl'
  | 'browser.getState'
  | 'browser.screenshot'
  | 'browser.click'
  | 'browser.fill'
  | 'browser.hover'
  | 'browser.select'
  | 'browser.scroll'
  | 'browser.find'
  | 'browser.walk'
  | 'browser.getText'
  | 'browser.evaluate'
  | 'browser.findInPage'
  | 'browser.stopFindInPage'
  /**
   * Tab management for the multi-tab engine. `sessionId` names the
   * conversation whose bucket the tab belongs to — every method here except
   * `setSplitTabs`, which addresses the tab directly. Page-level calls take an
   * optional `tabId` and default to the conversation's focused tab.
   */
  | 'browser.tabList'
  | 'browser.newTab'
  | 'browser.activateTab'
  | 'browser.closeTab'
  | 'browser.reorderTab'
  | 'browser.setSplitTabs'
  | 'network.fetch'
  /** Put a message into the conversation, exactly as typing it would. */
  | 'chat.send'
  /**
   * One-shot text completion with the user's default chat model. Plugins call
   * this for whole-page translation; requires the `ai` permission.
   */
  | 'ai.complete'
  /**
   * Read text aloud through the app's configured TTS. `toggle: true` stops
   * when this plugin is already speaking; requires the `voice` permission.
   */
  | 'voice.speak'
  | 'voice.stop';

/** `workspace.file.read` params/result (protocol 11). */
export interface WorkspaceFileReadParams {
  workspaceId: string;
  /** Absolute, or relative to the workspace root. */
  path: string;
  maxBytes?: number;
}

export interface WorkspaceFileReadResult {
  path: string;
  content: string;
  encoding: 'utf-8' | 'base64';
  size: number;
  mtime: number;
  language?: string;
  mimeType?: string;
  eol?: 'LF' | 'CRLF';
  binary: boolean;
}

export interface WorkspaceFileWriteParams {
  workspaceId: string;
  path: string;
  content: string;
  /** Omit for an unconditional write; otherwise a stale mtime is a conflict. */
  expectedMtime?: number;
  source?: 'editor' | 'plugin' | 'rename';
}

export interface WorkspaceFileWriteResult {
  path: string;
  size: number;
  mtime: number;
  created: boolean;
}

export interface WorkspaceFileStatParams {
  workspaceId: string;
  path: string;
}

export interface WorkspaceFileStatResult {
  path: string;
  size: number;
  mtime: number;
  isFile: boolean;
  isDirectory: boolean;
  language?: string;
  mimeType?: string;
}

export interface WorkspaceFileDeleteParams {
  workspaceId: string;
  path: string;
  expectedMtime?: number;
}

export interface WorkspaceDirListParams {
  workspaceId: string;
  /** Absolute, or relative to the workspace root; empty for the root itself. */
  path?: string;
}

export interface WorkspaceDirEntry {
  name: string;
  /** Absolute path. */
  path: string;
  kind: 'dir' | 'file';
}

export interface WorkspaceDirListResult {
  path: string;
  /** Folders first, then files, each sorted by name. */
  entries: WorkspaceDirEntry[];
  /** More entries existed than the host returns in one listing. */
  truncated: boolean;
}

export interface WorkspaceFileDeleteResult {
  path: string;
  deleted: boolean;
  reason?: 'not-found';
}

/** Host → plugin event: a workspace file changed (protocol 11). */
export interface FileChangedEvent {
  /** Absolute workspace root, or null when it could not be resolved. */
  workspaceId: string | null;
  path: string;
  kind: 'create' | 'change' | 'delete' | 'rename';
  oldPath?: string;
  source: 'agent' | 'checkpoint' | 'revert' | 'rename' | 'editor' | 'plugin' | 'external';
  mtime?: number;
  size?: number;
  /** Monotonic host sequence for ordering. */
  seq?: number;
}

/** `subprocess.*` payloads (protocol 12). */
export interface SubprocessSpawnParams {
  processId: string;
  workspaceId?: string;
}

export interface SubprocessSpawnResult {
  sessionId: string;
  pid: number;
  command: string;
}

export interface SubprocessWriteParams {
  sessionId: string;
  dataB64: string;
}

export interface SubprocessWriteResult {
  bytes: number;
}

export interface SubprocessKillParams {
  sessionId: string;
  signal?: 'SIGTERM' | 'SIGKILL';
}

export interface SubprocessSessionInfo {
  sessionId: string;
  processId: string;
  pid: number;
  workspaceId?: string;
}

export interface SubprocessListResult {
  sessions: SubprocessSessionInfo[];
}

export interface SubprocessOutputEvent {
  sessionId: string;
  seq: number;
  dataB64: string;
}

export interface SubprocessExitEvent {
  sessionId: string;
  code: number | null;
  signal: string | null;
}

export type PanelTabKeepAlive = 'always' | 'lru' | 'never';

/** `panel.setTabState`: pin or release one tab (protocol 11). */
export interface PanelSetTabStateParams {
  panelId: string;
  tabId: string;
  /** null clears the override. */
  keepAlive: PanelTabKeepAlive | null;
}
