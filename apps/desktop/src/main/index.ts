import { app, shell } from 'electron';
import { APP_NAME } from '@main/branding';
import { installCrashReporting } from '@main/crash-reporting';
import { hostGit, hostSessionMessages, hostWorkspaceDiff, registerIpcHandlers } from '@main/ipc/index';
import { registerNativeIpcHandlers } from '@main/ipc/native';
import { registerWindowIpcHandlers } from '@main/ipc/windows';
import { registerNotificationIpc } from '@main/ipc/notifications';
import { SettingsManager, ModelRegistry, ModelRuntime, getAgentDir, getShellConfig } from '@earendil-works/pi-coding-agent';
import { createRealWorkspaceService, setSharedModelRuntime } from '@pi/sdk-wrapper/adapters';
import type { RunSettledInfo } from '@pi/sdk-wrapper/adapters';
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { ENGINE_UA, VlmAnalyzer } from '@main/browser';
import { TextModelClient } from '@main/ai/text-model-client';
import { EmbeddingModelClient } from '@main/ai/embedding-model-client';
import { FileIndexService } from '@main/file-index';
import { FileIndexSettingsService } from '@main/file-index/settings';
import { McpConfigStore } from '@main/mcp/config-store';
import { registerMcpIpc } from '@main/mcp/ipc';
import { persistBrowserSessionCookies } from '@main/browser/browser-session';
import { PluginSystem, registerPluginSchemePrivileges } from '@main/plugins';
import { registerPluginIpcHandlers } from '@main/ipc/plugins';
import { registerLiveSlotIpcHandlers } from '@main/plugins/slots';
import { createHostAgentTools, type AgentCustomTool } from '@main/agent-tools';
import { uiAutomation } from '@main/ui-automation';
import { PermissionService, installPermissionGate, registerPermissionIpc } from '@main/permissions';
import { installCheckpointHook, onReviewChanged } from '@main/checkpoints';
import { publishFileChanged, setFileChangePluginSink } from '@main/files/changed';
import { readPermissionMode, writePermissionMode } from '@main/permissions/mode-store';
import { AskService, registerAskIpc } from '@main/asks';
import { TodoService, registerTodoIpc } from '@main/todos';
import { ToolSettingsService, registerToolSettingsIpc } from '@main/preferences/tools';
import { PluginMessageSettingsService } from '@main/preferences/plugin-messages';
import { StorageService, registerStorageIpc, applyStorageSettings } from '@main/storage';
import { ObservabilityService } from '@main/observability/service';
import { registerObservabilityIpc } from '@main/observability/ipc';
import {
  DownloadSourceService,
  ProxyService,
  registerDownloadSourceIpc,
  registerProxyIpc,
} from '@main/network';
import { UpdateManager, UpdatePrefsService, UpdateService, registerUpdateIpc } from '@main/updater';
import { VoiceSettingsService } from '@main/voice/settings';
import { resolveVoiceProvider } from '@main/voice/registry';
import { registerVoiceIpc, warmLocalTts } from '@main/voice/ipc';
import { installMicrophonePermissionHandler } from '@main/voice/permissions';
import { VoiceModelManager } from '@main/voice/builtin/model-manager';
import { voiceInference } from '@main/voice/builtin/inference-client';
import { buildToolCatalog } from '@main/tools/catalog';
import { installToolContractGate } from '@main/tools/contracts';
import { resolveWebToolsDeploymentConfig } from '@main/web-tools/config';
import { resolveTokenHubProviderCredential } from '@main/web-tools/credentials';
import { WebToolsProvider } from '@main/web-tools/provider';
import { windows } from '@main/windows';
import { WindowStateStore } from '@main/window-state';
import { installApplicationMenu } from '@main/menu';
import { applyLoginShellEnv } from '@main/shell-env';
import { registerE2eBridge } from '@main/e2e/bridge';
import type { ToolCatalogEntry } from '@pi/types';

/**
 * Product name — one source of truth for what the OS calls this app.
 *
 * Must run before anything touches `app.getPath('userData')`, which is derived
 * from the name. Without it a development run is literally "Electron" (that is
 * the bundle being executed): Dock tooltip, app menu, userData folder.
 */
app.setName(APP_NAME);

/**
 * E2E runs (e2e/) point this at a throwaway directory so the test profile —
 * settings, window layout, plugin state, logs — never touches the user's real
 * data. Must run before anything reads `userData` (crash reporting does).
 */
const userDataOverride = process.env.PI_USER_DATA_DIR;
if (userDataOverride) app.setPath('userData', userDataOverride);

// Windows groups taskbar entries, toasts and jump lists by AppUserModelID.
// electron-builder stamps the NSIS shortcut with `appId: com.pi.work`; the
// running process has to report the same id, or plugin notifications are
// dropped/unattributed and the taskbar shows the raw exe as a separate app.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.pi.work');
}

/**
 * Electron derives userData from the app name, so renaming the product would
 * silently move it — every setting, the window layout and the permission
 * audit would look reset. Adopt the old directory once, before anything
 * reads the new one.
 *
 * Runs only while the new directory is still absent, so it can never overwrite
 * a live profile. Only the small config files come along: Chromium's caches
 * rebuild themselves, and copying them would stall startup for no gain.
 */
const LEGACY_USER_DATA_DIRS = ['Pi Coding Agent', '@pi/desktop'];
function adoptLegacySettings(): void {
  // A throwaway E2E profile has no history to adopt, and must not write into
  // the real appData directory while it looks.
  if (userDataOverride) return;
  const appData = app.getPath('appData');
  const target = join(appData, APP_NAME);
  if (existsSync(target)) return;
  for (const legacy of LEGACY_USER_DATA_DIRS) {
    const source = join(appData, legacy);
    if (!existsSync(source)) continue;
    mkdirSync(target, { recursive: true });
    let adopted = 0;
    for (const name of readdirSync(source)) {
      if (!/\.(json|jsonl)$/.test(name)) continue;
      copyFileSync(join(source, name), join(target, name));
      adopted += 1;
    }
    console.log(`[userData] adopted ${adopted} file(s) from ${source}`);
    return;
  }
}
adoptLegacySettings();

// Crash capture has to be the first thing that runs: Crashpad must be up
// before anything can crash, and the text log has to exist before the startup
// code below starts emitting diagnostics. It must also come AFTER the legacy
// adoption — it creates `userData`, which is the very thing adoption checks.
installCrashReporting();

// Settings → 存储 may have moved the agent's data directory. The SDK reads
// `PI_CODING_AGENT_DIR` on every `getAgentDir()` call, but the plugin registry
// captures the path when it is constructed — so the choice must be in the
// environment before startup reaches any of that.
applyStorageSettings();

// Enable Chrome DevTools Protocol so external tooling (Playwright, DevTools)
// can connect to the app's own webContents (including the embedded browser
// view) via CDP. Sibling forks of this project bind the same default port —
// PI_CDP_PORT lets a dev run step aside instead of silently losing the race.
// `||` not `??`: an empty-string env var (a common shell-script accident)
// must fall back to 19222, not hand Chromium an unbindable empty port.
app.commandLine.appendSwitch('remote-debugging-port', process.env.PI_CDP_PORT || '19222');

// Contract-level plugin isolation: force every site (each pi-plugin:// origin)
// into its own renderer process. Site isolation is Chromium's default, but
// this pins it as a launch guarantee — plugin UI can never share a renderer
// with the host shell regardless of future policy drift.
// app.commandLine.appendSwitch('site-per-process'); // TEMP: 因果实验

// Prevent Chromium from culling the embedded browser view's compositor surface.
// Without these switches, Chromium's window-occlusion detector and
// background-throttler incorrectly mark the view as occluded
// after certain page navigations (notably zhipin.com's anti-bot
// triggered sub-frame loads). The GPU process then fails to produce
// compositor overlays ("Invalid mailbox" / "non-existent mailbox"
// errors in skia_output_device_buffer_queue.cc and
// shared_image_manager.cc), leaving the view permanently white
// while the underlying webContents still renders correctly.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,IntensiveWakeUpThrottling');
// Task reminders chime when a run finishes in the background — not a user
// gesture, so the AudioContext must be allowed to start on its own.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Every process needs the browser's UA, not just the tab: cross-site iframes
// take theirs from this app-wide fallback, so without it Cloudflare's challenge
// widget saw "@pi/desktop/0.1.0 … Electron/38.8.6" while the top page claimed
// Chrome — a mismatch that marks the client as automation and leaves the
// "verify you are human" box spinning forever. Set before any window exists.
app.userAgentFallback = ENGINE_UA;

/**
 * macOS delivers Finder "Open With" / Dock drops through `open-file`, not
 * argv — the channel `handleLaunchArgs` parses, which is how a second launch
 * on Windows/Linux arrives. Queue until the window registry exists; the event
 * can fire before `whenReady`, and before the first window is restored.
 */
const pendingExternalOpens: string[] = [];
function openExternalTarget(target: string): void {
  if (!app.isReady()) {
    pendingExternalOpens.push(target);
    return;
  }
  // A single file opens its containing project, which is what the workspace
  // model expects; a folder opens itself.
  let workspace = target;
  try {
    if (statSync(target).isFile()) workspace = dirname(target);
  } catch {
    // Nonexistent path: open it anyway and let the workspace surface the error.
  }
  windows.handleLaunchArgs([`--workspace=${workspace}`], { secondInstance: true });
}

const gotLock = app.requestSingleInstanceLock();

// Register the plugin scheme BEFORE app ready — every plugin panel is served
// from a unique `pi-plugin://<pluginId>/` origin (process isolation via site
// isolation; see src/main/plugins/protocol.ts).
registerPluginSchemePrivileges();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    windows.handleLaunchArgs(argv, { secondInstance: true });
  });

  // macOS-only in practice; harmless elsewhere, where the event never fires.
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    openExternalTarget(filePath);
  });

  app.whenReady().then(async () => {
    // Launched from Finder/Dock, the app inherits launchd's bare PATH and never
    // reads the user's shell profile — the agent's bash tool would miss node /
    // pnpm / Homebrew. Resolve the login shell once, before any service spawns
    // a child process (timeout inside; failure keeps the inherited env).
    await applyLoginShellEnv();

    // A dev run has no app bundle, so the Dock shows Electron's own icon.
    // Packaged builds get theirs from the bundle — nothing to do there.
    if (!app.isPackaged) {
      const icon = join(app.getAppPath(), 'build/icon.png');
      if (existsSync(icon)) app.dock?.setIcon(icon);
    }

    // Network (设置 → 通用 → 网络代理): route both Chromium and the main
    // process's fetch through the chosen proxy. Installed before a window
    // exists so the very first provider request already uses the right route;
    // later changes re-apply to both stacks immediately.
    const proxyService = new ProxyService(join(app.getPath('userData'), 'network.json'));
    await proxyService.install();
    registerProxyIpc(proxyService);

    // 设置 → 通用 → 下载源: the app updater and plugin market read the saved
    // source per request, so switching applies without a restart.
    const downloadSource = new DownloadSourceService(
      join(app.getPath('userData'), 'download-source.json'),
    );
    registerDownloadSourceIpc(downloadSource);

    // 设置 → 关于 → 检查更新 / 更新方式. Created after the proxy so every fetch
    // already honours the saved proxy choice. The launch check is scheduled
    // here rather than awaited: it runs in the background, and a found release
    // opens 关于 in the focused window, which is where updates live.
    const updateManager = new UpdateManager({
      service: new UpdateService({
        resolveUrls: (url) => downloadSource.urls(url),
        resolveCheckUrls: (url) => downloadSource.checkUrls(url),
      }),
      sourceKey: () => {
        const { mode, mirror } = downloadSource.get();
        return mode === 'mirror' ? mirror : mode;
      },
      prefs: new UpdatePrefsService(join(app.getPath('userData'), 'update-settings.json')),
      notify: (channel, payload) => windows.broadcast(channel, payload),
      openAbout: () => windows.sendToFocused('pi:update:open', null),
      // A packaged app updates itself; a dev run still checks (so the flow can
      // be seen) but must not pull a release installer on every restart.
      allowAutoDownload: app.isPackaged || process.env.PI_UPDATE_AUTO_DOWNLOAD === '1',
    });
    registerUpdateIpc(updateManager);
    updateManager.scheduleStartupCheck();

    const settingsManager = SettingsManager.create(app.getPath('home'));

    // Shared ModelRuntime — used by the chat service and the browser walk
    // planner's VLM analyzer. pi 1.x resolves models and credentials through an
    // async runtime; the registry is only a synchronous read facade over it.
    const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
    setSharedModelRuntime(modelRuntime);
    const sharedModelRegistry = new ModelRegistry(modelRuntime);
    // VLM analyzer for goal-directed browser navigation (gracefully handles
    // missing VLM config).
    const vlmAnalyzer = new VlmAnalyzer(sharedModelRegistry, { timeoutMs: 15000 });
    // One-shot text completions for plugins (whole-page translation). Uses the
    // same model registry and the user's default chat model.
    const aiClient = new TextModelClient(sharedModelRegistry, settingsManager);

    // ── Workspace file map ──────────────────────────────────────────────
    // One index per workspace, built in the background. The embedding model
    // is a provider the user already configured (TokenHub by default); its key
    // is resolved by name, never copied into the index settings file.
    const fileIndexSettings = new FileIndexSettingsService(
      join(app.getPath('userData'), 'file-index-settings.json'),
    );
    const resolveEmbeddingEndpoint = async (override?: {
      provider: string;
      model: string;
      baseUrl?: string;
    }) => {
      const configured = fileIndexSettings.get().embedding;
      const provider = (override?.provider ?? configured.provider).trim();
      const model = (override?.model ?? configured.model).trim();
      if (!provider || !model) return null;

      const registered = sharedModelRegistry.getRegisteredProviderConfig(provider);
      let baseUrl = (override?.baseUrl ?? configured.baseUrl ?? '').trim();
      if (!baseUrl) baseUrl = registered?.baseUrl?.trim() ?? '';
      if (!baseUrl) {
        baseUrl =
          sharedModelRegistry
            .getAll()
            .find((entry) => entry.provider === provider && entry.baseUrl)
            ?.baseUrl?.trim() ?? '';
      }
      const apiKey = await sharedModelRegistry
        .getApiKeyForProvider(provider)
        .catch(() => undefined);
      if (!baseUrl || !apiKey) return null;
      return { provider, model, baseUrl, apiKey };
    };
    const embeddingClient = new EmbeddingModelClient(() => resolveEmbeddingEndpoint());
    const fileIndexService = new FileIndexService({
      rootDir: join(app.getPath('userData'), 'file-index'),
      aiClient,
      settings: fileIndexSettings,
      embedding: embeddingClient,
      resolveEndpoint: resolveEmbeddingEndpoint,
      onStatus: (status) => windows.broadcast('pi:file-index:status', status),
    });

    injectBundledShell(settingsManager);

    // Handlers the renderer calls during its first paint must exist before
    // any window loads: a packaged build loads file:// in milliseconds and
    // would otherwise hit "No handler registered" on its first invoke.
    registerNativeIpcHandlers(windows);
    registerWindowIpcHandlers(windows);
    registerNotificationIpc(windows);
    registerLiveSlotIpcHandlers({
      forSender: (wc) => windows.byWebContents(wc)?.liveSlots,
    });

    /**
     * Renderer push routed to the window that owns the conversation.
     *
     * A session can be shown in one window while its run was started in that
     * same window (the claim protocol), or — after a session switch — the run
     * belongs to the window that started it (`lastRunOwners`). Either way the
     * card must not land in an unrelated window, and must definitely not be
     * dropped just because the "main" window was closed.
     */
    const sendToSession = (sessionId: string | null | undefined, channel: string, payload: unknown) =>
      windows.sendToSession(sessionId, channel, payload);

    // Permission mode (默认 / 完全访问): one global setting, stored in pi's
    // settings.json under `permissionMode` (unknown keys survive pi's own
    // saves). High-risk calls in default mode block the agent until the
    // renderer's inline approval card answers; 完全访问 lets everything
    // through but leaves an audit line behind.
    const permissionSettingsFile = join(getAgentDir(), 'settings.json');
    const permissionService = new PermissionService(
      (payload) => sendToSession(payload.sessionId, 'pi:permission:request', payload),
      (payload) => sendToSession(payload.sessionId, 'pi:permission:cancelled', payload),
      {
        initialMode: readPermissionMode(permissionSettingsFile),
        onModeChange: (mode) => writePermissionMode(permissionSettingsFile, mode),
      },
    );
    registerPermissionIpc(permissionService, windows);
    const permissionModeFor = (sessionId: string) => permissionService.getMode(sessionId);

    // ── Agent interaction tools (todotool / asktool) ──
    // Both hold state that outlives a single tool call: the checklist survives
    // a renderer reload, and an unanswered question holds the agent turn open
    // until the user answers or the turn aborts. Neither can live in a plugin
    // process (fixed RPC timeout, no cancellation, no abort forwarding).
    const todoService = new TodoService(
      join(app.getPath('userData'), 'agent-todos.json'),
      (snapshot) => sendToSession(snapshot.sessionId, 'pi:todo:changed', snapshot),
    );
    registerTodoIpc(todoService);

    const askService = new AskService({
      sendRequest: (payload) => sendToSession(payload.sessionId, 'pi:ask:request', payload),
      sendCancelled: (payload) => sendToSession(payload.sessionId, 'pi:ask:cancelled', payload),
    });
    registerAskIpc(askService, windows);

    // Tool availability (Settings → 工具). Main-authoritative and read when a
    // session is created, so a switched-off tool is filtered before the model
    // ever sees it. Sessions rebuild lazily on the next send (the adapter
    // compares the list) rather than being cleared here — clearing the cache
    // mid-stream would let a steer build a second writer on the same
    // transcript.
    // Built-in web tools (web_search / web_fetch): TokenHub Search/Fetch API.
    // Credentials come from TOKENHUB_API_KEY, or — when that is unset — from
    // the TokenHub model provider already configured in models.json (the same
    // key the user enables the plugins on). TOKENHUB_WEB_BASE_URL overrides
    // the base URL; otherwise the provider's base URL (minus /v1) or the
    // documented default is used. Without any key the provider is absent and
    // createHostAgentTools registers neither tool, so no schema or prompt
    // guidance for an uncallable tool ever reaches the model. A different
    // provider is a config change (base URL) or a new WebToolsProvider passed
    // here — the tool layer only calls search()/fetchPage().
    const webToolsConfig = await resolveWebToolsDeploymentConfig({
      env: process.env,
      resolveProviderCredential: () => resolveTokenHubProviderCredential(sharedModelRegistry),
    });
    const webTools = webToolsConfig ? new WebToolsProvider({ config: webToolsConfig }) : undefined;

    let toolCatalog: ToolCatalogEntry[] = [];
    const toolSettings = new ToolSettingsService(
      join(app.getPath('userData'), 'tool-settings.json'),
      join(app.getPath('userData'), 'interaction-settings.json'),
    );
    registerToolSettingsIpc(toolSettings, () => toolCatalog);

    // Storage (设置 → 存储): sizes and the agent data directory. The location
    // itself was already applied at the top of this file, before startup.
    registerStorageIpc(new StorageService(app.getPath('userData')));

    // Agent Developer Tools / Observability. Created before the chat service
    // so the runtime hook can forward prompt/event boundaries from the start.
    // Storage is local-only: <userData>/observability.
    const observability = new ObservabilityService(join(app.getPath('userData'), 'observability'), aiClient);
    await observability.init();
    registerObservabilityIpc(observability);

    // MCP servers (设置 → MCP). The config is pi's own `mcp.json`, so the CLI
    // and the app share one list; which workspaces may run a project-scoped
    // file is PiWork's own decision and lives in userData.
    const mcpStore = new McpConfigStore({
      trustPath: join(app.getPath('userData'), 'mcp-trust.json'),
    });

    // Voice (设置 → 语音): provider list + preferences in userData/voice.json.
    // Vendor calls happen in main and local inference in a utility process;
    // the renderer only records, encodes WAV and plays back audio, so vendor
    // keys never enter the renderer and `connect-src` stays 'self'.
    const voiceSettings = new VoiceSettingsService(join(app.getPath('userData'), 'voice.json'));
    const voiceModels = new VoiceModelManager(
      join(app.getPath('userData'), 'voice-models'),
      { onDeleted: (id) => voiceInference.evict(id) },
    );
    void voiceModels.cleanupParts();
    // Filled in once the plugin kernel exists; voice playback state is routed
    // back to plugin backends as the `voice.playback` host event.
    let pluginPlaybackHook: (key: string, playing: boolean) => void = () => undefined;
    registerVoiceIpc(voiceSettings, voiceModels, {
      onPluginPlayback: (key, playing) => pluginPlaybackHook(key, playing),
    });
    installMicrophonePermissionHandler(windows);
    // Warm the local TTS session after the window is up, so the first click on
    // 朗读 does not pay the model-load cost.
    setTimeout(() => warmLocalTts(voiceSettings, voiceModels), 3000);

    // Now that every handler the renderer's boot sequence touches exists,
    // reopen the windows from the previous run (VS Code's `restoreWindows:
    // all` behaviour). Each window's geometry is validated against the
    // displays that exist now. With no saved state, one default window.
    windows.attachStateStore(new WindowStateStore());
    if (windows.restoreWindows() === 0) {
      windows.create({ ...(windows.lastState ?? {}) });
    }

    // Finder/Dock requests that arrived before the registry was ready.
    for (const target of pendingExternalOpens.splice(0)) openExternalTarget(target);

    // Plugin kernel: scan ~/.pi/agent/plugins (plus the dev root when set),
    // spawn backend UtilityProcesses, serve pi-plugin:// and expose IPC.
    // Created BEFORE the SDK IPC handlers so plugin tools can be injected
    // into the agent session (customTools).
    //
    // Backends stay process-global (one per plugin); what became per-window
    // is the browser engine and the panel views. `browserRouter` picks the
    // window a `browser.*` call runs against, and `eventSink` decides which
    // window a plugin event is shown in.
    // Session → workspace, recorded when the session is built: its cwd IS the
    // workspace id (`Workspace.id` is the absolute path). Plugin backends use
    // it to attribute writes to a project. NOT `windows.forSession()`: that
    // answers "which window shows this now", and a window may switch workspace
    // while a run is in flight — the run would land in the new project.
    const sessionWorkspaces = new Map<string, string>();
    const homeCwd = app.getPath('home');
    const rememberSessionWorkspace = (sessionKey: string, cwd: string | undefined): void => {
      if (!sessionKey || sessionKey === 'default') return;
      // The chat adapter falls back to the home directory when a send carries
      // no workspaceCwd. Home is not a workspace; recording it would attribute
      // those writes to a project that does not exist, so they stay "global".
      if (!cwd || cwd === homeCwd) {
        sessionWorkspaces.delete(sessionKey);
        return;
      }
      sessionWorkspaces.set(sessionKey, cwd);
    };
    const resolveSessionWorkspace = (sessionId?: string): string | null =>
      sessionId && sessionId !== 'default' ? (sessionWorkspaces.get(sessionId) ?? null) : null;

    // `workspace.file.*` only accepts a real workspace; a plugin cannot turn
    // an arbitrary directory into its file root by naming it.
    const pluginWorkspaceService = createRealWorkspaceService();
    const resolvePluginWorkspaceRoot = async (workspaceId: string): Promise<string | null> => {
      try {
        const workspaces = await pluginWorkspaceService.list();
        return (
          workspaces.find((workspace) => workspace.id === workspaceId || workspace.path === workspaceId)
            ?.path ?? null
        );
      } catch {
        return null;
      }
    };

    const pluginSystem = new PluginSystem({
      browserRouter: windows,
      vlmAnalyzer,
      aiClient,
      resolveDownloadUrls: (url) => downloadSource.urls(url),
      resolveSessionWorkspace,
      resolveWorkspaceRoot: resolvePluginWorkspaceRoot,
      // `changes.*` (protocol 13). Both helpers resolve their services lazily:
      // `registerIpcHandlers` runs after this constructor, so calling them is
      // only legal once a panel asks — which is always after startup.
      sessionMessages: hostSessionMessages,
      workspaceDiff: hostWorkspaceDiff,
      git: hostGit,
      // chat.send: relay a plugin's message to the renderer, which owns the
      // composer. A payload naming a workspace goes to the window showing that
      // workspace — a scheduled reminder must not inject into whichever window
      // happens to be focused, or the agent writes its follow-up into the
      // wrong project.
      sendToRenderer: (channel, payload) => {
        const workspaceId =
          payload && typeof payload === 'object'
            ? (payload as { workspaceId?: unknown }).workspaceId
            : undefined;
        if (typeof workspaceId === 'string' && workspaceId) {
          windows.sendToWorkspace(workspaceId, channel, payload);
          return;
        }
        windows.sendToFocused(channel, payload);
      },
      getPermissionMode: (sessionId) => permissionModeFor(sessionId),
      // Plugins may ask the shell to read text aloud (manifest permission:
      // voice). Refuse early with the resolver's own Chinese error when no
      // provider/model is configured.
      voiceReady: () => {
        try {
          resolveVoiceProvider(voiceSettings.get(), 'tts', undefined, {
            isModelInstalled: (id) => voiceModels.isInstalled(id),
            modelRoot: voiceModels.root,
          });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      eventSink: {
        broadcast: (channel, payload) => windows.broadcast(channel, payload),
        sendToSession: (sessionId, channel, payload) => windows.sendToSession(sessionId, channel, payload),
        sendToFocused: (channel, payload) => windows.sendToFocused(channel, payload),
      },
    });
    // One file-change signal for the renderer, editor plugins and the 改动
    // panel (which follows agent edits and reverts without file access).
    setFileChangePluginSink((event) =>
      pluginSystem.pushHostEvent('file.changed', ['workspace.files', 'workspace.changes'], event),
    );
    onReviewChanged((sessionId) =>
      pluginSystem.pushHostEvent('changes.reviewChanged', 'workspace.changes', { sessionId }),
    );
    pluginPlaybackHook = (key, playing) =>
      pluginSystem.pushHostEvent('voice.playback', 'voice', { key, playing });
    const pluginMessageSettings = new PluginMessageSettingsService(
      join(app.getPath('userData'), 'plugin-messages.json'),
    );
    // Register IPC handlers BEFORE init completes — the file:// renderer loads
    // in milliseconds in packaged builds, and its first `pi:plugin:list` must
    // queue behind kernel boot (whenReady) instead of rejecting outright.
    registerPluginIpcHandlers(pluginSystem, windows, pluginMessageSettings);

    // Host-contributed tools are built after the chat service exists, but the
    // provider is only *called* when a session is created — so the array is
    // filled in below and read through this closure.
    let hostTools: AgentCustomTool[] = [];

    const { chatService } = registerIpcHandlers(settingsManager, modelRuntime, {
      // The full set; the per-session allow/deny decision is applied by the
      // adapter through `excludedToolNames`, which covers built-ins too.
      customToolsProvider: () => [...hostTools, ...pluginSystem.aggregateTools()],
      getGlobalDisabledTools: () => toolSettings.getDisabled(),
      pluginDocsProvider: () => pluginSystem.listPluginDocs(),
      panelContextProvider: (sessionId) =>
        pluginSystem.ambientPanelContext(sessionId ?? null),
      mcp: {
        enabled: (cwd) => mcpStore.hasEnabledServers(cwd),
        extensionOptions: () => ({
          // Read through the store so the app and the SDK agree on exposure
          // normalization and on which project files count as trusted.
          loadConfig: (ctx) => mcpStore.loadForSession(ctx.cwd),
          // OAuth sign-in for HTTP servers: hand the URL to the OS only when
          // it is a web URL.
          openUrl: (url) => {
            try {
              const parsed = new URL(url);
              if (parsed.protocol === 'http:' || parsed.protocol === 'https:') void shell.openExternal(url);
            } catch { /* ignore malformed URLs */ }
          },
        }),
      },
      onPromptSubmitted: (info) => observability.promptSubmitted(info),
      onSessionEvent: (info) => observability.sessionEvent(info),
      onModelRequestStart: (info) => observability.modelRequestStart(info),
      onModelHttpCapture: (info) => observability.modelHttpCapture(info),
      onSessionCreated: (session, info) => {
        rememberSessionWorkspace(info.sessionKey, info.cwd);
        // Warm the file map for the workspace this conversation runs in. The
        // first build can take a minute; doing it here means the first
        // workspace_search does not pay for it.
        if (info.cwd && info.cwd !== homeCwd) {
          void fileIndexService.ensure(info.cwd).catch((err) => {
            console.warn('[file-index] build failed:', err instanceof Error ? err.message : err);
          });
        }
        installPermissionGate(session, info.sessionKey, permissionService);
        // Tool contracts (output bounds, image filtering, error prefix) are a
        // separate afterToolCall wrapper; it must run under the same session
        // key as the permission gate.
        installToolContractGate(session, info.sessionKey);
        // Pre-edit snapshots for "undo this edit". Installed last so the
        // permission gate decides first and a denied call is never snapshotted.
        installCheckpointHook(session, info.sessionKey, info.cwd, (path) =>
          publishFileChanged({
            workspaceId: info.cwd ?? null,
            path,
            kind: 'change',
            source: 'agent',
          }),
        );
      },
      // The agent service knows when a run has settled; the plugin system is
      // how plugins learn about it. Wiring the two belongs here, in the
      // composition root — the chat service must stay plugin-agnostic, and the
      // IPC transport must not invent lifecycle semantics.
      onRunSettled: (info: RunSettledInfo) => {
        observability.runSettled(info);
        // The agent may have written or deleted files. Rescan incrementally
        // so the next search sees them; the map is warm, so only changed
        // files are re-summarized.
        const workspace = sessionWorkspaces.get(info.sessionId);
        if (workspace) {
          void fileIndexService.refresh(workspace).catch(() => undefined);
        }
        pluginSystem.pushHostEvent('agent.turnEnd', undefined, {
          sessionId: info.sessionId,
          runId: info.runId,
          aborted: info.aborted,
          outcome: info.outcome,
        });
      },
      // Deleting a conversation must also settle anything it is blocked on;
      // otherwise the run, the pending promise and the card outlive the file.
      fileIndex: {
        getSettings: () => fileIndexService.getSettings(),
        setSettings: (patch) => {
          const next = fileIndexService.setSettings(patch);
          // Enabling or changing the model must take effect without waiting
          // for the next run: an incremental rescan embeds only what is
          // missing (or everything, when the model changed).
          const workspace = windows.focused()?.workspacePath;
          if (workspace && next.embedding.enabled) {
            void fileIndexService.refresh(workspace).catch(() => undefined);
          }
          return next;
        },
        status: () => fileIndexService.status(windows.focused()?.workspacePath ?? ''),
        reindex: async () => {
          const workspace = windows.focused()?.workspacePath;
          if (!workspace) throw new Error('没有活动工作区');
          return fileIndexService.reindex(workspace);
        },
        testEmbedding: (input) => fileIndexService.testEmbedding(input),
        ensure: (workspacePath) => {
          void fileIndexService.ensure(workspacePath).catch((err) => {
            console.warn('[file-index] build failed:', err instanceof Error ? err.message : err);
          });
        },
      },
      onSessionDeleted: (sessionId) => {
        sessionWorkspaces.delete(sessionId);
        pluginSystem.panelTabs.forgetSession(sessionId);
        askService.cancelSession(sessionId);
        todoService.remove(sessionId);
        windows.releaseActiveSession(sessionId);
      },
    });
    registerMcpIpc(mcpStore, {
      invalidateSessions: () => chatService.invalidateSessions?.(),
    });

    // Plugin-originated messages share the conversation transcript as pi
    // `custom` entries. The capability hub validates/targets them; the chat
    // service owns the session writer.
    pluginSystem.appendPluginMessage = async (sessionId, data) => {
      if (!chatService.appendPluginMessage) {
        throw new Error('messages.post: this chat service cannot persist plugin messages');
      }
      return chatService.appendPluginMessage(sessionId, data);
    };
    pluginSystem.updatePluginMessage = async (sessionId, messageId, pluginId, patch) => {
      if (!chatService.updatePluginMessage) {
        throw new Error('messages.update: this chat service cannot persist plugin messages');
      }
      return chatService.updatePluginMessage(sessionId, messageId, pluginId, patch);
    };
    pluginSystem.removePluginMessage = async (sessionId, messageId, pluginId) => {
      if (!chatService.removePluginMessage) {
        throw new Error('messages.remove: this chat service cannot persist plugin messages');
      }
      return chatService.removePluginMessage(sessionId, messageId, pluginId);
    };

    // A plugin write/delete may have changed a .pi prompt file or an AGENTS.md
    // the agent already loaded. Rebuild the affected live sessions so the save
    // applies to the next turn instead of waiting for a new session.
    pluginSystem.onContextFileWrite = (filePath) => {
      void chatService.reloadAgentContextForFile(filePath).catch((err) => {
        console.error('[agent-context] reload after file write failed:', err);
      });
    };

    hostTools = createHostAgentTools({
      readContextConfig: chatService.getAgentContextConfig.bind(chatService),
      todoService,
      askService,
      resolveWorkspace: (sessionId) => {
        const ctx = windows.forSession(sessionId) ?? windows.focused();
        if (!ctx?.workspacePath) return null;
        return { id: ctx.workspaceId ?? ctx.workspacePath, path: ctx.workspacePath };
      },
      readPanelSnapshot: async (sessionId, options) => {
        const ledgerSnapshot = pluginSystem.panelSnapshotForSession(sessionId ?? null, options);
        if (ledgerSnapshot) {
          return windows.enrichPanelSnapshotForSession(sessionId, ledgerSnapshot);
        }
        // Before the renderer's first ledger sync (or in tests), fall back to
        // the renderer round trip.
        const snapshot = await windows.rightPanelSnapshot(sessionId);
        if (!snapshot) return null;
        if (options?.includeClosed) {
          const merged = pluginSystem.panelSnapshotForSession(sessionId ?? null, options);
          if (merged?.recentlyClosed) {
            return { ...snapshot, recentlyClosed: merged.recentlyClosed };
          }
        }
        return snapshot;
      },
      readPanelTab: (sessionId, tabKey, level) =>
        pluginSystem.readPanelTab(sessionId ?? null, tabKey, level),
      runUiCommand: (sessionId, command, timeoutMs) =>
        windows.runUiCommand(sessionId, command, timeoutMs),
      observeUi: (sessionId, request) => uiAutomation.observe(sessionId, request),
      actUi: (sessionId, request, confirm) => uiAutomation.act(sessionId, request, confirm),
      fileIndex: fileIndexService,
      webTools,
    });

    // Plugin kernel boot. The SDK IPC handlers above are already live, so a
    // fast file:// renderer never sees a missing handler while backends spawn.
    // Guarded: a failed kernel degrades the plugin features, but must not skip
    // the window/menu/tool wiring below it.
    try {
      await pluginSystem.init();
    } catch (err) {
      console.error('[plugins] init failed:', err instanceof Error ? err.message : err);
    }

    // Every window gets its own panel views now; windows created later get
    // theirs inside WindowRegistry.create().
    windows.bindPlugins(pluginSystem);

    // E2E-only read surface (see e2e/ and e2e/bridge.ts). Gated by env: a
    // normal launch never registers it.
    if (process.env.PI_E2E === '1') registerE2eBridge(pluginSystem);

    // A reused panel view never re-requests its backend port (its page did not
    // reload), so each window pushes a fresh pair whenever a backend
    // (re)starts — disable→enable, install, rollback, crash restart.
    pluginSystem.onBackendStarted = (pluginId) => {
      for (const ctx of windows.all()) {
        ctx.pluginWebViews?.rewirePluginPorts(pluginId, (wc) => {
          pluginSystem.ensureUiPort(pluginId, wc);
        });
        // The reused pages did not reload, so they will never re-announce
        // their tabs. Replay each view's last mount/activation report onto the
        // fresh backend — otherwise it knows no tab exists until the user
        // switches one. The preload buffers these until the new port lands.
        ctx.pluginWebViews?.replayPluginState(pluginId);
      }
    };

    // ── Window focus / close policy ──
    // Plugin backends see one "current conversation": the focused window's.
    // Closing a window must not leave agents blocked on cards nobody will see;
    // it aborts/cancels only sessions no other window still holds.
    windows.setHooks({
      onFocus: (ctx) => {
        const sessionId = ctx?.activeSessionId ?? null;
        pluginSystem.setActiveSession(sessionId);
        pluginSystem.pushHostEvent('session.changed', undefined, { sessionId });
      },
      onClosed: (ctx, sessions) => {
        pluginSystem.closeWindowTabs(ctx.windowId);
        for (const sessionId of sessions) {
          if (windows.hasOtherOwner(sessionId, ctx.windowId)) continue;
          permissionService.cancelSession(sessionId);
          askService.cancelSession(sessionId);
          void chatService.stopGeneration(sessionId).catch(() => {});
        }
      },
    });
    // The hooks were registered after the first window focused; seed the
    // backend session now so a freshly spawned backend learns it.
    const focusedCtx = windows.focused();
    pluginSystem.setActiveSession(focusedCtx?.activeSessionId ?? null);

    const refreshToolCatalog = () => {
      toolCatalog = buildToolCatalog(
        hostTools,
        pluginSystem.aggregateTools(),
        (pluginId) =>
          pluginId ? pluginSystem.registry.get(pluginId)?.manifest.name : undefined,
      );
    };
    refreshToolCatalog();
    // The renderer may have fetched the catalog before plugin boot finished
    // (the IPC handler is registered early to avoid a "no handler" race), so
    // announce the now-complete list and let every window re-sync.
    windows.broadcast('pi:tools:changed', {});

    // Plugin tool/doc set changed at runtime → rebuild agent sessions and the
    // tool catalog, and pick up panels of plugins that were just installed.
    // Every window syncs: each one hosts its own panel views.
    pluginSystem.onExtensionsChanged = () => {
      for (const ctx of windows.all()) ctx.pluginWebViews?.sync();
      refreshToolCatalog();
      windows.broadcast('pi:tools:changed', {});
      chatService.invalidateSessions?.();
    };

    installApplicationMenu(windows);

    // Window geometry must be written before the windows start closing:
    // destroying the last one would leave the state file empty and the next
    // launch would open a single blank window.
    //
    // Quitting also destroys every plugin page, so unsaved buffers in plugin
    // panels have to be asked about FIRST — each window's renderer runs its
    // open plugin tabs through `panel.beforeClose`. A deny cancels the quit;
    // the renderer is also asked when a single window closes (windows.ts).
    //
    // The browser's auth cookies are session cookies, which Chromium keeps in
    // memory only. Give the cookie flush one more chance on quit, but never
    // let a hung cookie store block the app from exiting.
    let quitState: 'idle' | 'confirming' | 'confirmed' = 'idle';
    let quitCookiesFlushed = false;
    app.on('before-quit', (event) => {
      if (quitState === 'confirming') {
        // A second quit request while the confirmation is up must not slip
        // past it.
        event.preventDefault();
        return;
      }
      if (quitState === 'idle') {
        event.preventDefault();
        quitState = 'confirming';
        void windows
          .confirmAllWindowsClose()
          .catch(() => true)
          .then((allow) => {
            if (!allow) {
              quitState = 'idle';
              return;
            }
            quitState = 'confirmed';
            windows.prepareToQuit();
            app.quit();
          });
        return;
      }
      windows.prepareToQuit();
      if (quitCookiesFlushed) return;
      quitCookiesFlushed = true;
      event.preventDefault();
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, 1_500));
      void Promise.race([
        Promise.all([
          persistBrowserSessionCookies().then(() => undefined),
          // Retire cached agent sessions first: extensions close their child
          // processes (MCP stdio servers) on `session_shutdown`, and killing
          // the app without it leaves them orphaned.
          chatService.dispose?.() ?? Promise.resolve(),
          observability.dispose().catch(() => undefined),
        ]),
        timeout,
      ])
        .catch((err) => {
          console.warn('[browser-session] quit persist failed:', err instanceof Error ? err.message : err);
        })
        .finally(() => app.quit());
    });

    app.on('will-quit', () => {
      // The todo write is debounced; without this, quitting right after the
      // last todotool call (or a switch flip) loses that update.
      todoService.flushSync();
      toolSettings.flushSync();
      voiceSettings.flushSync();
      fileIndexSettings.flushSync();
      fileIndexService.dispose();
      voiceInference.dispose();
      pluginSystem.dispose();
    });

    app.on('activate', () => {
      if (windows.all().length === 0) {
        if (windows.restoreWindows() === 0) windows.create({ ...(windows.lastState ?? {}) });
      }
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

/**
 * On Windows, make the bundled MinGit environment (shipped as extraResources)
 * available as a LAST-RESORT shell.
 *
 * Precedence, matching pi's own resolution where possible:
 *   1. A `shellPath` the user configured in ~/.pi/agent/settings.json is left
 *      untouched — the bundle never overrides an explicit choice.
 *   2. A bash pi can already resolve on the system (Git for Windows in
 *      Program Files, the Git Bash of `git` on PATH, bash.exe on PATH) is
 *      preferred over the bundle: it is real bash, not BusyBox ash.
 *   3. Only when neither exists is the bundled shell used.
 *
 * The bundle shell is injected in MEMORY only, by shadowing the SettingsManager
 * getters. setShellPath()/setShellCommandPrefix() persist to the shared
 * ~/.pi/agent/settings.json (also read by the pi CLI): that would leak an
 * installer-specific absolute path into pi's config, and if the bundle path
 * ever moved the stale value would make pi fail with "Custom shell path not
 * found" instead of falling back.
 *
 * The BUSYBOX MinGit flavor (what download-bash-bundle.cjs fetches) provides:
 *   - ash.exe (BusyBox POSIX shell) — a Git for Windows launcher wrapper that
 *     sets MSYSTEM/PATH itself before starting busybox.exe
 *   - optional bash.exe, if a bundle adds one (preferred when present)
 *   - git.exe and BusyBox coreutils
 *
 * Standard MinGit ships no shell at all, which is why the build requires the
 * busybox flavor and fails rather than packaging an installer without one.
 *
 * This is a no-op on macOS and Linux, where the OS ships a shell natively.
 */
function injectBundledShell(settingsManager: SettingsManager): void {
  if (process.platform !== 'win32') return;

  // 1. Respect a shell the user configured themselves.
  const configured = settingsManager.getShellPath();
  if (configured) {
    console.log(`[bash-bundle] Keeping user shellPath: ${configured}`);
    return;
  }

  // 2. Respect a shell pi can resolve on the system. This is what the SDK
  //    would use on its own; the bundle is only for machines without one.
  try {
    const system = getShellConfig(undefined);
    console.log(`[bash-bundle] Using system shell: ${system.shell}`);
    return;
  } catch {
    // No bash on the system — fall through to the bundled shell.
  }

  // Packaged: resources/bash-bundle/ (extraResources). Dev: `resourcesPath`
  // points into Electron's own dist, so also look beside the app sources —
  // otherwise a Windows dev machine without Git for Windows reports "no shell"
  // while the downloaded bundle sits in the repo.
  const bundleRoots = [join(process.resourcesPath, 'bash-bundle')];
  if (!app.isPackaged) bundleRoots.push(join(app.getAppPath(), 'bash-bundle'));

  // BusyBox MinGit ships ash.exe (POSIX sh, limited but functional) next to
  // busybox.exe. MinGit ≤2.55 lays this out under mingw64/bin/; 2.56+ moved
  // to ucrt64/bin/ — search both, plus the generic locations.
  const shellNames = ['bash.exe', 'ash.exe'];
  const BIN_SUBDIRS = ['mingw64/bin', 'ucrt64/bin', 'bin', 'usr/bin'];

  let bundleRoot: string | null = null;
  let shellPath: string | null = null;
  for (const root of bundleRoots) {
    for (const sub of BIN_SUBDIRS) {
      for (const name of shellNames) {
        const candidate = join(root, sub, name);
        if (existsSync(candidate)) {
          bundleRoot = root;
          shellPath = candidate;
          break;
        }
      }
      if (shellPath) break;
    }
    if (shellPath) break;
  }

  if (!shellPath || !bundleRoot) {
    console.warn('[bash-bundle] No bundled shell found. Falling back to system Git Bash search.');
    // Bundled shell not found. SDK will fall back to searching for Git
    // Bash on the system, then show a clear error if nothing is found.
    return;
  }

  // Integrity check: warn (but proceed) if git.exe is missing — the agent
  // can still run bash commands, but git operations will fail.
  const gitCandidates = ['mingw64/bin', 'ucrt64/bin', 'cmd'].map((d) => join(bundleRoot!, d, 'git.exe'));
  const gitExe = gitCandidates.find((p) => existsSync(p));
  if (!gitExe) {
    console.warn(`[bash-bundle] git.exe not found (searched ${gitCandidates.join(', ')}). Git operations may fail.`);
  }

  const resolvedShell = shellPath;
  const resolvedRoot = bundleRoot;
  console.log(`[bash-bundle] Using bundled shell: ${resolvedShell}`);

  // In-memory only (see the doc comment): shadow the getters on this instance
  // so nothing is written to ~/.pi/agent/settings.json.
  const originalGetShellPath = settingsManager.getShellPath.bind(settingsManager);
  settingsManager.getShellPath = () => originalGetShellPath() || resolvedShell;

  // Add bundled bin dirs to PATH so git, coreutils, and msys-2.0.dll
  // can be found. On MSYS2, Windows paths are mapped as:
  //   C:\foo\bar → /c/foo/bar
  const pathDirs = [
    join(resolvedRoot, 'mingw64', 'bin'),
    join(resolvedRoot, 'ucrt64', 'bin'),
    join(resolvedRoot, 'usr', 'bin'),
    join(resolvedRoot, 'cmd'),
    join(resolvedRoot, 'bin'),
  ].filter((p) => existsSync(p));

  // Never override a prefix the user configured themselves; our PATH export
  // is only a default when they have none.
  const originalGetCommandPrefix = settingsManager.getShellCommandPrefix.bind(settingsManager);
  if (pathDirs.length > 0 && !originalGetCommandPrefix()) {
    const unixPaths = pathDirs.map((p) =>
      '/' + p.replace(/^([A-Z]):/i, (_, d) => d.toLowerCase()).replace(/\\/g, '/'),
    );
    const prefix = `export PATH="${unixPaths.join(':')}:$PATH"`;
    settingsManager.getShellCommandPrefix = () => originalGetCommandPrefix() ?? prefix;
  }
}
