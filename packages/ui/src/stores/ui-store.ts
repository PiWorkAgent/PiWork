import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { setPanelLayoutWorkspace, usePanelStore } from './panel-store';
import { useComposerStore } from './composer-store';
import { windowScopedStorage, hasDesktopWindowApi } from '@/lib/window-identity';
import { isTextPath } from '@pi/types';
import { decideFileOpen, getFileOpenChoice, type FileOpenChoice } from '@/lib/file-open';
import { toast } from './toast-store';
import { t } from '@/i18n';
import { openWithSystemApp } from '@/lib/utils';

export interface OpenFileOptions {
  /** Jump to this 1-based line in the editor. */
  line?: number;
  /** Override the stored per-extension preference for this one open. */
  prefer?: FileOpenChoice;
  /** Default true. Set false for background auto-open (never hijack the OS). */
  fallbackToSystem?: boolean;
}

function electronInvoke(): ((channel: string, ...args: unknown[]) => Promise<unknown>) | undefined {
  return (
    window as unknown as { electronAPI?: { invoke?: (channel: string, ...args: unknown[]) => Promise<unknown> } }
  ).electronAPI?.invoke;
}

async function findPreviewPanel(path: string): Promise<string | null> {
  const invoke = electronInvoke();
  if (!invoke) return null;
  try {
    const res = (await invoke('pi:plugin:find-preview', { path })) as
      | { panelId?: string | null }
      | undefined;
    return res?.panelId ?? null;
  } catch {
    return null;
  }
}

/** Which plugin panel claims text editing for this file (protocol 11). */
async function findEditorPanel(path: string): Promise<string | null> {
  const invoke = electronInvoke();
  if (!invoke) return null;
  try {
    const res = (await invoke('pi:plugin:find-editor', { path })) as
      | { panelId?: string | null }
      | undefined;
    return res?.panelId ?? null;
  } catch {
    return null;
  }
}

/**
 * One "no editor plugin" notice per session: a multi-file drop would open
 * several files and stack one toast per file. A successful open resets it, so
 * losing the plugin again later still says why.
 */
let editorFallbackNoticeShown = false;

/**
 * Open a text file in the plugin editor that claims it. The host no longer has
 * an editor of its own: with no usable plugin (none installed, disabled,
 * incompatible) the file goes to the system app and a toast points at the
 * one-click restore in 设置 → 通用. The identity is the absolute path, so a
 * second open focuses the existing tab and merges the new `line` into params.
 */
export async function openFileInEditor(path: string, line?: number): Promise<void> {
  const panelId = await findEditorPanel(path);
  if (panelId) {
    editorFallbackNoticeShown = false;
    useUIStore.setState({ rightPanelOpen: true });
    usePanelStore.getState().openPanel(panelId, {
      focus: true,
      identity: `file:${path}`,
      params: { file: path, ...(line && line > 0 ? { line } : {}) },
    });
    return;
  }
  openWithSystemApp(path, useUIStore.getState().activeWorkspaceId ?? undefined);
  if (!editorFallbackNoticeShown) {
    editorFallbackNoticeShown = true;
    toast(t('没有可用的编辑器插件，已用系统应用打开文件。可以在 设置 → 通用 里恢复。'));
  }
}

function openViewerPanel(panelId: string, path: string): void {
  useUIStore.setState({ rightPanelOpen: true });
  // The store routes this into the FOCUSED editor group: it reuses that
  // group's empty tab or opens a new tab there, leaving every other group
  // untouched. That is exactly the VS Code editor-group behaviour.
  usePanelStore.getState().openPanel(panelId, { focus: true, params: { file: path } });
}

/** Explicit preview — "Open with → Viewer" and callers that must not reach an editor. */
export async function openFileInViewer(path: string): Promise<boolean> {
  const panelId = await findPreviewPanel(path);
  if (!panelId) return false;
  openViewerPanel(panelId, path);
  return true;
}

/**
 * The single entry point for "open this file".
 *
 * Text opens in the editor (the rule the agent's grep/edit already imply);
 * non-text goes to a claiming viewer and falls back to the system. A stored
 * per-extension preference overrides the default, and `prefer` overrides that
 * for one click (Open With).
 *
 * Exported so a multi-file drop can await routing in drop order — concurrent
 * `find-preview` responses would otherwise open the tabs in arbitrary order
 * and focus the wrong one.
 */
export async function openFileInWorkspace(
  path: string,
  options: OpenFileOptions = {},
): Promise<void> {
  useUIStore.setState({ activePreviewFilePath: path });
  const isText = isTextPath(path);
  const preference = options.prefer ?? getFileOpenChoice(path);
  // Only ask the plugin registry when the answer can matter.
  const wantsPreview = !isText || preference === 'viewer';
  const previewPanel = wantsPreview ? await findPreviewPanel(path) : null;
  const target = decideFileOpen({ isText, preference, hasPreview: previewPanel !== null });

  if (target === 'editor') {
    await openFileInEditor(path, options.line);
    return;
  }
  if (target === 'viewer') {
    if (previewPanel) {
      openViewerPanel(previewPanel, path);
      return;
    }
    // The claim vanished between lookup and open; a text file still has a home.
    if (isText) {
      await openFileInEditor(path, options.line);
      return;
    }
  }
  if (options.fallbackToSystem !== false) {
    openWithSystemApp(path, useUIStore.getState().activeWorkspaceId ?? undefined);
  }
}

type ConnectionStatus = 'connected' | 'disconnected' | 'connecting';

/** The settings sections the dialog's side menu can show. */
export type SettingsSection =
  | 'general'
  | 'models'
  | 'context'
  | 'storage'
  | 'voice'
  | 'tools'
  | 'skills'
  | 'mcp'
  | 'about';

interface UIState {
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
  activePreviewFilePath: string | null;
  sidebarOpen: boolean;
  rightPanelOpen: boolean;
  /**
   * Centre column visibility. Hidden with CSS (`hidden`), never unmounted —
   * the centre owns the composer, and a plugin `chat.send` still has to reach
   * it while the column is hidden.
   */
  centerPanelOpen: boolean;
  /**
   * Put the chat to the RIGHT of the work panel. People who drive the panel —
   * browser, viewer, a document — read it as the primary surface and want the
   * conversation as a side column. The sidebar is the platform's left rail
   * and never moves, so with it open this reads sidebar | panel | chat.
   */
  chatRightOfPanels: boolean;
  /**
   * Settings is a centred dialog, not a column view: its pages need more room
   * than the 300px sidebar can give, and configuration is an interruption of
   * the workspace rather than a place to work in. Opening it also silences
   * every native panel view (see LiveSlot) — those sit above the DOM and would
   * otherwise cover the dialog and swallow its clicks.
   */
  settingsOpen: boolean;
  /**
   * The section the dialog shows. It lives here, not in the dialog, because
   * entry points other than the rail open it at a specific page — a failed run
   * with no model configured opens 设置 → 模型 directly.
   */
  settingsSection: SettingsSection;
  rightPanelWidth: number;
  leftPanelWidth: number;
  compactMode: boolean;
  /**
   * Skills switched off in Settings → Skills. This is a UI-level availability
   * list (the SDK has no global skill switch): disabled skills disappear from
   * the composer and never reach a prompt.
   */
  disabledSkills: string[];
  connectionStatus: ConnectionStatus;
  /**
   * State of the "always keep a conversation ready" bootstrap (the composer's
   * ensure-session effect). The centre panel renders it while the window has a
   * workspace but no session — that gap is either a normal async moment or a
   * real failure, and the empty state has to say which.
   */
  sessionBootstrapStatus: 'idle' | 'creating' | 'failed';
  sessionBootstrapError: string | null;
  /** Bumped by the empty state's retry button; the bootstrap effect depends on it. */
  sessionBootstrapAttempt: number;
  beginSessionBootstrap: () => void;
  failSessionBootstrap: (message: string) => void;
  finishSessionBootstrap: () => void;
  retrySessionBootstrap: () => void;

  setActiveWorkspace: (id: string | null) => void;
  /**
   * Set workspace and session in one update. Use when the session for the new
   * workspace is already prepared — see `switchWorkspace()` in lib/. Setting
   * them separately renders a frame with a workspace but no session, which
   * makes the centre panel flash.
   */
  setActiveWorkspaceAndSession: (workspaceId: string | null, sessionId: string | null) => void;
  setActiveSession: (id: string | null) => void;
  setActivePreviewFile: (path: string | null) => void;
  toggleSidebar: () => void;
  toggleRightPanel: () => void;
  toggleCenterPanel: () => void;
  toggleChatSide: () => void;
  openSettings: (section?: SettingsSection) => void;
  setSettingsOpen: (open: boolean) => void;
  setSettingsSection: (section: SettingsSection) => void;
  setSidebarOpen: (open: boolean) => void;
  setRightPanelOpen: (open: boolean) => void;
  setCenterPanelOpen: (open: boolean) => void;
  setRightPanelWidth: (width: number) => void;
  setLeftPanelWidth: (width: number) => void;
  setCompactMode: (compact: boolean) => void;
  toggleSkillEnabled: (skillId: string) => void;
  setConnectionStatus: (status: ConnectionStatus) => void;
}

export const useUIStore = create<UIState>()(
  persist(
    (set) => ({
      activeWorkspaceId: null,
      activeSessionId: null,
      activePreviewFilePath: null,
      sidebarOpen: true,
      rightPanelOpen: false,
      centerPanelOpen: true,
      chatRightOfPanels: false,
      settingsOpen: false,
      settingsSection: 'general',
      rightPanelWidth: 600,
      // A comfortable width for the session list and file tree, and the width
      // the column is dragged from.
      leftPanelWidth: 300,
      compactMode: false,
      disabledSkills: [],
      connectionStatus: 'connecting',
      sessionBootstrapStatus: 'idle',
      sessionBootstrapError: null,
      sessionBootstrapAttempt: 0,

      // A workspace change also switches which saved panel layout applies —
      // layouts belong to the folder, not to the window.
      setActiveWorkspace: (id) => {
        useComposerStore.getState().enterSession(null);
        // A failure belonged to the OLD workspace; the bootstrap re-runs for
        // the new one, so clear it instead of showing a stale error there.
        set({
          activeWorkspaceId: id,
          activeSessionId: null,
          sessionBootstrapStatus: 'idle',
          sessionBootstrapError: null,
        });
        setPanelLayoutWorkspace(id);
      },
      setActiveWorkspaceAndSession: (workspaceId, sessionId) => {
        useComposerStore.getState().enterSession(sessionId);
        set({
          activeWorkspaceId: workspaceId,
          activeSessionId: sessionId,
          sessionBootstrapStatus: 'idle',
          sessionBootstrapError: null,
        });
        setPanelLayoutWorkspace(workspaceId);
      },
      // Switch the panel store's session slice BEFORE the session id reaches
      // React. Child LiveSlots react to `activeSessionId` in effects that run
      // before the App's enterSession effect; if the tabs were still mounted
      // there, every stashed panel would re-report itself as belonging to the
      // NEW session (and the browser's host↔engine mapping would go stale).
      // Doing the swap synchronously makes the old tabs disappear from the
      // render before any of them can observe the new session.
      setActiveSession: (id) => {
        usePanelStore.getState().enterSession(id);
        // Swap the visible live-run slot and draft in the same synchronous
        // step, so the first frame of the new conversation is idle unless it
        // has a run of its own.
        useComposerStore.getState().enterSession(id);
        set({ activeSessionId: id, sessionBootstrapStatus: 'idle', sessionBootstrapError: null });
      },
      // Retained name for existing call sites: opening a file is now routed by
      // `openFileInWorkspace` (text → editor, non-text → viewer → system).
      setActivePreviewFile: (path) => {
        if (!path) {
          set({ activePreviewFilePath: null });
          return;
        }
        void openFileInWorkspace(path);
      },
      toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
      toggleRightPanel: () => set((s) => ({ rightPanelOpen: !s.rightPanelOpen })),
      // "Visible" means not closed AND not covered by a maximized right panel —
      // the toggle's pressed state follows the same definition, so clicking
      // while maximized reveals the chat by dropping the maximize.
      toggleCenterPanel: () => set((s) => ({ centerPanelOpen: !s.centerPanelOpen })),
      toggleChatSide: () => set((s) => ({ chatRightOfPanels: !s.chatRightOfPanels })),
      openSettings: (section) =>
        set(section ? { settingsOpen: true, settingsSection: section } : { settingsOpen: true }),
      setSettingsOpen: (open) => set({ settingsOpen: open }),
      setSettingsSection: (section) => set({ settingsSection: section }),
      setSidebarOpen: (open) => set({ sidebarOpen: open }),
      setRightPanelOpen: (open) => set({ rightPanelOpen: open }),
      setCenterPanelOpen: (open) => set({ centerPanelOpen: open }),
      setRightPanelWidth: (width) => set({ rightPanelWidth: width }),
      setLeftPanelWidth: (width) => set({ leftPanelWidth: width }),
      setCompactMode: (compact: boolean) => set({ compactMode: compact }),
      toggleSkillEnabled: (skillId: string) =>
        set((s) => ({
          disabledSkills: s.disabledSkills.includes(skillId)
            ? s.disabledSkills.filter((id) => id !== skillId)
            : [...s.disabledSkills, skillId],
        })),
      setConnectionStatus: (status) => set({ connectionStatus: status }),
      beginSessionBootstrap: () =>
        set({ sessionBootstrapStatus: 'creating', sessionBootstrapError: null }),
      failSessionBootstrap: (message) =>
        set({ sessionBootstrapStatus: 'failed', sessionBootstrapError: message }),
      finishSessionBootstrap: () =>
        set({ sessionBootstrapStatus: 'idle', sessionBootstrapError: null }),
      retrySessionBootstrap: () =>
        set((s) => ({
          sessionBootstrapAttempt: s.sessionBootstrapAttempt + 1,
          sessionBootstrapStatus: 'creating',
          sessionBootstrapError: null,
        })),
    }),
    {
      name: 'pi-ui-storage',
      // One set of layout preferences per window: two windows of the same app
      // share localStorage, so an unscoped key would make them fight.
      storage: createJSONStorage(() => windowScopedStorage('pi-ui-storage')),
      // Web (and any first launch before a window context arrives) restores
      // its workspace from this store — point the panel layout at it too.
      onRehydrateStorage: () => (state) => {
        if (state?.activeWorkspaceId) setPanelLayoutWorkspace(state.activeWorkspaceId);
      },
      partialize: (state) => ({
        // Which conversation a window shows is owned by MAIN (window state +
        // the session claim) and delivered over pi:window:context. Persisting
        // it per window would make it a second, silently diverging source of
        // truth; the web build has no main process, so it keeps persisting.
        ...(hasDesktopWindowApi()
          ? {}
          : {
              activeWorkspaceId: state.activeWorkspaceId,
              activeSessionId: state.activeSessionId,
            }),
        sidebarOpen: state.sidebarOpen,
        // rightPanelOpen is intentionally NOT persisted: the right side
        // defaults to the icon rail only — panels open on explicit action
        // (rail click) or agent event, never restored open across restarts.
        // centerPanelOpen likewise: the chat is the app's primary surface —
        // a launch that restores it hidden would read as broken.
        rightPanelWidth: state.rightPanelWidth,
        // A layout preference like the widths above, not a view state: someone
        // who reads the panel and keeps the chat on the right wants it back
        // that way after a restart.
        chatRightOfPanels: state.chatRightOfPanels,
        leftPanelWidth: state.leftPanelWidth,
        compactMode: state.compactMode,
        disabledSkills: state.disabledSkills,
      }),
    },
  ),
);
