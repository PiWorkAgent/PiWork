import { ipcMain } from 'electron';
import type { InstallPhase, PanelLedgerSync } from '@pi/types';
import type { PluginSystem } from '@main/plugins';
import type { WindowRegistry } from '@main/windows';
import type { PluginMessageSettingsService } from '@main/preferences/plugin-messages';
import { hostWindowOf } from './guard';

/**
 * IPC surface for the renderer (see preload `pluginBridge`):
 *
 *   pi:plugin:list            → PluginInfo[] (enabled plugins)
 *   pi:plugin:list-all        → PluginInfo[] (incl. disabled/incompatible)
 *   pi:plugin:ensure-port     → { ok } + 'pi:plugin:port' port transfer
 *   pi:plugin:execute-command → { ok, result? }
 *   pi:plugin:market:catalog  → MarketEntry[] | { error }
 *   pi:plugin:readme          → PluginReadmeResult (installed copy)
 *   pi:plugin:market:readme   → PluginReadmeResult (market entry, GitHub tag)
 *   pi:plugin:market:install  → InstallResult (phases/progress pushed as events)
 *   pi:plugin:market:cancel-install → abort an in-flight install
 *   pi:plugin:local:inspect   → LocalPackageInfo (manifest read in place)
 *   pi:plugin:local:install   → InstallResult (a .zip the user picked)
 *   pi:plugin:uninstall       → InstallResult
 *   pi:plugin:set-enabled     → InstallResult
 *   pi:plugin:event           ← push channel (status/state/plugins-changed/install-phase)
 */
export function registerPluginIpcHandlers(
  system: PluginSystem,
  windows?: WindowRegistry,
  pluginMessageSettings?: PluginMessageSettingsService,
): void {
  // The renderer owns "which conversation is on screen" — a view fact, not a
  // session one. Each window reports its own; the backend-visible value is the
  // FOCUSED window's conversation, and only the focused window's report is
  // broadcast (a background window switching sessions must not re-target the
  // plugin backends of the window the user is looking at).
  ipcMain.handle('pi:agent:set-active-session', (event, session: { id?: string } | null) => {
    const sessionId = session?.id ?? null;

    if (windows) {
      const ctx = hostWindowOf(event);
      if (!ctx) return { ok: false, error: 'untrusted sender' };
      const claim = windows.claimActiveSession(ctx.windowId, sessionId);
      // The claim hook (focused window only) already pushed session.changed;
      // a refused claim focuses the owner and must not overwrite its state.
      return claim;
    }

    system.setActiveSession(sessionId);
    system.pushHostEvent('session.changed', undefined, { sessionId });
  });

  // `list`/`list-all`/`ensure-port` gate on kernel boot — in packaged builds the
  // file:// renderer fires its first plugin IPC within milliseconds, possibly
  // before `PluginSystem.init()` (spawn backends, protocol) has finished.
  ipcMain.handle('pi:plugin:list', async () => {
    await system.whenReady();
    return system.listInfos();
  });

  ipcMain.handle('pi:plugin:list-all', async () => {
    await system.whenReady();
    return system.listAllInfos();
  });

  // Per-plugin "show messages in conversations" preference. Host-owned: a
  // plugin cannot un-mute itself, and the renderer hides muted plugins'
  // messages without deleting them.
  ipcMain.handle('pi:plugin:messages:muted', async () =>
    pluginMessageSettings?.listMuted() ?? [],
  );
  ipcMain.handle(
    'pi:plugin:messages:set-muted',
    (event, payload: { pluginId?: string; muted?: boolean }) => {
      if (!hostWindowOf(event)) return { ok: false, error: 'untrusted sender' };
      if (!pluginMessageSettings) return { ok: false, error: 'settings unavailable' };
      try {
        return {
          ok: true,
          muted: pluginMessageSettings.setMuted(String(payload?.pluginId ?? ''), payload?.muted === true),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('pi:plugin:ensure-port', async (event, payload: { pluginId?: string }) => {
    const pluginId = payload?.pluginId;
    if (!pluginId) return { ok: false, error: 'missing pluginId' };
    await system.whenReady();
    return system.ensureUiPort(pluginId, event.sender);
  });

  ipcMain.handle('pi:plugin:execute-command', async (_event, payload: { pluginId?: string; name?: string; args?: string }) => {
    const { pluginId, name, args } = payload ?? {};
    if (!pluginId || !name) return { ok: false, error: 'missing pluginId or name' };
    try {
      const result = await system.executeCommand(pluginId, name, args);
      return { ok: true, result };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Declarative card interactions from the chat timeline (see ToolCallDisplay
  // and DeclarativeRenderer). Fire-and-forget: {ok:false} here just means the
  // plugin has no backend to receive it.
  ipcMain.handle(
    'pi:plugin:card-event',
    (_event, payload: { pluginId?: string; toolName?: string; eventId?: string; kind?: string; payload?: unknown }) => {
      const { pluginId, toolName, eventId, kind } = payload ?? {};
      if (!pluginId || !toolName || !eventId) return { ok: false, error: 'missing pluginId, toolName or eventId' };
      const ok = system.sendCardEvent(pluginId, toolName, eventId, kind === 'submit' ? 'submit' : 'click', payload?.payload);
      return ok ? { ok: true } : { ok: false, error: `plugin "${pluginId}" has no backend` };
    },
  );

  // A card inside a plugin-originated message (messages.post). Same one-way
  // shape as card-event, but the target is a persisted message id; the backend
  // answers by updating/removing that message.
  ipcMain.handle(
    'pi:plugin:message-action',
    (
      _event,
      payload: {
        pluginId?: string;
        messageId?: string;
        eventId?: string;
        kind?: string;
        sessionId?: string;
        payload?: unknown;
      },
    ) => {
      const { pluginId, messageId, eventId, kind, sessionId } = payload ?? {};
      if (!pluginId || !messageId || !eventId) {
        return { ok: false, error: 'missing pluginId, messageId or eventId' };
      }
      const ok = system.sendMessageAction(
        pluginId,
        messageId,
        eventId,
        kind === 'submit' ? 'submit' : 'click',
        payload?.payload,
        sessionId,
      );
      return ok ? { ok: true } : { ok: false, error: `plugin "${pluginId}" has no backend` };
    },
  );

  // ── Marketplace ──
  ipcMain.handle('pi:plugin:market:catalog', async (_event, payload?: { force?: boolean }) => {
    try {
      const plugins = await system.catalog(payload?.force === true);
      // The URL that actually served the catalog: a fallback to the bundled
      // snapshot must be visible in the plugin center, not silently presented
      // as the hosted registry.
      return { ok: true, plugins, registryUrl: system.marketplace.activeRegistryUrl };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), plugins: [] };
    }
  });

  // Plugin documentation for the details view. Read-only like the catalog:
  // the renderer cannot read files (no fs) or fetch (connect-src 'self'), so
  // main resolves both the installed root and the GitHub release tag.
  ipcMain.handle('pi:plugin:readme', (_event, payload: { pluginId?: string; lang?: string }) => {
    const pluginId = payload?.pluginId;
    if (!pluginId) return { ok: false, error: 'missing pluginId' };
    return system.readmeForPlugin(pluginId, readmeLanguage(payload?.lang));
  });

  ipcMain.handle(
    'pi:plugin:market:readme',
    async (_event, payload: { pluginId?: string; lang?: string }) => {
      const pluginId = payload?.pluginId;
      if (!pluginId) return { ok: false, error: 'missing pluginId' };
      try {
        return await system.readmeForMarket(pluginId, readmeLanguage(payload?.lang));
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('pi:plugin:market:install', async (_event, payload: { pluginId?: string }) => {
    const pluginId = payload?.pluginId;
    if (!pluginId) return { ok: false, error: 'missing pluginId' };
    // Install progress is kernel-wide: every window may show it, and each
    // window's plugin store applies it independently.
    const pushPhase = (phase: InstallPhase) => {
      windows?.broadcast('pi:plugin:event', { type: 'install-phase', pluginId, phase });
    };
    // Throttled in the marketplace layer; forwarded so the plugin center can
    // show a percentage instead of an indefinite "下载中".
    const pushProgress = (received: number, total: number) => {
      windows?.broadcast('pi:plugin:event', {
        type: 'install-progress',
        pluginId,
        received,
        total,
      });
    };
    return system.installFromMarket(pluginId, pushPhase, pushProgress);
  });

  ipcMain.handle('pi:plugin:market:cancel-install', (_event, payload: { pluginId?: string }) => {
    const pluginId = payload?.pluginId;
    if (!pluginId) return { ok: false, error: 'missing pluginId' };
    return { ok: system.cancelInstall(pluginId) };
  });

  // Local package import: the renderer can read neither the filesystem nor a
  // dropped file's bytes, so it hands main a path (from the picker or the OS
  // drop's `pathForFile`) and main reads and validates the package there.
  // Inspect runs BEFORE the consent dialog: it is what the dialog describes.
  ipcMain.handle('pi:plugin:local:inspect', (_event, payload: { path?: string }) => {
    const filePath = payload?.path;
    if (!filePath) return { ok: false, error: 'missing path' };
    try {
      return { ok: true, info: system.inspectLocalPackage(filePath) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('pi:plugin:local:install', async (_event, payload: { path?: string }) => {
    const filePath = payload?.path;
    if (!filePath) return { ok: false, error: 'missing path' };
    // The plugin id is only known once the manifest is read, so the phase
    // event carries it (unlike the market path, where the caller supplied it).
    const pushPhase = (phase: InstallPhase, pluginId: string) => {
      windows?.broadcast('pi:plugin:event', { type: 'install-phase', pluginId, phase });
    };
    return system.installFromFile(filePath, pushPhase);
  });

  ipcMain.handle('pi:plugin:uninstall', async (_event, payload: { pluginId?: string; keepData?: boolean }) => {
    const pluginId = payload?.pluginId;
    if (!pluginId) return { ok: false, error: 'missing pluginId' };
    return system.uninstall(pluginId, { keepData: payload.keepData !== false });
  });

  ipcMain.handle('pi:plugin:rollback', async (_event, payload: { pluginId?: string }) => {
    const pluginId = payload?.pluginId;
    if (!pluginId) return { ok: false, error: 'missing pluginId' };
    return system.rollback(pluginId);
  });

  ipcMain.handle('pi:plugin:set-enabled', async (_event, payload: { pluginId?: string; enabled?: boolean }) => {
    const pluginId = payload?.pluginId;
    if (!pluginId || typeof payload.enabled !== 'boolean') {
      return { ok: false, error: 'missing pluginId or enabled' };
    }
    return system.setEnabled(pluginId, payload.enabled);
  });

  // 恢复默认插件: re-seed the bundled first-party copy the user uninstalled
  // (or just enable it when it is still on disk). `pluginId` omitted = all.
  ipcMain.handle('pi:plugin:restore-default', async (_event, payload?: { pluginId?: string }) => {
    return system.restoreDefault(payload?.pluginId);
  });

  // The shell's logical panel-tab ledger (protocol 14). Renderer → main full
  // snapshot; main diffs it and dispatches tab lifecycle events to plugins.
  ipcMain.handle('pi:panel:tabs-sync', (event, payload: PanelLedgerSync | undefined) => {
    const ctx = hostWindowOf(event);
    if (!ctx) return { ok: false, error: 'untrusted sender' };
    const sync: PanelLedgerSync = {
      currentSessionId:
        typeof payload?.currentSessionId === 'string' ? payload.currentSessionId : null,
      columnOpen: payload?.columnOpen !== false,
      workspaceId:
        typeof payload?.workspaceId === 'string' && payload.workspaceId
          ? payload.workspaceId
          : (ctx.workspacePath ?? null),
      tabs: Array.isArray(payload?.tabs) ? payload.tabs : [],
      ...(payload?.reasons && typeof payload.reasons === 'object' ? { reasons: payload.reasons } : {}),
    };
    return system.syncWindowTabs(ctx.windowId, sync);
  });

  // ── Extensions (tools / preview routing) ──
  // ── Context providers (pre-send hook) ──
  ipcMain.handle('pi:plugin:collect-context', async (_event, payload: { message?: string }) => {
    const message = String(payload?.message ?? '');
    const providers = system.listAutoContextProviders();
    const sections: string[] = [];
    await Promise.all(
      providers.map(async ({ pluginId, providerId }) => {
        try {
          const text = await system.executeContextProvider(pluginId, providerId, message);
          if (text && text.trim()) sections.push(`【${pluginId}】${text.trim()}`);
        } catch { /* provider failure never blocks the send */ }
      }),
    );
    return { ok: true, sections: sections.filter(Boolean) };
  });

  // ── Plugin settings ──
  ipcMain.handle('pi:plugin:get-settings', (_event, payload: { pluginId?: string }) => {
    const pluginId = payload?.pluginId;
    if (!pluginId) return { ok: false, error: 'missing pluginId' };
    return { ok: true, settings: system.getPluginSettings(pluginId) };
  });

  ipcMain.handle('pi:plugin:set-setting', (_event, payload: { pluginId?: string; key?: string; value?: unknown }) => {
    const { pluginId, key, value } = payload ?? {};
    if (!pluginId || !key) return { ok: false, error: 'missing pluginId or key' };
    return system.setPluginSetting(pluginId, key, value);
  });

  ipcMain.handle('pi:plugin:find-preview', (_event, payload: { path?: string }) => {
    const path = payload?.path;
    if (!path) return { panelId: null };
    return { panelId: system.findPreviewHandler(path) };
  });

  // Text-file editor routing (protocol 11). The renderer asks before opening a
  // text file; null means "no editor plugin" and the caller falls back.
  ipcMain.handle('pi:plugin:find-editor', (_event, payload: { path?: string }) => {
    const path = payload?.path;
    if (!path) return { panelId: null };
    const handler = system.findEditorHandler(path);
    return handler
      ? { panelId: handler.panelId, pluginId: handler.pluginId, editorId: handler.editorId }
      : { panelId: null };
  });

  // A tab is about to close; a plugin backend may veto (unsaved buffer).
  ipcMain.handle(
    'pi:plugin:request-close',
    async (_event, payload: { pluginId?: string; panelId?: string; tabId?: string }) => {
      const { pluginId, panelId, tabId } = payload ?? {};
      if (!pluginId || !panelId || !tabId) return { allow: true };
      return { allow: await system.requestPanelClose(pluginId, panelId, tabId) };
    },
  );

  // OS files dropped on a plugin PANEL BODY (a native view): the shell renderer
  // never sees that event, so the view's preload resolves the paths and sends
  // them here. Route them to the owning window's host renderer, which owns the
  // right-column tab store. Paths never pass through the plugin page.
  ipcMain.on('pi:plugin:os-drop', (event, paths: unknown) => {
    if (!windows || !Array.isArray(paths)) return;
    const ctx = windows.byWebContents(event.sender);
    if (!ctx || !ctx.pluginWebViews?.ownsWebContents(event.sender)) return;
    const cleaned = paths
      .filter((path): path is string => typeof path === 'string' && path.length > 0)
      .slice(0, 50);
    if (cleaned.length === 0) return;
    windows.send(ctx.win, 'pi:os:dropped-files', { paths: cleaned });
  });

  ipcMain.handle('pi:plugin:list-tools', () => {
    return system.aggregateTools().map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  });

  ipcMain.handle('pi:plugin:execute-tool', async (_event, payload: { pluginId?: string; name?: string; params?: Record<string, unknown>; sessionId?: string; workspaceId?: string }) => {
    const { pluginId, name, params, sessionId, workspaceId } = payload ?? {};
    if (!pluginId || !name) return { ok: false, error: 'missing pluginId or name' };
    try {
      // The agent path always supplies the calling conversation; this IPC is
      // also used by tests and devtools, which need to name it explicitly or
      // session-scoped tools fall back to whatever panel mounted last.
      const result = await system.executeTool(pluginId, name, params ?? {}, sessionId, workspaceId);
      return { ok: true, content: result.content ?? [], details: result.details ?? null, card: result.card ?? null };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

/** Anything but 'en' is the Chinese-first default. */
function readmeLanguage(value: string | undefined): 'zh' | 'en' {
  return value === 'en' ? 'en' : 'zh';
}
