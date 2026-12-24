import { app, BrowserWindow, MessageChannelMain } from 'electron';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { basename, join } from 'path';
import type {
  CapabilityCallMessage,
  InstallPhase,
  InstallResult,
  LocalPackageInfo,
  MarketEntry,
  Message,
  PluginEvent,
  PluginInfo,
  PluginReadmeResult,
  PluginToolContent,
  UiNode,
  PluginMessageData,
  PluginMessagePatch,
  PanelLedgerSync,
  PanelSnapshot,
  PanelTabReadResult,
  PluginTabClosedInfo,
  PluginTabInfo,
} from '@pi/types';
import { PLUGIN_PROTOCOL_VERSION, isTextPath } from '@pi/types';
import { ProcessManager } from '@main/processes/manager';
import type { GitDiffResult, HostGit } from '@main/ipc/git';
import { PluginRegistry } from './registry';
import { parseFrontmatter } from '@earendil-works/pi-coding-agent';
import { CapabilityHub } from './capability-hub';
import type { BrowserRouter } from './capability-hub';
import type { VlmAnalyzer } from '@main/browser/vlm-analyzer';
import type { TextModelClient } from '@main/ai/text-model-client';
import { PluginProcess, spawnBackend } from './plugin-process';
import { takeToolSession } from './session-context';
import { registerPluginProtocolHandler } from './protocol';
import { PluginMarketplace } from './marketplace';
import { bundledSeedRoot, listBundledSeeds, seedBundledPlugins } from './seed';
import { readLocalReadme, readMarketReadme, type ReadmeLanguage } from './readme';
import { retryFs } from './fs-retry';
import { shouldAutoRollback } from './install-policy';
import type { AgentCustomTool } from '@main/agent-tools';
import { toolContracts } from '@main/tools/contracts';
import { PanelTabLedger, toPluginTabInfo, type TabTransition } from '@main/panels/tab-ledger';

/**
 * Where plugin events go now that there can be several windows. `sessionId`
 * null means "the focused window".
 */
export interface PluginEventSink {
  broadcast(channel: string, payload: unknown): void;
  sendToSession(sessionId: string | null, channel: string, payload: unknown): void;
  sendToFocused(channel: string, payload: unknown): void;
}

export { registerPluginSchemePrivileges, PI_PLUGIN_SCHEME } from './protocol';
export { PluginRegistry } from './registry';
export { PluginMarketplace, DEFAULT_REGISTRY_URL } from './marketplace';

/**
 * A plugin's own usage doc, in the shape the prompt index needs.
 *
 * Only these three fields reach the agent; the file's body is read on demand.
 */
export interface PluginDoc {
  name: string;
  pluginId: string;
  /** From PLUGIN.md's frontmatter — says WHEN to use the plugin, not what it is. */
  description: string;
  /** Absolute path to PLUGIN.md, for the agent to `read`. */
  location: string;
}

/**
 * Agent tool definition shape expected by createAgentSession({ customTools }).
 *
 * Defined in agent-tools.ts because the host contributes tools of its own now;
 * re-exported here for the plugin code that already refers to it.
 */
export type { AgentCustomTool };

/**
 * Facade wiring the plugin kernel together:
 * registry (discovery) + UtilityProcess backends + capability routing +
 * pi-plugin:// protocol + event fan-out to renderer windows.
 */
export class PluginSystem {
  readonly registry: PluginRegistry;
  readonly capabilityHub: CapabilityHub;
  readonly marketplace: PluginMarketplace;
  /** Logical tab ledger: main's source of truth for open/closed/focus/state. */
  readonly panelTabs = new PanelTabLedger();
  private processes = new Map<string, PluginProcess>();
  private processManager!: ProcessManager;
  /** In-flight installs, so the plugin center's 取消 button can abort them. */
  private installAborts = new Map<string, AbortController>();
  /** Active UI port pairs: `${pluginId}:${webContentsId}` — ensureUiPort is idempotent on these. */
  private uiPortKeys = new Map<string, boolean>();
  /**
   * WebContents we have already subscribed to navigation events, so the
   * per-document port reset below is installed exactly once per renderer.
   */
  private uiPortNavigating = new Set<number>();
  /** Notified whenever the aggregate tool/skill set changes. */
  onExtensionsChanged: (() => void) | null = null;
  /**
   * Notified after any plugin write/delete so the host can rebuild a live
   * session when the path was one of its prompt/context files. Assigned once
   * the chat service exists; the hub captures this lazily.
   */
  onContextFileWrite: ((filePath: string) => void) | null = null;
  /**
   * Append a plugin-originated message to a conversation (assigned once the
   * chat service exists). The capability hub calls this lazily; `messages` is
   * permission-gated and validated there.
   */
  appendPluginMessage:
    | ((sessionId: string, data: PluginMessageData) => Promise<{ entryId: string }>)
    | null = null;
  /** Append an update/tombstone revision of a plugin message (assigned with append). */
  updatePluginMessage:
    | ((
        sessionId: string,
        messageId: string,
        pluginId: string,
        patch: PluginMessagePatch,
      ) => Promise<{ entryId: string; revision: number }>)
    | null = null;
  removePluginMessage:
    | ((
        sessionId: string,
        messageId: string,
        pluginId: string,
      ) => Promise<{ entryId: string; revision: number }>)
    | null = null;
  /**
   * A plugin's backend just (re)started — activate, re-enable, or crash
   * restart. Panel views reused across those events hold ports to the dead
   * process; the host uses this to push fresh ones (see PluginWebViews.
   * rewirePluginPorts).
   */
  onBackendStarted: ((pluginId: string) => void) | null = null;
  /** Resolves when init() has finished — IPC handlers gate reads on this. */
  private initPromise: Promise<void> | null = null;
  /**
   * The conversation the renderer has on screen. A view fact only the renderer
   * holds (set-active-session); session-scoped backends resolve "the current
   * document/page" against it, and freshly spawned ones get it replayed —
   * broadcasts only reach processes that already run.
   */
  private activeSessionId: string | null = null;
  /** Renderer delivery; null falls back to broadcasting to every window. */
  private readonly eventSink?: PluginEventSink;
  /**
   * session → workspace, resolved once when the session is built.
   *
   * Deliberately not `windows.forSession(sessionId)`: that returns the
   * window's CURRENT workspace, and a window may switch workspace while a run
   * is in flight — the run would then be attributed to the new project. Null
   * when unknown, and a plugin must read null as "no workspace" rather than
   * guessing.
   */
  private readonly resolveSessionWorkspace?: (sessionId?: string) => string | null;
  private readonly resolveDownloadUrls?: (url: string) => string[];
  private readonly resolveWorkspaceRoot?: (workspaceId: string) => Promise<string | null>;

  constructor(opts?: {
    agentDir?: string;
    browserRouter?: BrowserRouter;
    vlmAnalyzer?: VlmAnalyzer;
    aiClient?: TextModelClient;
    sendToRenderer?: (channel: string, payload: unknown) => void;
    getPermissionMode?: (sessionId: string) => 'default' | 'full';
    /** Whether the app's TTS is usable; exposed as the `voice` capability. */
    voiceReady?: () => { ok: boolean; error?: string };
    /** Renderer delivery for plugin events (one PluginEvent has one target). */
    eventSink?: PluginEventSink;
    /** session → workspace id; see `resolveSessionWorkspace`. */
    resolveSessionWorkspace?: (sessionId?: string) => string | null;
    /**
     * Workspace id → canonical root for `workspace.file.*` (protocol 11).
     * Only real workspaces resolve; an arbitrary directory must not become a
     * plugin's file root.
     */
    resolveWorkspaceRoot?: (workspaceId: string) => Promise<string | null>;
    /**
     * Session transcript, for `changes.agent` (protocol 13). The review
     * surface is a plugin panel now; main summarises the transcript per file
     * and never hands the messages themselves to the plugin.
     */
    sessionMessages?: (sessionId: string) => Promise<Message[]>;
    /** Working-tree diff, for `changes.git` (protocol 13). */
    workspaceDiff?: (workspaceId: string) => Promise<GitDiffResult>;
    /** Git status / commit / push, for `git.*` (protocol 15). */
    git?: HostGit;
    /**
     * Main passes the 设置 → 通用 → 下载源 resolver so the index, plugin zips,
     * and documentation use the selected source.
     */
    resolveDownloadUrls?: (url: string) => string[];
  }) {
    this.eventSink = opts?.eventSink;
    this.resolveSessionWorkspace = opts?.resolveSessionWorkspace;
    this.resolveDownloadUrls = opts?.resolveDownloadUrls;
    this.resolveWorkspaceRoot = opts?.resolveWorkspaceRoot;
    this.registry = new PluginRegistry({ ...opts, appVersion: app.getVersion() });
    this.processManager = new ProcessManager({
      send: (pluginId, event, data) => {
        this.processes.get(pluginId)?.pushHostEvent(event, data);
      },
      resolveWorkspaceRoot: opts?.resolveWorkspaceRoot,
    });
    this.capabilityHub = new CapabilityHub({
      registry: this.registry,
      emitEvent: (evt) => this.emitEvent(evt),
      resolveWorkspaceRoot: opts?.resolveWorkspaceRoot,
      processes: {
        spawn: (pluginId, payload) => this.spawnSubprocess(pluginId, payload),
        write: (pluginId, payload) =>
          this.processManager.write(
            pluginId,
            String(payload.sessionId ?? ''),
            String(payload.dataB64 ?? ''),
          ),
        kill: (pluginId, payload) =>
          this.processManager.kill(
            pluginId,
            String(payload.sessionId ?? ''),
            payload.signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM',
          ),
        list: (pluginId) => this.processManager.list(pluginId),
      },
      browserRouter: opts?.browserRouter,
      vlmAnalyzer: opts?.vlmAnalyzer,
      aiClient: opts?.aiClient,
      sendToRenderer: opts?.sendToRenderer,
      getPermissionMode: opts?.getPermissionMode,
      voiceReady: opts?.voiceReady,
      // Lazy on purpose: the chat service is created after the kernel, and the
      // hook is only invoked by a later plugin write.
      onContextFileWrite: (filePath) => this.onContextFileWrite?.(filePath),
      appendPluginMessage: (sessionId, data) =>
        this.appendPluginMessage
          ? this.appendPluginMessage(sessionId, data)
          : Promise.reject(new Error('messages.post: no conversation store attached')),
      updatePluginMessage: (sessionId, messageId, pluginId, patch) =>
        this.updatePluginMessage
          ? this.updatePluginMessage(sessionId, messageId, pluginId, patch)
          : Promise.reject(new Error('messages.update: no conversation store attached')),
      removePluginMessage: (sessionId, messageId, pluginId) =>
        this.removePluginMessage
          ? this.removePluginMessage(sessionId, messageId, pluginId)
          : Promise.reject(new Error('messages.remove: no conversation store attached')),
      sendToSession: (sessionId, channel, payload) =>
        this.eventSink?.sendToSession(sessionId, channel, payload),
      sessionMessages: opts?.sessionMessages,
      workspaceDiff: opts?.workspaceDiff,
      git: opts?.git,
      panelTabs: {
        setTabState: (pluginId, params) => this.panelTabs.setTabState(pluginId, params),
        listTabs: (pluginId) => this.panelTabs.listTabsForPlugin(pluginId),
      },
    });
    this.marketplace = new PluginMarketplace(this.registry, {
      resolveUrls: opts?.resolveDownloadUrls,
    });
  }

  /** Scan roots, activate enabled plugins (spawn backends), serve the protocol. */
  init(): Promise<void> {
    this.initPromise ??= this.doInit();
    return this.initPromise;
  }

  /**
   * Await kernel boot. The file:// renderer loads in milliseconds in packaged
   * builds and its first `pi:plugin:list` may race `init()` — handlers
   * registered before boot queue on this instead of seeing an empty registry.
   */
  async whenReady(): Promise<void> {
    if (this.initPromise) await this.initPromise;
  }

  private async doInit(): Promise<void> {
    // Kernel boot must not take the rest of the app down with it: this runs
    // inside the main process's ready chain, and anything thrown here used to
    // reject `init()` — skipping the menu, tool catalog, quit hooks and
    // session retirement that follow it.
    try {
      // Seed the bundled first-party plugins into the user root BEFORE the
      // first scan, so this boot already sees them. Never overwrites an
      // existing copy and never resurrects one the user uninstalled.
      const seeded = seedBundledPlugins(this.registry);
      if (seeded.seeded.length > 0) {
        console.log(`[plugins] seeded first-party plugin(s): ${seeded.seeded.join(', ')}`);
      }
      this.registry.scan();
      registerPluginProtocolHandler(this.registry, this.resolveWorkspaceRoot);
    } catch (err) {
      console.error('[plugins] registry scan failed:', err instanceof Error ? err.message : err);
    }

    const appVersion = app.getVersion();
    for (const plugin of this.registry.all()) {
      if (!plugin.enabled) continue;
      if (plugin.state === 'incompatible') {
        console.warn(`[plugins] ${plugin.manifest.id} incompatible: ${plugin.error}`);
        continue;
      }
      try {
        this.syncPluginSkills(plugin);
      } catch (err) {
        console.warn(
          `[plugins] skill sync failed for ${plugin.manifest.id}:`,
          err instanceof Error ? err.message : err,
        );
      }
      if (!plugin.manifest.backend) {
        // UI-only plugin — nothing to start, but it is live as soon as it is
        // enabled. Leaving it 'registered' made the plugin center print 已注册
        // after a restart, while the same plugin showed 运行中 when installed
        // (activateResolved takes this path). One state, both routes.
        this.registry.setState(plugin.manifest.id, 'active');
        continue;
      }
      await this.activate(plugin.manifest.id, plugin.rootPath, plugin.manifest.backend, appVersion);
    }

    console.log(
      `[plugins] kernel ready — ${this.registry.all().length} plugin(s) discovered, ` +
      `${this.processes.size} backend(s) running, ${this.aggregateTools().length} agent tool(s) (api ${PLUGIN_PROTOCOL_VERSION})`,
    );
    this.onExtensionsChanged?.();
  }

  private spawnSubprocess(
    pluginId: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const plugin = this.registry.get(pluginId);
    if (!plugin) return Promise.reject(new Error('subprocess: unknown plugin'));
    return this.processManager.spawn(pluginId, plugin.rootPath, plugin.manifest, {
      processId: String(params.processId ?? ''),
      workspaceId:
        typeof params.workspaceId === 'string' ? params.workspaceId : undefined,
    });
  }

  private async activate(pluginId: string, rootPath: string, backendEntry: string, appVersion: string): Promise<void> {
    try {
      this.registry.setState(pluginId, 'activating');
      const dataDir = this.registry.getDataDir(pluginId);
      mkdirSync(dataDir, { recursive: true });

      const proc = await spawnBackend({ pluginId, rootPath, backendEntry, dataDir, appVersion });
      proc.onCapabilityCall = (msg) => this.handleCapabilityCall(pluginId, msg);
      proc.onStateChange = (state, error) => {
        this.registry.setState(pluginId, state, error);
        this.emitEvent({ type: 'state-changed', pluginId, state, error });
        // Crash restart: the backend was replaced under the same process object,
        // so activate() does not run. Panel views survive untouched — their
        // ports point at the dead process until we rewire.
        if (state === 'crashed' || state === 'error') {
          this.clearUiPorts(pluginId);
          // Orphaned language servers must not outlive the backend that owns
          // them; a restarted backend starts fresh ones.
          this.processManager.killPlugin(pluginId);
        }
        if (state === 'active') {
          this.onBackendStarted?.(pluginId);
          this.pushSessionSnapshot(proc);
          this.pushTabSnapshot(proc, pluginId);
        }
      };
      this.processes.set(pluginId, proc);
      this.registry.setState(pluginId, 'active');
      this.emitEvent({ type: 'state-changed', pluginId, state: 'active' });
      // Fresh backend → any panel view kept alive across a disable/enable (or
      // install/rollback) still holds the OLD backend's port and never
      // re-requests one (its page did not reload). Let the host push new ports.
      this.onBackendStarted?.(pluginId);
      this.pushSessionSnapshot(proc);
      this.pushTabSnapshot(proc, pluginId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[plugins] activate ${pluginId} failed:`, message);
      this.registry.setState(pluginId, 'error', message);
      this.emitEvent({ type: 'state-changed', pluginId, state: 'error', error: message });
    }
  }

  /** Drop the UI port registration for a plugin (backend stopped/crashed). */
  private clearUiPorts(pluginId: string): void {
    for (const key of [...this.uiPortKeys.keys()]) {
      if (key.startsWith(`${pluginId}:`)) this.uiPortKeys.delete(key);
    }
  }

  /** Kill a running backend (if any) and drop it from the process map. */
  private stopPlugin(pluginId: string): void {
    this.processManager.killPlugin(pluginId);
    const proc = this.processes.get(pluginId);
    if (proc) {
      proc.kill();
      this.clearUiPorts(pluginId);
      this.processes.delete(pluginId);
    }
  }

  /**
   * After a registry re-scan (install/uninstall/enable), restore the runtime
   * state of unaffected plugins: scan() rebuilds entries as 'registered',
   * but their backends are still running — and a UI-only plugin (no backend)
   * has nothing to start, so it is 'active' as soon as it is enabled. Without
   * the second loop a plugin like com.pi.devdocs flipped to 已注册 after any
   * install/update and stayed there, while its panel kept working.
   */
  private refreshRuntimeStates(): void {
    for (const [pluginId, proc] of this.processes) {
      const plugin = this.registry.get(pluginId);
      if (plugin && plugin.enabled && proc.running) {
        this.registry.setState(pluginId, 'active');
      }
    }
    for (const plugin of this.registry.all()) {
      if (!plugin.enabled || plugin.manifest.backend) continue;
      if (plugin.state === 'registered') this.registry.setState(plugin.manifest.id, 'active');
    }
  }

  /** Activate one registry entry at runtime (used by init / install / enable). */
  private async activateResolved(pluginId: string): Promise<void> {
    const plugin = this.registry.get(pluginId);
    if (!plugin || !plugin.enabled) return;
    if (plugin.state === 'incompatible') return;
    this.syncPluginSkills(plugin);
    if (!plugin.manifest.backend) {
      this.registry.setState(pluginId, 'active');
      this.emitEvent({ type: 'state-changed', pluginId, state: 'active' });
      return;
    }
    await this.activate(pluginId, plugin.rootPath, plugin.manifest.backend, app.getVersion());
  }

  /**
   * Sync contributes.skills into ~/.pi/agent/skills/<pluginId>/ so the SDK's
   * DefaultResourceLoader discovers them (namespaced per plugin).
   */
  private syncPluginSkills(plugin: { manifest: { id: string; contributes?: { skills?: Array<{ path: string }> } }; rootPath: string }): void {
    const skills = plugin.manifest.contributes?.skills ?? [];
    if (skills.length === 0) return;
    const agentSkillsDir = join(this.registry.pluginsRoot, '..', 'skills');
    const pluginSkillDir = join(agentSkillsDir, plugin.manifest.id);
    try {
      rmSync(pluginSkillDir, { recursive: true, force: true });
      for (const skill of skills) {
        const src = join(plugin.rootPath, skill.path);
        if (!existsSync(src)) {
          console.warn(`[plugins] skill path missing: ${src}`);
          continue;
        }
        cpSync(src, join(pluginSkillDir, basename(skill.path)), { recursive: true });
      }
    } catch (err) {
      console.warn(`[plugins] skill sync failed for ${plugin.manifest.id}:`, err);
    }
  }

  /** Remove a plugin's contributed skills from the agent skills dir. */
  private removePluginSkills(pluginId: string): void {
    const pluginSkillDir = join(this.registry.pluginsRoot, '..', 'skills', pluginId);
    try {
      rmSync(pluginSkillDir, { recursive: true, force: true });
    } catch { /* best-effort */ }
  }

  /**
   * Every enabled plugin that ships a `PLUGIN.md`, indexed for the prompt.
   *
   * The contract mirrors skills deliberately: only name, one-line description
   * and path reach the system prompt, and the agent reads the file itself when
   * that description matches the task. So the description carries the whole
   * matching burden — a plugin whose line does not say WHEN to reach for it is
   * a plugin the agent never opens. That is why a missing description is
   * reported rather than silently shipped.
   *
   * Read from the plugin directory directly: nothing is copied, so installing,
   * enabling or uninstalling a plugin changes this on the next session, and
   * `~/.pi/agent/skills/` stays the user's own.
   */
  listPluginDocs(): PluginDoc[] {
    const docs: PluginDoc[] = [];
    for (const plugin of this.registry.all()) {
      if (!plugin.enabled || plugin.state === 'incompatible') continue;
      const file = join(plugin.rootPath, 'PLUGIN.md');
      if (!existsSync(file)) continue;
      try {
        const { frontmatter } = parseFrontmatter(readFileSync(file, 'utf-8'));
        const description =
          typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
        if (!description) {
          console.warn(
            `[plugins] ${plugin.manifest.id}: PLUGIN.md has no description — the agent will not see this plugin`,
          );
          continue;
        }
        docs.push({
          name: plugin.manifest.name,
          pluginId: plugin.manifest.id,
          description,
          location: file,
        });
      } catch (err) {
        console.warn(`[plugins] ${plugin.manifest.id}: PLUGIN.md unreadable:`, err);
      }
    }
    return docs;
  }

  /** Record the conversation the renderer put on screen. */
  setActiveSession(sessionId: string | null): void {
    this.activeSessionId = sessionId;
  }

  /** The conversation currently on screen (null = none). */
  getActiveSession(): string | null {
    return this.activeSessionId;
  }

  // ── Logical panel-tab ledger (protocol 14) ──

  /** Apply the renderer's latest full tab snapshot for a window. */
  syncWindowTabs(windowId: number, sync: PanelLedgerSync): { ok: boolean } {
    const transitions = this.panelTabs.replaceWindow(windowId, sync);
    this.dispatchTabTransitions(transitions);
    return { ok: true };
  }

  /** A window closed: every tab in it is closed with reason `window-close`. */
  closeWindowTabs(windowId: number): void {
    this.dispatchTabTransitions(this.panelTabs.closeWindow(windowId));
  }

  private enrichTabInfo(tab: PluginTabInfo): PluginTabInfo {
    if (tab.workspaceId || !tab.sessionId) return tab;
    const workspaceId = this.resolveSessionWorkspace?.(tab.sessionId);
    return workspaceId ? { ...tab, workspaceId } : tab;
  }

  private dispatchTabTransitions(transitions: TabTransition[]): void {
    for (const transition of transitions) {
      if (transition.type === 'closed') {
        const pluginId = transition.info.pluginId;
        if (!pluginId) continue;
        const proc = this.processes.get(pluginId);
        if (!proc || !proc.running) continue;
        const info = this.enrichTabClosed(transition.info);
        proc.sendTabClosed(info);
        continue;
      }
      const pluginId = transition.tab.pluginId;
      if (!pluginId) continue;
      const proc = this.processes.get(pluginId);
      if (!proc || !proc.running) continue;
      const eventType =
        transition.type === 'opened'
          ? 'tab-opened'
          : transition.type === 'activated'
            ? 'tab-activated'
            : transition.type === 'deactivated'
              ? 'tab-deactivated'
              : 'tab-updated';
      proc.sendTabLifecycle(eventType, this.enrichTabInfo(toPluginTabInfo(transition.tab)));
    }
  }

  private enrichTabClosed(info: PluginTabClosedInfo): PluginTabClosedInfo {
    if (info.workspaceId || !info.sessionId) return info;
    const workspaceId = this.resolveSessionWorkspace?.(info.sessionId);
    return workspaceId ? { ...info, workspaceId } : info;
  }

  /** Push the current open-tab set to a freshly (re)started backend. */
  private pushTabSnapshot(proc: PluginProcess, pluginId: string): void {
    try {
      const tabs = this.panelTabs.listTabsForPlugin(pluginId).map((tab) => this.enrichTabInfo(tab));
      proc.sendTabSync(tabs);
    } catch { /* best-effort — tab.sync is idempotent */ }
  }

  /** The compact per-turn ambient right-column context for a conversation. */
  ambientPanelContext(sessionId?: string | null): string | null {
    return this.panelTabs.ambientContextFor(sessionId);
  }

  /** Ledger-backed snapshot for the agent's `panels_list` tool. */
  panelSnapshotForSession(
    sessionId?: string | null,
    options?: { includeClosed?: boolean },
  ): PanelSnapshot | null {
    return this.panelTabs.snapshotForSession(sessionId, options);
  }

  /** Resolve one tab and (for detail) ask its plugin's `onTabDescribe`. */
  async readPanelTab(
    sessionId: string | null | undefined,
    tabKey: string,
    level: 'summary' | 'detail',
  ): Promise<PanelTabReadResult> {
    const record = this.panelTabs.findTab(sessionId, tabKey);
    if (!record) {
      return {
        available: false,
        tabKey,
        level,
        error: '找不到这个标签：它可能已经关闭，或属于其他对话。',
      };
    }
    const manifestPanelId = record.pluginId && record.panelId.startsWith(`plugin:${record.pluginId}:`)
      ? record.panelId.slice(`plugin:${record.pluginId}:`.length)
      : record.panelId;
    const base: PanelTabReadResult = {
      available: true,
      tabKey,
      level,
      title: record.tabTitle ?? record.panelTitle,
      ...(record.resource ? { resource: record.resource } : {}),
      ...(record.state ? { state: record.state } : {}),
    };
    if (!record.pluginId) return base;
    if (level === 'summary') return base;
    const proc = this.processes.get(record.pluginId);
    if (!proc || !proc.running) {
      return {
        ...base,
        available: false,
        error: `插件「${record.pluginId}」的后端没有运行，暂时无法读取详情。`,
      };
    }
    try {
      const result = await proc.describeTab(manifestPanelId, record.tabKey, level);
      const text =
        typeof result === 'string' ? result : JSON.stringify(result, null, 2) ?? String(result);
      return { ...base, text };
    } catch (err) {
      return {
        ...base,
        available: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Hand a (re)started backend the current session. Host events broadcast only
   * to processes that already run, so without this replay a backend spawned
   * after the last session switch — first boot, enable, crash restart — would
   * resolve every "current document/page" against the wrong conversation.
   */
  private pushSessionSnapshot(proc: PluginProcess): void {
    try {
      proc.pushHostEvent('session.changed', { sessionId: this.activeSessionId });
    } catch { /* best-effort — the backend re-learns on the next switch */ }
  }

  /**
   * Push a host event to every running backend holding the permission (any
   * one of them, when several are given) — or, without a permission, to every
   * running backend (e.g. session.changed, which every session-scoped backend
   * needs regardless of its capabilities).
   */
  pushHostEvent(
    event: string,
    permission: string | readonly string[] | undefined,
    data?: unknown,
  ): void {
    const required = permission === undefined ? undefined : [permission].flat();
    for (const [pluginId, proc] of this.processes) {
      const plugin = this.registry.get(pluginId);
      if (!plugin?.enabled) continue;
      const granted = plugin.manifest.permissions ?? [];
      if (required && !required.some((p) => granted.includes(p))) continue;
      try {
        proc.pushHostEvent(event, data);
      } catch { /* best-effort */ }
    }
  }

  /** All agent tools contributed by enabled plugins (for customTools). */
  aggregateTools(): AgentCustomTool[] {
    const tools: AgentCustomTool[] = [];
    // Tool names are one flat namespace across all plugins (authors prefix
    // their own names; the host does not rewrite them). On a cross-plugin
    // collision the first contributor wins — registry order is dev > user,
    // the same rule that governs plugin-id shadowing — and the loser is
    // named in the log rather than silently dropped.
    const seen = new Map<string, string>();
    for (const plugin of this.registry.all()) {
      if (!plugin.enabled || plugin.state === 'incompatible') continue;
      for (const tool of plugin.manifest.contributes?.tools ?? []) {
        const pluginId = plugin.manifest.id;
        const owner = seen.get(tool.name);
        if (owner !== undefined) {
          console.error(
            `[plugins] tool name collision: "${tool.name}" is contributed by both ${owner} and ${pluginId} — keeping ${owner}'s, ignoring ${pluginId}'s`,
          );
          continue;
        }
        seen.set(tool.name, pluginId);
        // Manifest contract, if any. An empty contract must not erase a core
        // contract for the same tool (most first-party manifests predate the
        // field); the registry keeps the stronger source in that case.
        toolContracts.register(tool.name, tool.contract, 'manifest');
        const guidelines = toolContracts.guidelinesFor(tool.name);
        tools.push({
          name: tool.name,
          label: tool.name,
          // Plugin tools are discovered on demand: their schemas stay out of
          // the prompt until the model calls `tool_search`. This is the rule
          // for every plugin, installed or updated later, so new tools need no
          // per-name registration here.
          exposure: 'deferred',
          // Carried on the tool itself so anything reporting on the tool set —
          // the context-audit tool's per-plugin schema cost, most directly —
          // can attribute a tool to its plugin without re-deriving it from the
          // registry.
          pluginId,
          description: tool.description ?? `Plugin tool from ${pluginId}`,
          readOnly: tool.readOnly,
          // Without this the SDK omits the tool from the system prompt's
          // Available tools section; only its JSON schema reaches the model.
          promptSnippet: toolContracts.snippetFor(tool.name, tool.description),
          ...(guidelines ? { promptGuidelines: guidelines } : {}),
          parameters: tool.inputSchema ?? { type: 'object', properties: {}, additionalProperties: false },
          execute: async (_toolCallId, params) => {
            // The permission gate correlated this call with its session; the
            // handler is session-scoped (concurrent conversations must not
            // share "the current document/page"). A miss (direct test
            // invocation) yields undefined — handlers fall back to global
            // state, which is exactly the pre-session-scoping behaviour.
            const sessionId = takeToolSession(_toolCallId);
            // Workspace comes from the session's own record, not from window
            // focus — see `resolveSessionWorkspace`. Undefined stays undefined
            // all the way down, so a plugin can tell "global" from "unknown".
            const workspaceId = this.resolveSessionWorkspace?.(sessionId) ?? undefined;
            const result = await this.executeTool(
              pluginId,
              tool.name,
              params ?? {},
              sessionId,
              workspaceId,
            );
            const content = (result.content ?? []).map((c) =>
              c.type === 'image' && c.data
                ? { type: 'image' as const, data: c.data, mimeType: c.mimeType ?? 'image/png' }
                : { type: 'text' as const, text: c.text ?? '' },
            );
            // Card tree rides in details → adapter lifts it into the block.
            return { content, details: { ...(result.details ?? null), card: result.card } };
          },
        });
      }
    }
    return tools;
  }

  /**
   * Route a chat-card interaction (Button click / Input submit in a
   * declarative card) to the plugin that produced the card. Returns false
   * when the plugin has no backend — the renderer treats that as "event
   * dropped" and says so in its own console.
   */
  sendCardEvent(
    pluginId: string,
    toolName: string,
    eventId: string,
    kind: 'click' | 'submit',
    payload?: unknown,
  ): boolean {
    const proc = this.processes.get(pluginId);
    if (!proc) return false;
    proc.sendCardEvent(toolName, eventId, kind, payload);
    return true;
  }

  /** Route a click/submit inside a plugin-originated message's card. */
  sendMessageAction(
    pluginId: string,
    messageId: string,
    eventId: string,
    kind: 'click' | 'submit',
    payload?: unknown,
    sessionId?: string,
  ): boolean {
    const proc = this.processes.get(pluginId);
    if (!proc) return false;
    proc.sendMessageAction(messageId, eventId, kind, payload, sessionId);
    return true;
  }

  /** Execute one agent tool in its plugin backend (agent loop entry point). */
  async executeTool(
    pluginId: string,
    name: string,
    params: Record<string, unknown>,
    sessionId?: string,
    workspaceId?: string,
  ): Promise<{ content?: PluginToolContent[]; details?: unknown; card?: UiNode }> {
    const proc = this.processes.get(pluginId);
    if (!proc) {
      throw new Error(`plugin "${pluginId}" has no backend (tool "${name}")`);
    }
    const result = await proc.executeTool(name, params, sessionId, workspaceId);
    // Agent-activity linkage: a tool that just ran means the plugin is doing
    // visible work — surface its primary panel so the effect is shown. Panels
    // that are a viewport for content rather than a workspace where work
    // happens opt out (`surfaceOnActivity: false` on the panel): the file
    // viewer kept opening the right column every time an agent merely READ an
    // attached file (`office_read`, `pdf_render`), which reads as the app
    // auto-opening a window nobody asked for. A tool that genuinely has
    // something to show calls `panel.open` itself — the files plugin does that
    // for created/edited documents.
    this.openPanelForActivity(pluginId);
    return result;
  }

  /** Open a plugin's first rail-visible panel (hidden panels need panel.open). */
  private openPanelForActivity(pluginId: string): void {
    const plugin = this.registry.get(pluginId);
    const panel = plugin?.manifest.contributes?.panels?.find((p) => !p.hidden);
    if (!panel) return;
    if (panel.surfaceOnActivity === false) return;
    this.emitEvent({ type: 'panel-open', pluginId, panelId: panel.id, focus: true });
  }

  /** Collect auto-injected context from one provider (pre-send hook). */
  async executeContextProvider(pluginId: string, providerId: string, message: string): Promise<string | undefined> {
    const proc = this.processes.get(pluginId);
    if (!proc) return undefined;
    const plugin = this.registry.get(pluginId);
    const providers = plugin?.manifest.contributes?.contextProviders ?? [];
    if (!providers.some((p) => p.id === providerId)) {
      throw new Error(`plugin "${pluginId}" does not contribute context provider "${providerId}"`);
    }
    return proc.requestContext(providerId, message);
  }

  /** All auto context providers of enabled plugins. */
  listAutoContextProviders(): Array<{ pluginId: string; providerId: string }> {
    const out: Array<{ pluginId: string; providerId: string }> = [];
    for (const plugin of this.registry.all()) {
      if (!plugin.enabled || plugin.state === 'incompatible' || plugin.state === 'error') continue;
      for (const provider of plugin.manifest.contributes?.contextProviders ?? []) {
        if (provider.auto) out.push({ pluginId: plugin.manifest.id, providerId: provider.id });
      }
    }
    return out;
  }

  /** Read plugin settings (manifest defaults merged with stored values). */
  getPluginSettings(pluginId: string): Record<string, unknown> {
    const plugin = this.registry.get(pluginId);
    if (!plugin) return {};
    const declared = plugin.manifest.contributes?.settings ?? [];
    const stored = this.readPluginStorage(pluginId);
    const out: Record<string, unknown> = {};
    for (const setting of declared) {
      const key = `settings.${setting.key}`;
      out[setting.key] = key in stored ? stored[key] : setting.default;
    }
    return out;
  }

  /** Write one plugin setting into its private storage. */
  setPluginSetting(pluginId: string, key: string, value: unknown): { ok: boolean; error?: string } {
    const plugin = this.registry.get(pluginId);
    if (!plugin) return { ok: false, error: `unknown plugin: ${pluginId}` };
    const declared = plugin.manifest.contributes?.settings ?? [];
    if (!declared.some((s) => s.key === key)) {
      return { ok: false, error: `plugin "${pluginId}" does not declare setting "${key}"` };
    }
    const stored = this.readPluginStorage(pluginId);
    stored[`settings.${key}`] = value;
    this.writePluginStorage(pluginId, stored);
    return { ok: true };
  }

  private readPluginStorage(pluginId: string): Record<string, unknown> {
    try {
      const file = join(this.registry.getDataDir(pluginId), 'storage.json');
      if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf-8'));
    } catch { /* corrupted → start fresh */ }
    return {};
  }

  private writePluginStorage(pluginId: string, store: Record<string, unknown>): void {
    try {
      mkdirSync(this.registry.getDataDir(pluginId), { recursive: true });
      writeFileSync(join(this.registry.getDataDir(pluginId), 'storage.json'), JSON.stringify(store, null, 2), 'utf-8');
    } catch (err) {
      console.warn(`[plugins] settings write failed for ${pluginId}:`, err);
    }
  }

  // ── Marketplace / lifecycle management ──

  async catalog(force = false): Promise<MarketEntry[]> {
    return this.marketplace.catalog(force);
  }

  /**
   * Documentation for an installed plugin, read from its own root so a dev
   * checkout and an offline machine both show what is actually running.
   */
  readmeForPlugin(pluginId: string, language: ReadmeLanguage = 'zh'): PluginReadmeResult {
    const root = this.registry.getRoot(pluginId);
    if (!root) return { ok: false, error: 'plugin not found' };
    return readLocalReadme(root, language);
  }

  /**
   * Documentation for a market entry that is not installed, read from the
   * GitHub tag the entry's download URL points at (version-pinned).
   */
  async readmeForMarket(
    pluginId: string,
    language: ReadmeLanguage = 'zh',
  ): Promise<PluginReadmeResult> {
    const entry = await this.marketplace.getEntry(pluginId);
    if (!entry) return { ok: false, error: 'plugin not found in market' };
    return readMarketReadme(entry, language, { resolveUrls: this.resolveDownloadUrls });
  }

  /** Install (or update) a plugin from the marketplace catalog. */
  async installFromMarket(
    pluginId: string,
    onPhase?: (phase: InstallPhase) => void,
    onProgress?: (received: number, total: number) => void,
  ): Promise<InstallResult> {
    const controller = new AbortController();
    this.installAborts.set(pluginId, controller);
    try {
      const entry = await this.marketplace.getEntry(pluginId);
      if (!entry) return { ok: false, error: `"${pluginId}" not found in registry` };

      // What is being replaced (null on a first install). Read before the swap:
      // after it, the registry describes the new version.
      const previousVersion = this.registry.get(pluginId)?.manifest.version ?? null;

      // Stop the running backend before replacing files.
      this.stopPlugin(pluginId);

      const { stagedDir } = await this.marketplace.stageInstall(
        entry,
        (p) => onPhase?.(p),
        { signal: controller.signal, onProgress },
      );
      this.marketplace.commitInstall(stagedDir, pluginId);

      // Re-scan, activate, and undo the swap when the new version cannot start.
      const failed = await this.finishInstall(pluginId, entry.version, previousVersion);
      if (failed) return failed;

      console.log(`[plugins] installed ${pluginId}@${entry.version}`);
      this.emitEvent({ type: 'plugins-changed' });
      this.onExtensionsChanged?.();
      return { ok: true, pluginId };
    } catch (err) {
      // The running copy was stopped before the download; put it back so a
      // failed or cancelled UPDATE does not leave an installed plugin dead
      // until the next launch.
      await this.restoreAfterFailedInstall(pluginId);
      if (controller.signal.aborted) {
        console.warn(`[plugins] install ${pluginId} canceled`);
        this.emitEvent({ type: 'plugins-changed' });
        return { ok: false, error: '已取消下载', pluginId, canceled: true };
      }
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[plugins] install ${pluginId} failed:`, message);
      this.emitEvent({ type: 'plugins-changed' });
      return { ok: false, error: message, pluginId };
    } finally {
      if (this.installAborts.get(pluginId) === controller) {
        this.installAborts.delete(pluginId);
      }
    }
  }

  /**
   * Describe a local .zip the user picked, for the plugin center's consent
   * dialog. Reads the manifest in place — nothing is written or installed.
   */
  inspectLocalPackage(source: string): LocalPackageInfo {
    return this.marketplace.inspectLocalPackage(source);
  }

  /**
   * Install (or update) a plugin from a local .zip — the plugin center's
   * drag-and-drop / file-picker path.
   *
   * Same staging → validate → atomic replace → activate pipeline as the
   * market, minus the download and the catalog's sha256: a local file has no
   * index to verify against, and its manifest is what the consent dialog
   * showed. Everything else still applies — the id must be path-safe, the
   * protocol and engine ranges must match, the backend must exist, and an
   * update whose new version cannot start is rolled back on the spot.
   */
  async installFromFile(
    source: string,
    onPhase?: (phase: InstallPhase, pluginId: string) => void,
  ): Promise<InstallResult> {
    let pluginId: string | undefined;
    try {
      const { stagedDir, manifest } = await this.marketplace.stageInstallLocal(source);
      pluginId = manifest.id;
      const previousVersion = this.registry.get(pluginId)?.manifest.version ?? null;
      onPhase?.('installing', pluginId);

      // Stop the running backend before replacing files.
      this.stopPlugin(pluginId);
      this.marketplace.commitInstall(stagedDir, pluginId);

      onPhase?.('activating', pluginId);
      const failed = await this.finishInstall(pluginId, manifest.version, previousVersion);
      if (failed) return failed;

      console.log(`[plugins] installed ${pluginId}@${manifest.version} from ${source}`);
      this.emitEvent({ type: 'plugins-changed' });
      this.onExtensionsChanged?.();
      return { ok: true, pluginId };
    } catch (err) {
      // Only after the package was identified can the previous copy be the
      // thing to restore; before that nothing was stopped or replaced.
      if (pluginId) await this.restoreAfterFailedInstall(pluginId);
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[plugins] local install ${source} failed:`, message);
      this.emitEvent({ type: 'plugins-changed' });
      return { ok: false, error: message, pluginId };
    }
  }

  /**
   * The shared tail of every install: re-scan so the registry describes what
   * is on disk, activate, and auto-rollback a version that will not start.
   *
   * activate() reports failure through registry state instead of throwing. An
   * update whose new version cannot run is worth undoing on the spot: the
   * alternative is a plugin that reads "错误" until the user finds the
   * rollback button, and the working copy is already sitting in `.previous`.
   *
   * Returns the failure as an InstallResult, or null on success.
   */
  private async finishInstall(
    pluginId: string,
    attemptedVersion: string,
    previousVersion: string | null,
  ): Promise<InstallResult | null> {
    this.registry.scan();
    this.refreshRuntimeStates();
    await this.activateResolved(pluginId);

    if (
      shouldAutoRollback({
        previousVersion,
        attemptedVersion,
        state: this.registry.get(pluginId)?.state,
        hasPreviousCopy: this.registry.getPreviousVersion(pluginId) !== undefined,
      })
    ) {
      // The registry still holds the activation error; the rollback re-scan
      // below replaces this entry, so read it first.
      const failure = this.registry.get(pluginId)?.error;
      // rollback() stops the failed backend, swaps the directories back and
      // reactivates, emitting plugins-changed for the plugin center.
      const rollback = await this.rollback(pluginId);
      const restoredVersion = this.registry.get(pluginId)?.manifest.version ?? '?';
      const restoredUp = rollback.ok && this.registry.get(pluginId)?.state === 'active';
      const reason = failure ? ` (${failure})` : '';
      const message = restoredUp
        ? `"${pluginId}" ${attemptedVersion} did not start${reason} — rolled back to ${restoredVersion}`
        : `"${pluginId}" ${attemptedVersion} did not start${reason}, and rolling back to ${restoredVersion} did not bring it up either`;
      console.warn(`[plugins] install ${pluginId}@${attemptedVersion}: ${message}`);
      return { ok: false, error: message, pluginId };
    }
    return null;
  }

  /** Abort an in-flight install/download (the plugin center's 取消 button). */
  cancelInstall(pluginId: string): boolean {
    const controller = this.installAborts.get(pluginId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /**
   * An install stops the plugin's backend before downloading its replacement.
   * On failure/cancel the old copy is still on disk: re-scan and start it
   * again — unless a backend is already running (the failure happened before
   * the stop, e.g. while fetching the catalog entry).
   */
  private async restoreAfterFailedInstall(pluginId: string): Promise<void> {
    if (this.processes.has(pluginId)) return;
    try {
      this.registry.scan();
      this.refreshRuntimeStates();
      const plugin = this.registry.get(pluginId);
      if (plugin?.enabled && plugin.state !== 'incompatible') {
        await this.activateResolved(pluginId);
      }
    } catch (err) {
      console.warn(
        `[plugins] could not restore ${pluginId} after a failed install:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Put an upgraded plugin's previous version back.
   *
   * The escape hatch for an update that broke something: reinstalling would
   * only fetch the same broken version again.
   */
  async rollback(pluginId: string): Promise<InstallResult> {
    const plugin = this.registry.get(pluginId);
    if (!plugin) return { ok: false, error: `"${pluginId}" is not installed` };

    this.stopPlugin(pluginId);
    try {
      const { from, to } = this.marketplace.rollback(pluginId);
      this.registry.scan();
      this.refreshRuntimeStates();
      await this.activateResolved(pluginId);
      console.log(`[plugins] rolled ${pluginId} back: ${from} → ${to}`);
      this.emitEvent({ type: 'plugins-changed' });
      this.onExtensionsChanged?.();
      return { ok: true, pluginId };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[plugins] rollback ${pluginId} failed:`, message);
      // The swap may have got halfway; re-scan so the registry matches disk
      // rather than whatever it believed a moment ago.
      this.registry.scan();
      this.refreshRuntimeStates();
      this.emitEvent({ type: 'plugins-changed' });
      return { ok: false, error: message, pluginId };
    }
  }

  /** Remove a plugin's code; plugin data is preserved unless asked otherwise. */
  async uninstall(pluginId: string, opts?: { keepData?: boolean }): Promise<InstallResult> {
    const plugin = this.registry.get(pluginId);
    if (!plugin) return { ok: false, error: `"${pluginId}" is not installed` };
    if (plugin.source !== 'user') {
      // rmSync below removes plugin.rootPath — for a dev plugin that is the
      // checkout's source tree, uncommitted work and all. That is not an
      // installation; refuse instead of deleting.
      return {
        ok: false,
        error: `"${pluginId}" is a ${plugin.source} plugin, not an installed copy — nothing to uninstall`,
        pluginId,
      };
    }

    this.stopPlugin(pluginId);
    this.removePluginSkills(pluginId);
    try {
      // Windows may still hold handles on the just-stopped backend's files.
      retryFs(() => rmSync(plugin.rootPath, { recursive: true, force: true }));
      // The kept previous version is code too. Leaving it behind held tens of
      // megabytes for a plugin that is no longer installed, and a later
      // reinstall inherited a "previous version" it never upgraded from.
      retryFs(() => rmSync(this.registry.getPreviousDir(pluginId), { recursive: true, force: true }));
      if (opts?.keepData === false) {
        retryFs(() =>
          rmSync(this.registry.getDataDir(pluginId), { recursive: true, force: true }),
        );
      }
      this.registry.scan();
      this.refreshRuntimeStates();
      // A first-party plugin the user removes stays removed: the installer's
      // seed must not bring it back on the next launch. 恢复默认插件 clears
      // this record.
      this.registry.markUninstalled(pluginId, plugin.manifest.version);
      // After scan(), which re-reads the file: the preference dies with the
      // copy it was set on, so a reinstall is not born disabled.
      this.registry.forgetPlugin(pluginId);
      console.log(`[plugins] uninstalled ${pluginId} (data ${opts?.keepData === false ? 'removed' : 'kept'})`);
      this.emitEvent({ type: 'plugins-changed' });
      this.onExtensionsChanged?.();
      return { ok: true, pluginId };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: message, pluginId };
    }
  }

  /** Enable/disable a plugin at runtime. */
  async setEnabled(pluginId: string, enabled: boolean): Promise<InstallResult> {
    const plugin = this.registry.get(pluginId);
    if (!plugin) return { ok: false, error: `"${pluginId}" is not installed` };

    this.registry.setEnabled(pluginId, enabled);
    if (!enabled) {
      this.stopPlugin(pluginId);
      this.registry.setState(pluginId, 'disabled');
    } else {
      // fresh scan so state resets from 'disabled'
      this.registry.scan();
      this.refreshRuntimeStates();
      await this.activateResolved(pluginId);
    }
    this.emitEvent({ type: 'plugins-changed' });
    this.onExtensionsChanged?.();
    return { ok: true, pluginId };
  }

  /**
   * Reinstall the bundled first-party plugin(s) — 恢复默认插件.
   *
   * Clears the "user uninstalled this" record and seeds the copy back, or
   * simply enables it when it is still on disk. Never overwrites an installed
   * copy: a user-updated or rolled-back version stays theirs.
   */
  async restoreDefault(
    pluginId?: string,
  ): Promise<InstallResult & { pluginIds?: string[] }> {
    const seedRoot = bundledSeedRoot();
    if (!seedRoot) return { ok: false, error: '这个安装包没有内置的默认插件' };
    const available = listBundledSeeds(seedRoot);
    const ids = pluginId ? [pluginId] : available.map((seed) => seed.id);
    if (ids.length === 0 || !ids.every((id) => available.some((seed) => seed.id === id))) {
      return { ok: false, error: `内置插件里没有 "${pluginId ?? '?'}"` };
    }

    for (const id of ids) this.registry.clearUninstalled(id);
    const outcome = seedBundledPlugins(this.registry, seedRoot, pluginId ? { only: pluginId } : {});
    const restored = ids.filter((id) =>
      outcome.seeded.includes(id) ||
      outcome.skipped.some((skip) => skip.id === id && skip.reason === 'installed'),
    );
    if (restored.length === 0) {
      return { ok: false, error: '恢复默认插件失败' };
    }

    this.registry.scan();
    this.refreshRuntimeStates();
    for (const id of restored) {
      const plugin = this.registry.get(id);
      if (!plugin) continue;
      if (!plugin.enabled) this.registry.setEnabled(id, true);
      if (plugin.state !== 'incompatible') await this.activateResolved(id);
    }
    this.emitEvent({ type: 'plugins-changed' });
    this.onExtensionsChanged?.();
    console.log(`[plugins] restored default plugin(s): ${restored.join(', ')}`);
    return { ok: true, pluginIds: restored };
  }

  /** All installed plugins, including disabled/incompatible ones. */
  listAllInfos(): PluginInfo[] {
    return this.registry.all().map((p) => this.registry.toInfo(p));
  }

  /**
   * Resolve which plugin panel handles a file preview (filePreview
   * contribution, matched by extension). Returns a panel id like
   * "plugin:<id>:<panelId>", or null when no plugin claims the extension.
   */
  findPreviewHandler(filePath: string): string | null {
    const ext = filePath.toLowerCase().split('.').pop()?.split('?')[0] ?? '';
    if (!ext) return null;
    // Source priority: dev (under development) > user (market-installed) — a
    // higher-priority viewer wins the extensions it claims.
    const ranked = [...this.registry.all()].sort(
      (a, b) => sourcePriority(b.source) - sourcePriority(a.source),
    );
    for (const plugin of ranked) {
      if (!plugin.enabled || plugin.state === 'incompatible' || plugin.state === 'error') continue;
      const previews = plugin.manifest.contributes?.filePreview ?? [];
      if (!previews.some((p) => (p.match ?? []).includes(ext))) continue;
      const panel = plugin.manifest.contributes?.panels?.[0];
      if (!panel) continue;
      return `plugin:${plugin.manifest.id}:${panel.id}`;
    }
    return null;
  }

  /**
   * Resolve which plugin panel edits text files (protocol 11 `editors`
   * contribution). The counterpart of `findPreviewHandler`: dev > user, then
   * the lowest priority; ties keep the earlier (dev) plugin. Returns null when
   * no enabled, compatible plugin claims the file.
   */
  findEditorHandler(
    filePath: string,
  ): { panelId: string; pluginId: string; editorId: string } | null {
    if (!isTextPath(filePath)) return null;
    const ext = filePath.toLowerCase().split('.').pop()?.split('?')[0] ?? '';
    const ranked = [...this.registry.all()].sort(
      (a, b) => sourcePriority(b.source) - sourcePriority(a.source),
    );
    let best: {
      priority: number;
      panelId: string;
      pluginId: string;
      editorId: string;
    } | null = null;

    for (const plugin of ranked) {
      if (!plugin.enabled || plugin.state === 'incompatible' || plugin.state === 'error') continue;
      const panels = plugin.manifest.contributes?.panels ?? [];
      for (const editor of plugin.manifest.contributes?.editors ?? []) {
        if (!editor.match.includes('*') && !editor.match.includes(ext)) continue;
        const panel = panels.find((candidate) => candidate.id === editor.panel);
        if (
          !panel ||
          panel.multiInstance !== true ||
          (panel.region ?? 'right') !== 'right' ||
          panel.scope !== 'global'
        ) {
          continue;
        }
        const priority = editor.priority ?? 100;
        if (!best || priority < best.priority) {
          best = {
            priority,
            pluginId: plugin.manifest.id,
            panelId: `plugin:${plugin.manifest.id}:${editor.panel}`,
            editorId: editor.id,
          };
        }
      }
    }
    return best
      ? { panelId: best.panelId, pluginId: best.pluginId, editorId: best.editorId }
      : null;
  }

  /** Ask a backend whether one of its tabs may close (protocol 11). */
  requestPanelClose(
    pluginId: string,
    panelId: string,
    tabId: string,
    timeoutMs?: number,
  ): Promise<boolean> {
    // `beforeClose` arrived in protocol 11. Older backends predate the
    // message and ignore it, so waiting out the timeout would read as a veto
    // and trap every old plugin's tabs (and block its own update). No
    // capability means nothing to veto: allow without asking.
    const apiVersion = this.registry.get(pluginId)?.manifest.apiVersion;
    if (apiVersion === undefined || apiVersion < 11) return Promise.resolve(true);
    const proc = this.processes.get(pluginId);
    if (!proc) return Promise.resolve(true);
    return proc.requestPanelClose(panelId, tabId, timeoutMs);
  }

  private handleCapabilityCall(pluginId: string, msg: CapabilityCallMessage): void {
    const proc = this.processes.get(pluginId);
    if (!proc) return;
    this.capabilityHub
      .dispatch(pluginId, msg.method, msg.params)
      .then((result) => proc.sendCallResult(msg.id, result))
      .catch((err) => proc.sendCallResult(msg.id, undefined, err instanceof Error ? err.message : String(err)));
  }

  /**
   * Hand a fresh UI MessagePort pair to the plugin: one end goes to the
   * backend process, the other is transferred to the requesting renderer.
   * A fresh pair per call makes renderer reloads (dev HMR) self-healing.
   */
  ensureUiPort(pluginId: string, sender: Electron.WebContents): { ok: boolean; error?: string; reused?: boolean } {
    const proc = this.processes.get(pluginId);
    if (!proc) {
      return { ok: false, error: `plugin "${pluginId}" has no backend` };
    }

    const portKey = `${pluginId}:${sender.id}`;

    // A reload keeps the WebContents id but builds a renderer whose preload has
    // no port. Left alone, the idempotence check below would answer that new
    // renderer with `reused` forever and it would never reach its backend
    // again — every piSDK.request would hang, with no error anywhere, because
    // the SDK's request() has no timeout and the preload buffers silently.
    //
    // It is not an edge case: the viewer switches renderers by reloading the
    // whole page on every format change (see reloadForOtherFormat in the files
    // plugin), so this is the path a user takes by opening a second document.
    //
    // Cleared on `did-start-loading`, which fires before the new document's
    // preload runs its own ensurePort — so the fresh transfer that follows is
    // not raced. The transfer is safe to repeat: the preload closes the old
    // port and flushes its outbox onto the new one.
    if (!this.uiPortNavigating.has(sender.id)) {
      this.uiPortNavigating.add(sender.id);
      const drop = (): void => {
        for (const key of [...this.uiPortKeys.keys()]) {
          // Keys are `${pluginId}:${webContentsId}`, and plugin ids are
          // reverse-DNS with no colon, so the id is always the last segment.
          if (key.slice(key.lastIndexOf(':') + 1) === String(sender.id)) {
            this.uiPortKeys.delete(key);
          }
        }
      };
      sender.on('did-start-loading', drop);
      sender.once('destroyed', () => {
        drop();
        this.uiPortNavigating.delete(sender.id);
      });
    }

    // Idempotent per (plugin, renderer): each new port pair replaces the
    // backend's state.uiPort, so a second ensurePort while the renderer's
    // FIRST port is still queued would leave the renderer's outbox messages
    // stranded on a port pair the backend no longer listens to.
    if (this.uiPortKeys.get(portKey)) {
      return { ok: true, reused: true };
    }
    this.uiPortKeys.set(portKey, true);
    const { port1, port2 } = new MessageChannelMain();
    try {
      proc.sendUiPort(port1);
      sender.postMessage('pi:plugin:port', { pluginId }, [port2]);
    } catch (err) {
      console.error(`[plugins] ensureUiPort(${pluginId}) transfer failed:`, err);
      return { ok: false, error: String(err) };
    }
    return { ok: true };
  }

  listInfos(): PluginInfo[] {
    return this.registry.listInfos();
  }

  /** Execute a plugin-contributed command in its backend. */
  async executeCommand(pluginId: string, name: string, args?: string): Promise<unknown> {
    const proc = this.processes.get(pluginId);
    if (!proc) {
      throw new Error(`plugin "${pluginId}" has no backend`);
    }
    return proc.executeCommand(name, args);
  }

  /** Build the pi-plugin:// URL for a panel. */
  panelUrl(pluginId: string, entry: string): string {
    return `pi-plugin://${pluginId}/${entry.replace(/^\/+/, '')}`;
  }

  /**
   * Deliver a plugin event to the renderer that owns it.
   *
   * Kernel state (which plugins exist, install progress) is the same
   * everywhere and goes to every window. Panel events are conversation
   * events: a background backend opening a panel must not open the same panel
   * in an unrelated window, so they follow the active-session owner.
   */
  private emitEvent(evt: PluginEvent): void {
    const global = evt.type === 'state-changed' || evt.type === 'plugins-changed' || evt.type === 'install-phase';
    if (this.eventSink) {
      if (global) this.eventSink.broadcast('pi:plugin:event', evt);
      else this.eventSink.sendToSession(this.activeSessionId, 'pi:plugin:event', evt);
      return;
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('pi:plugin:event', evt);
      }
    }
  }

  dispose(): void {
    this.processManager.dispose();
    for (const proc of this.processes.values()) {
      proc.kill();
    }
    this.processes.clear();
  }
}

function sourcePriority(source: 'dev' | 'user'): number {
  return source === 'dev' ? 3 : 2;
}
