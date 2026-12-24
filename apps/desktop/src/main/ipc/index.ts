import { ipcMain, dialog, app } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { SettingsManager } from '@earendil-works/pi-coding-agent';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  createRealWorkspaceService,
  createRealSessionService,
  createRealFileService,
  createRealConfigService,
  createRealChatService,
  createRealAuthService,
} from '@pi/sdk-wrapper/adapters';
import type { PluginDoc, RealChatServiceOptions } from '@pi/sdk-wrapper/adapters';
import type { WorkspaceService, SessionService, FileService, ConfigService, ChatService, AuthService, SendMessageParams, FileSearchOptions } from '@pi/sdk-wrapper';
import type {
  EmbeddingTestResult,
  FileIndexSettings,
  FileIndexStatus,
  Message,
} from '@pi/types';
import { windows } from '@main/windows';
import { APP_NAME } from '@main/branding';
import { hostWindowOf } from './guard';
import { createAuthIpc, type AuthIpc } from './auth.js';
import {
  commitWorkspace,
  listBranches,
  pullWorkspace,
  readGitLog,
  pushWorkspace,
  switchBranch,
  readGitStatus,
  readWorkspaceDiff,
  registerGitIpc,
  type GitActionResult,
  type GitBranchesResult,
  type GitDiffResult,
  type GitLogResult,
  type GitStatusResult,
} from './git.js';
import { registerCheckpointIpc } from '@main/checkpoints';

// Services are created during registerIpcHandlers() (called from app.whenReady)
// to avoid module-load-time initialization in packaged builds.
let workspaceService: WorkspaceService;
let sessionService: SessionService;
let fileService: FileService;
let configService: ConfigService;
let chatService: ChatService;
let authService: AuthService;
let authIpc: AuthIpc;
let fileIndexIpc: FileIndexIpc | undefined;

/**
 * One conversation's transcript, for the review capability (`changes.agent`,
 * protocol 13). The plugin panel gets the per-file summary, never this list;
 * these two helpers exist so the capability handlers do not reach into the
 * module-level services themselves. They are called after registration, so
 * resolving the service at call time (rather than capturing it) is required.
 */
export async function hostSessionMessages(sessionId: string): Promise<Message[]> {
  const session = await sessionService.get(sessionId);
  return session.messages;
}

/** Working-tree diff for `changes.git` — same reader as the host IPC. */
export function hostWorkspaceDiff(workspaceId: string): Promise<GitDiffResult> {
  return readWorkspaceDiff(workspaceService, workspaceId);
}

/** Git status / commit / push for the plugin capabilities (protocol 15). */
export const hostGit = {
  status: (workspaceId: string): Promise<GitStatusResult> =>
    readGitStatus(workspaceService, workspaceId),
  commit: (workspaceId: string, message: string): Promise<GitActionResult> =>
    commitWorkspace(workspaceService, workspaceId, message),
  push: (workspaceId: string): Promise<GitActionResult> =>
    pushWorkspace(workspaceService, workspaceId),
  pull: (workspaceId: string): Promise<GitActionResult> =>
    pullWorkspace(workspaceService, workspaceId),
  log: (workspaceId: string, limit?: number): Promise<GitLogResult> =>
    readGitLog(workspaceService, workspaceId, limit),
  branches: (workspaceId: string): Promise<GitBranchesResult> =>
    listBranches(workspaceService, workspaceId),
  switchBranch: (
    workspaceId: string,
    target: { branch?: string; remote?: string; create?: boolean },
  ): Promise<GitActionResult> => switchBranch(workspaceService, workspaceId, target),
};

/**
 * The slice of the workspace file index the renderer can configure. Building
 * and querying stay in main; this surface is settings, status and a rebuild.
 */
export interface FileIndexIpc {
  getSettings(): FileIndexSettings;
  setSettings(patch: Partial<FileIndexSettings>): FileIndexSettings;
  status(): FileIndexStatus;
  reindex(): Promise<FileIndexStatus>;
  testEmbedding(input: {
    provider: string;
    model: string;
    baseUrl?: string;
  }): Promise<EmbeddingTestResult>;
  /** Fire-and-forget background build (used when a workspace's tree loads). */
  ensure(workspacePath: string): void;
}

interface SdkRequest {
  id: string;
  method: string;
  params: unknown;
}

export interface RegisterIpcHandlersOptions {
  /** Supplies plugin-contributed agent tools (customTools for the SDK). */
  customToolsProvider?: () => unknown[];
  /** Supplies the installed-plugins index (each plugin's PLUGIN.md) for the system prompt. */
  pluginDocsProvider?: () => PluginDoc[];
  /** Per-session host hook (e.g. the permission gate) — see RealChatServiceOptions. */
  onSessionCreated?: RealChatServiceOptions['onSessionCreated'];
  /** Observability: prompt submission boundary (chat adapter). */
  onPromptSubmitted?: RealChatServiceOptions['onPromptSubmitted'];
  /** Observability: agent session event stream (chat adapter). */
  onSessionEvent?: RealChatServiceOptions['onSessionEvent'];
  /** Observability: logical model request start. */
  onModelRequestStart?: RealChatServiceOptions['onModelRequestStart'];
  /** Observability: raw HTTP request/response capture. */
  onModelHttpCapture?: RealChatServiceOptions['onModelHttpCapture'];
  /** Once per settled agent run — see RealChatServiceOptions.onRunSettled. */
  onRunSettled?: RealChatServiceOptions['onRunSettled'];
  /** Settings → 工具 switches, merged into every session's tool denylist. */
  getGlobalDisabledTools?: RealChatServiceOptions['getGlobalDisabledTools'];
  /** Called after the run is aborted and before the session file is removed. */
  onSessionDeleted?: (sessionId: string) => void;
  /** MCP servers — see RealChatServiceOptions.mcp. */
  mcp?: RealChatServiceOptions['mcp'];
  /** Ephemeral ambient context before each LLM call (right-column ledger). */
  panelContextProvider?: RealChatServiceOptions['panelContextProvider'];
  /** Workspace file map (settings/status/IPC); the index itself lives in main. */
  fileIndex?: FileIndexIpc;
}

let onSessionDeletedHook: ((sessionId: string) => void) | undefined;

export function registerIpcHandlers(
  settingsManager: SettingsManager,
  modelRuntime?: ModelRuntime,
  options?: RegisterIpcHandlersOptions,
): { chatService: ChatService } {
  // One ModelRuntime for the whole process: config writes and chat's visible
  // model list must read the same catalog. When the host does not pass one in,
  // the adapters lazily create (and share) their own.
  // app.getPath('home') is stable across platforms and never points inside
  // the app bundle (unlike process.cwd() in packaged builds).
  const defaultCwd = app.getPath('home');

  fileIndexIpc = options?.fileIndex;
  workspaceService = createRealWorkspaceService();
  // Read-only git diff for the review panel (workspace-scoped, no path from
  // the renderer). Separate from the SDK request router: it's desktop-only.
  registerGitIpc(workspaceService);
  registerCheckpointIpc();
  // Language services belong to the editor plugin now (managed subprocesses);
  // the host keeps no LSP of its own.
  sessionService = createRealSessionService();
  fileService = createRealFileService();
  configService = createRealConfigService(defaultCwd, undefined, modelRuntime, settingsManager);

  // Sign-in for built-in providers. The flow runs inside the adapter (OAuth
  // callback servers, device codes, auth.json writes); this layer only routes
  // its events to the window that started it.
  authIpc = createAuthIpc({
    getService: () => authService,
    broadcast: (channel, payload) => windows.broadcast(channel, payload),
  });
  authService = createRealAuthService({
    settingsManager,
    runtime: modelRuntime,
    sink: authIpc.sink,
    agentName: APP_NAME,
  });

  onSessionDeletedHook = options?.onSessionDeleted;
  chatService = createRealChatService(defaultCwd, modelRuntime, settingsManager, {
    customToolsProvider: options?.customToolsProvider,
    pluginDocsProvider: options?.pluginDocsProvider,
    onSessionCreated: options?.onSessionCreated,
    onPromptSubmitted: options?.onPromptSubmitted,
    onSessionEvent: options?.onSessionEvent,
    onModelRequestStart: options?.onModelRequestStart,
    onModelHttpCapture: options?.onModelHttpCapture,
    onRunSettled: options?.onRunSettled,
    getGlobalDisabledTools: options?.getGlobalDisabledTools,
    mcp: options?.mcp,
    panelContextProvider: options?.panelContextProvider,
  });

  // The renderer owns "which workspace is on screen" — a view fact, not a
  // session one — so main has no other way to learn it. Each window reports
  // into its own context: with several windows open, "the active workspace"
  // is the focused window's, never a module-level global.
  ipcMain.handle(
    'pi:agent:set-active-workspace',
    (event, workspace: { id?: string; path?: string } | null) => {
      const ctx = hostWindowOf(event);
      if (!ctx) return;
      windows.setWorkspace(
        ctx.windowId,
        workspace?.path ? { id: workspace.id ?? '', path: workspace.path } : null,
      );
    },
  );

  // Same view-fact reasoning for the conversation: the renderer switches
  // sessions, main has no other way to learn it. The handler lives with the
  // other plugin IPC (registerPluginIpcHandlers), which holds the PluginSystem.

  // ── Standard request/response ──
  ipcMain.handle('pi:sdk:request', async (event, request: SdkRequest) => {
    const { id, method, params } = request;
    try {
      if (!hostWindowOf(event)) throw new Error('untrusted IPC sender');
      enforceSessionOwnership(event, method, params);
      const result = await routeRequest(method, params, event);
      return { id, result };
    } catch (error) {
      return {
        id,
        error: {
          code: -1,
          message: error instanceof Error ? error.message : 'Unknown error',
        },
      };
    }
  });

  // ── Streaming request ──
  ipcMain.handle('pi:sdk:stream', async (event, { method, params, streamId }) => {
    const [service, action] = (method as string).split('.');
    if (service !== 'chat' || action !== 'sendMessageStream') {
      event.sender.send('pi:stream:chunk:' + streamId, {
        type: 'error',
        error: `Unsupported streaming method: ${method}`,
      });
      // The renderer treats invoke rejection as the terminal outcome; an
      // error chunk alone no longer ends the stream (see IPCTransport).
      throw new Error(`Unsupported streaming method: ${method}`);
    }

    const p = params as unknown as SendMessageParams;

    try {
      if (!hostWindowOf(event)) throw new Error('untrusted IPC sender');
      enforceSessionOwnership(event, method, params);
      await chatService.sendMessageStream(
        p,
        (chunk) => {
          event.sender.send('pi:stream:chunk:' + streamId, chunk);
        },
      );
      event.sender.send('pi:stream:chunk:' + streamId, { type: 'done' });
    } catch (err) {
      event.sender.send('pi:stream:chunk:' + streamId, {
        type: 'error',
        error: err instanceof Error ? err.message : 'Unknown error',
      });
      // A settled failure has to reject the invoke: the renderer now keeps
      // listening through per-attempt error chunks (auto-retry), so the
      // rejection is what finally ends the run.
      throw err;
    }
  });

  // ── Stream abort (for AbortSignal-based cancellation from renderer) ──
  ipcMain.handle('pi:sdk:stream:abort', async (_event, payload: unknown) => {
    const { streamId, sessionId } = (payload ?? {}) as {
      streamId?: unknown;
      sessionId?: unknown;
    };
    // stopGeneration keys on the conversation, not the random stream id.
    // An unknown target is a no-op — never fall through to abort-all.
    const target =
      typeof sessionId === 'string' && sessionId
        ? sessionId
        : typeof streamId === 'string'
          ? streamId
          : '';
    if (!target) return;
    await chatService.stopGeneration(target);
  });

  return { chatService };
}

/**
 * Chat actions that write to a conversation's transcript or run. A session is
 * claimed by exactly one window, so a call for a session owned by a window
 * other than the caller's is refused — otherwise two windows could steer (or
 * abort) one live AgentSession.
 */
const WRITE_CHAT_ACTIONS = new Set([
  'sendMessage',
  'sendMessageStream',
  'steer',
  'followUp',
  'navigateTree',
  'switchBranch',
  'compact',
  'stopGeneration',
]);

function enforceSessionOwnership(event: IpcMainInvokeEvent, method: string, params: unknown): void {
  const [service, action] = method.split('.');
  if (service !== 'chat' || !WRITE_CHAT_ACTIONS.has(action)) return;
  const sessionId = (params as { sessionId?: unknown } | null)?.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) return;

  const caller = windows.byWebContents(event.sender);
  if (!caller) return; // plugin view / unknown sender: legacy behaviour
  const owner = windows.activeOwnerOf(sessionId);
  if (owner && owner.windowId !== caller.windowId) {
    throw new Error('该会话已在另一个窗口打开，请在那个窗口里继续');
  }
  // A run belongs to the window that started it, even after the user
  // navigates that window to another conversation.
  windows.touchRunOwner(sessionId, caller.windowId);
}

async function routeRequest(
  method: string,
  params: unknown,
  event?: IpcMainInvokeEvent,
): Promise<unknown> {
  const [service, action] = method.split('.');
  if (!service || !action) {
    throw new Error(`Invalid method format: ${method}`);
  }

  switch (service) {
    case 'workspace': return handleWorkspace(action, params);
    case 'session': return handleSession(action, params);
    case 'chat': return handleChat(action, params);
    case 'file': return handleFile(action, params);
    case 'fileIndex': return handleFileIndex(action, params);
    case 'config': return handleConfig(action, params);
    // Auth is the one service whose state is per-window (a login belongs to
    // the window that started it), so it needs the caller, not just the args.
    case 'auth': return authIpc.handle(action, params, event!.sender);
    case 'system': return handleSystem(action, event);
    default:
      throw new Error(`Unknown service: ${service}`);
  }
}

async function handleWorkspace(action: string, params: unknown): Promise<unknown> {
  const p = params as Record<string, unknown>;
  switch (action) {
    case 'list': return workspaceService.list();
    case 'get': return workspaceService.get(p.id as string);
    case 'create': return workspaceService.create(p.name as string, p.path as string);
    case 'delete': return workspaceService.delete(p.id as string);
    case 'update': return workspaceService.update(p.id as string, p.data as Record<string, unknown>);
    default: throw new Error(`Unknown workspace action: ${action}`);
  }
}

async function handleSession(action: string, params: unknown): Promise<unknown> {
  const p = params as Record<string, unknown>;
  switch (action) {
    case 'list': return sessionService.list(p.workspaceId as string);
    case 'get': return sessionService.get(p.id as string);
    case 'create': return sessionService.create(p.workspaceId as string, p.title as string | undefined);
    case 'delete': {
      const id = p.id as string;
      // Stop first: the run may be blocked inside asktool (holding a promise
      // and a card), and deleting the file under a live writer is worse.
      try { await chatService.stopGeneration(id); } catch { /* best-effort */ }
      onSessionDeletedHook?.(id);
      // No window owns a deleted conversation any more; if it was open
      // elsewhere, that window falls back to the workspace's next session.
      windows.releaseActiveSession(id);
      return sessionService.delete(id);
    }
    case 'updateTitle': return sessionService.updateTitle(p.id as string, p.title as string);
    case 'clear': {
      // Clear in place: the conversation keeps its file and id (so the window's
      // panels and plugin state stay put) and loses its messages.
      const id = p.id as string;
      // A live run is a writer: stop it, then wait for the session to settle so
      // the agent session can be retired before the file is rewritten.
      try { await chatService.stopGeneration(id); } catch { /* best-effort */ }
      for (let i = 0; i < 40 && chatService.isSessionBusy?.(id); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // Retire before rewriting: the SDK flushes on shutdown, and those entries
      // must land in the transcript we are about to drop.
      await chatService.resetSession?.(id);
      await sessionService.clear(id);
      // Other windows showing this conversation redraw from the empty file.
      windows.broadcast('pi:session:cleared', { sessionId: id });
      return { ok: true };
    }
    case 'getTree': return sessionService.getTree(p.id as string);
    case 'exportRaw': return sessionService.exportRaw(p.id as string);
    case 'fork': {
      const sourceId = p.sourceId as string;
      // The copy reads the source transcript; a run in flight would make the
      // copy a half-written turn. The chat service owns that state.
      if (chatService.isSessionBusy?.(sourceId)) {
        throw new Error('当前对话正在运行，结束后再创建分支');
      }
      return sessionService.fork(
        sourceId,
        p.throughEntryId as string,
        p.title as string | undefined,
      );
    }
    default: throw new Error(`Unknown session action: ${action}`);
  }
}

async function handleChat(action: string, params: unknown): Promise<unknown> {
  const p = params as Record<string, unknown>;
  switch (action) {
    case 'sendMessage':
      return chatService.sendMessage(p as unknown as SendMessageParams);
    case 'getMessages':
      return chatService.getMessages(p.sessionId as string, p.limit as number | undefined, p.offset as number | undefined);
    case 'stopGeneration':
      return chatService.stopGeneration(p.sessionId as string);
    case 'steer':
      return chatService.steer(p.sessionId as string, p.content as string, p.images as any);
    case 'followUp':
      return chatService.followUp(p.sessionId as string, p.content as string, p.images as any);
    case 'navigateTree':
      return chatService.navigateTree(p.sessionId as string, p.entryId as string, p.options as any);
    case 'switchBranch':
      return chatService.switchBranch(p.sessionId as string, p.entryId as string);
    case 'compact':
      return chatService.compact(p.sessionId as string, p.customInstructions as string | undefined);
    case 'listCommands':
      return chatService.listCommands(p.sessionId as string, p.workspaceCwd as string | undefined);
    case 'reloadResources':
      return chatService.reloadResources?.(p.sessionId as string);
    // ── agent context (Settings → 上下文 and host tools) ──
    case 'getAgentContextConfig':
      return chatService.getAgentContextConfig(
        p.workspacePath as string,
        p.workspaceId as string | undefined,
        p.sessionId as string | undefined,
      );
    case 'reloadAgentContext':
      return chatService.reloadAgentContext(p.workspacePath as string);
    case 'getGlobalContextInfo':
      return chatService.getGlobalContextInfo();
    case 'reloadAgentContextForFile':
      return chatService.reloadAgentContextForFile(
        p.filePath as string,
        p.preferredWorkspace as string | undefined,
      );
    case 'writeContextFile':
      return chatService.writeContextFile(p as unknown as Parameters<typeof chatService.writeContextFile>[0]);
    case 'deleteContextFile':
      return chatService.deleteContextFile(p as unknown as Parameters<typeof chatService.deleteContextFile>[0]);
    default: throw new Error(`Unknown chat action: ${action}`);
  }
}

async function handleFile(action: string, params: unknown): Promise<unknown> {
  const p = params as Record<string, unknown>;
  switch (action) {
    case 'read': return fileService.read(p.workspaceId as string, p.path as string);
    case 'list': {
      // The file tree loading is the earliest reliable "this workspace is on
      // screen" signal; start the map build in the background.
      const workspaceId = p.workspaceId as string;
      if (workspaceId) {
        try {
          fileIndexIpc?.ensure(workspaceId);
        } catch {
          /* indexing is best-effort */
        }
      }
      return fileService.list(workspaceId, (p.directory ?? p.dirPath) as string | undefined);
    }
    case 'write': return fileService.write(p.workspaceId as string, p.path as string, p.content as string);
    case 'delete': return fileService.delete(p.workspaceId as string, p.path as string);
    case 'readOffice': return fileService.readOffice(p.workspaceId as string, p.path as string);
    case 'search': return fileService.search(p.workspaceId as string, p.query as string, p.options as FileSearchOptions | undefined);
    case 'cancelSearch': return fileService.cancelSearch(p.searchId as string);
    default: throw new Error(`Unknown file action: ${action}`);
  }
}

async function handleFileIndex(action: string, params: unknown): Promise<unknown> {
  if (!fileIndexIpc) throw new Error('文件索引仅在桌面应用中可用');
  const p = params as Record<string, unknown>;
  switch (action) {
    case 'getSettings': return fileIndexIpc.getSettings();
    case 'setSettings': return fileIndexIpc.setSettings((p.settings ?? {}) as Partial<FileIndexSettings>);
    case 'status': return fileIndexIpc.status();
    case 'reindex': return fileIndexIpc.reindex();
    case 'testEmbedding':
      return fileIndexIpc.testEmbedding(p as { provider: string; model: string; baseUrl?: string });
    default: throw new Error(`Unknown fileIndex action: ${action}`);
  }
}

async function handleConfig(action: string, params: unknown): Promise<unknown> {
  const p = params as Record<string, unknown>;
  switch (action) {
    case 'get': return configService.get();
    case 'update': return configService.update(p.data as any);
    case 'listModels': return configService.listModels();
    case 'listSkills': return configService.listSkills();
    case 'getSkillPaths': return configService.getSkillPaths();
    case 'setSkillPaths': return configService.setSkillPaths(p.paths as string[]);
    case 'getModelsConfig': return configService.getModelsConfig();
    case 'saveModelsConfig': return configService.saveModelsConfig(p.config as any);
    case 'upsertProvider': return configService.upsertProvider(p.name as string, p.provider as any);
    case 'listRemoteModels':
      return configService.listRemoteModels(
        p as { baseUrl: string; api: string; apiKey: string },
      );
    case 'saveProvider':
      return configService.saveProvider(
        (p.originalName as string | null) ?? null,
        p.name as string,
        p.provider as any,
      );
    case 'deleteProvider': return configService.deleteProvider(p.name as string);
    case 'addModel': return configService.addModel(p.providerName as string, p.model as any);
    case 'deleteModel': return configService.deleteModel(p.providerName as string, p.modelId as string);
    case 'updateModel': return configService.updateModel(p.providerName as string, p.modelId as string, p.model as any);
    default: throw new Error(`Unknown config action: ${action}`);
  }
}

async function handleSystem(action: string, event?: IpcMainInvokeEvent): Promise<unknown> {
  switch (action) {
    case 'selectDirectory': {
      // Parent the picker to the window that asked; an unparented dialog on
      // macOS floats free of the window it belongs to.
      const parent = event ? windows.byWebContents(event.sender)?.win : undefined;
      const options: Electron.OpenDialogOptions = {
        title: 'Select workspace folder',
        properties: ['openDirectory', 'createDirectory'],
      };
      const result = parent
        ? await dialog.showOpenDialog(parent, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }
      return result.filePaths[0];
    }
    default: throw new Error(`Unknown system action: ${action}`);
  }
}
