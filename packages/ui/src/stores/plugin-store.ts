import { create } from 'zustand';
import type {
  InstallPhase,
  InstallProgress,
  LocalPackageInfo,
  MarketEntry,
  PluginEvent,
  PluginInfo,
  PluginPanelStatus,
  PluginReadmeResult,
} from '@pi/types';
import { comparePluginVersions } from '@pi/types';
import { t } from '@/i18n';
import { pluginTabKeys } from '@/lib/plugin-lifecycle';
import { usePanelStore } from './panel-store';

/** Minimal typed view of the preload bridge (no-op on the web build). */
export interface PluginMarketBridge {
  catalog: (force?: boolean) => Promise<{ ok: boolean; plugins: MarketEntry[]; error?: string; registryUrl?: string }>;
  install: (pluginId: string) => Promise<{ ok: boolean; error?: string; canceled?: boolean }>;
  /** Read a local .zip's manifest for the consent dialog (installs nothing). */
  inspectLocal: (path: string) => Promise<{ ok: boolean; info?: LocalPackageInfo; error?: string }>;
  /** Install a local .zip the user picked. */
  installLocal: (path: string) => Promise<{ ok: boolean; error?: string; pluginId?: string }>;
  /** Abort an in-flight download (plugin center's 取消). */
  cancel: (pluginId: string) => Promise<{ ok: boolean; error?: string }>;
  uninstall: (pluginId: string, keepData?: boolean) => Promise<{ ok: boolean; error?: string }>;
  /** Put an upgraded plugin's previous version back. */
  rollback: (pluginId: string) => Promise<{ ok: boolean; error?: string }>;
  setEnabled: (pluginId: string, enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
  /** Reinstall the bundled first-party plugin(s); no id = all of them. */
  restoreDefault: (pluginId?: string) => Promise<{ ok: boolean; error?: string; pluginIds?: string[] }>;
  /** README of a market entry, read from its GitHub release tag in main. */
  readme: (pluginId: string, lang?: 'zh' | 'en') => Promise<PluginReadmeResult>;
}

interface PluginBridge {
  list: () => Promise<PluginInfo[]>;
  listAll: () => Promise<PluginInfo[]>;
  ensurePort: (pluginId: string) => Promise<{ ok: boolean; error?: string }>;
  executeCommand: (pluginId: string, name: string, args?: string) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
  /** README of an installed plugin, read from its own root in main. */
  readme: (pluginId: string, lang?: 'zh' | 'en') => Promise<PluginReadmeResult>;
  market: PluginMarketBridge;
  collectContext: (message: string) => Promise<{ ok: boolean; sections: string[] }>;
  getSettings: (pluginId: string) => Promise<Record<string, unknown>>;
  setSetting: (pluginId: string, key: string, value: unknown) => Promise<{ ok: boolean; error?: string }>;
  send: (pluginId: string, payload: unknown) => void;
  onMessage: (callback: (pluginId: string, payload: unknown) => void) => void;
  onEvent: (callback: (event: PluginEvent) => void) => void;
  /** Per-plugin "show plugin messages in conversations" (host-owned). */
  messages: {
    muted: () => Promise<string[]>;
    setMuted: (pluginId: string, muted: boolean) => Promise<{ ok: boolean; muted?: string[]; error?: string }>;
  };
  /** Hand the shell's theme tokens to main, which fans them out to plugin views. */
  setTheme?: (tokens: Record<string, string>) => void;
}

export type ReadmeKind = 'installed' | 'market';

export interface PluginReadmeState {
  loading: boolean;
  result: PluginReadmeResult | null;
}

/** Version is part of the key: an update is a different document. */
export function pluginReadmeKey(
  kind: ReadmeKind,
  pluginId: string,
  version: string,
  language: 'zh' | 'en',
): string {
  return `${kind}:${pluginId}@${version}:${language}`;
}

export function getPluginBridge(): PluginBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { pluginBridge?: PluginBridge }).pluginBridge ?? null;
}

export interface PluginStoreState {
  plugins: PluginInfo[];
  /** ALL installed plugins incl. disabled/incompatible (plugin center view). */
  installed: PluginInfo[];
  loaded: boolean;
  /** Latest panel status per plugin (agent activity linkage). */
  panelStatuses: Record<string, PluginPanelStatus>;
  /** Plugins whose messages are hidden from conversation timelines. */
  mutedPlugins: string[];

  // ── Marketplace ──
  catalog: MarketEntry[];
  catalogLoading: boolean;
  catalogError?: string;
  registryUrl?: string;
  /** Per-plugin install phase; undefined = idle. */
  installPhases: Record<string, InstallPhase>;
  /** Download bytes for an install, so the row can show a percentage. */
  installProgress: Record<string, InstallProgress>;
  marketErrors: Record<string, string | undefined>;

  // ── Documentation (plugin center details) ──
  /** README per `pluginReadmeKey()`. Version-pinned: a hit never goes stale. */
  readmes: Record<string, PluginReadmeState>;
  /**
   * Fetch a plugin's README once. Installed plugins read their own root;
   * market entries read the GitHub release tag. Failures are caller-visible,
   * the UI shows the error with a GitHub link instead of retrying forever.
   */
  loadReadme: (
    kind: ReadmeKind,
    pluginId: string,
    version: string,
    language: 'zh' | 'en',
  ) => Promise<void>;

  loadPlugins: () => Promise<void>;
  /** Load the host's plugin-message mute list. */
  loadMutedPlugins: () => Promise<void>;
  /** Hide/show one plugin's messages in conversation timelines. */
  setPluginMuted: (pluginId: string, muted: boolean) => Promise<boolean>;
  loadCatalog: (force?: boolean) => Promise<void>;
  /**
   * Fetch the catalog once and report how many installed plugins can update.
   * Called at boot so updates surface without the user opening the plugin
   * center first; failures are swallowed (an unreachable market must not
   * produce a startup error toast).
   */
  checkForUpdates: () => Promise<number>;
  installPlugin: (pluginId: string) => Promise<boolean>;
  /**
   * Read a local plugin package's manifest, so the consent dialog can show
   * its real name, version and permissions before anything is installed.
   */
  inspectLocalPlugin: (path: string) => Promise<{ ok: boolean; info?: LocalPackageInfo; error?: string }>;
  /**
   * Install a local .zip. `pluginId` comes from `inspectLocalPlugin` and keys
   * the phase/error maps; main reads the authoritative id from the package.
   */
  installFromFile: (path: string, pluginId: string) => Promise<{ ok: boolean; error?: string }>;
  uninstallPlugin: (pluginId: string, keepData?: boolean) => Promise<boolean>;
  /**
   * Put an upgraded plugin's previous version back. Reusing `installPlugin` on
   * a broken update would only fetch the same broken version again.
   */
  rollbackPlugin: (pluginId: string) => Promise<boolean>;
  setPluginEnabled: (pluginId: string, enabled: boolean) => Promise<boolean>;
  /** Reinstall the bundled first-party plugin(s) — 恢复默认插件. */
  restoreDefaultPlugin: (pluginId?: string) => Promise<{ ok: boolean; error?: string }>;
  /** Abort an in-flight download (plugin center's 取消). */
  cancelInstall: (pluginId: string) => Promise<void>;
  setInstallPhase: (pluginId: string, phase: InstallPhase | undefined) => void;
  setInstallProgress: (pluginId: string, progress: InstallProgress | undefined) => void;
  collectPluginContext: (message: string) => Promise<string[]>;
  loadPluginSettings: (pluginId: string) => Promise<Record<string, unknown>>;
  setPluginSetting: (pluginId: string, key: string, value: unknown) => Promise<boolean>;
  executePluginCommand: (pluginId: string, name: string, args?: string) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
  setPanelStatus: (status: PluginPanelStatus) => void;
}

/**
 * Installed plugins the catalog offers a strictly newer version of.
 *
 * Dev copies are excluded — their version tracks a checkout, and replacing
 * that directory through the market is not what an update means. The
 * comparison is semver, not string inequality: a catalog that is older than
 * the installed copy (a rollback, or a stale mirror) would otherwise read as
 * an update and offer a downgrade.
 */
export function updatablePlugins(
  installed: PluginInfo[],
  catalog: MarketEntry[],
): Map<string, string> {
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const updates = new Map<string, string>();
  for (const plugin of installed) {
    if (plugin.source !== 'user') continue;
    const entry = byId.get(plugin.id);
    if (entry && comparePluginVersions(entry.version, plugin.version) > 0) {
      updates.set(plugin.id, entry.version);
    }
  }
  return updates;
}

export function countPluginUpdates(installed: PluginInfo[], catalog: MarketEntry[]): number {
  return updatablePlugins(installed, catalog).size;
}

/**
 * Close a plugin's open tabs through the normal close path, so each backend's
 * `beforeClose` (unsaved editor buffers) gets its say. One veto aborts the
 * whole operation — the caller must not disable, replace or remove code while
 * a tab it could not close is still holding unsaved work.
 */
async function closePluginTabs(pluginId: string): Promise<boolean> {
  const tabs = pluginTabKeys(usePanelStore.getState().openPanelIds, pluginId);
  for (const { region, key } of tabs) {
    if (
      !(await usePanelStore.getState().requestCloseTab(region, key, {
        reason: 'plugin-disabled',
      }))
    ) {
      return false;
    }
  }
  return true;
}

async function refreshInstalled(set: (partial: Partial<PluginStoreState>) => void): Promise<void> {
  const bridge = getPluginBridge();
  if (!bridge) return;
  try {
    const [enabled, all] = await Promise.all([bridge.list(), bridge.listAll()]);
    set({ plugins: enabled ?? [], installed: all ?? [], loaded: true });
  } catch (err) {
    console.error('[plugin-store] refresh failed:', err);
  }
}

let catalogRequest = 0;

export const usePluginStore = create<PluginStoreState>()((set, get) => ({
  plugins: [],
  installed: [],
  loaded: false,
  panelStatuses: {},
  mutedPlugins: [],

  catalog: [],
  catalogLoading: false,
  installPhases: {},
  installProgress: {},
  marketErrors: {},
  readmes: {},

  loadReadme: async (kind, pluginId, version, language) => {
    const key = pluginReadmeKey(kind, pluginId, version, language);
    const current = get().readmes[key];
    // A successful document is final for this version; a failure is worth
    // retrying the next time the dialog opens (main does not cache failures).
    if (current?.loading || current?.result?.ok) return;
    set((s) => ({ readmes: { ...s.readmes, [key]: { loading: true, result: null } } }));
    const bridge = getPluginBridge();
    let result: PluginReadmeResult;
    if (!bridge) {
      result = { ok: false, error: 'plugin bridge unavailable' };
    } else {
      try {
        result =
          kind === 'market'
            ? await bridge.market.readme(pluginId, language)
            : await bridge.readme(pluginId, language);
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    set((s) => ({ readmes: { ...s.readmes, [key]: { loading: false, result } } }));
  },

  loadPlugins: async () => {
    const bridge = getPluginBridge();
    if (!bridge) {
      set({ loaded: true });
      return;
    }
    // The file:// renderer can boot faster than the main-process plugin
    // kernel registers its IPC handlers — retry briefly instead of caching
    // a failure (which would leave the panel rail without plugin panels).
    let plugins: PluginInfo[] | null = null;
    for (let attempt = 0; attempt < 5 && plugins === null; attempt++) {
      try {
        plugins = await bridge.list();
      } catch (err) {
        if (attempt === 4) console.error('[plugin-store] list failed:', err);
        else await new Promise((r) => setTimeout(r, 400));
      }
    }
    set({ plugins: plugins ?? [] });
    // `loaded` gates the boot update check and the panel sync. It must flip
    // only after `installed` is populated: the update check compares the
    // catalog against the installed list, and flipping early made it run on an
    // empty list and report zero updates (so the startup toast never fired).
    await refreshInstalled(set);
    set({ loaded: true });
    await get().loadMutedPlugins();
  },

  loadMutedPlugins: async () => {
    const bridge = getPluginBridge();
    if (!bridge) return;
    try {
      set({ mutedPlugins: (await bridge.messages.muted()) ?? [] });
    } catch (err) {
      console.error('[plugin-store] mute list failed:', err);
    }
  },

  setPluginMuted: async (pluginId, muted) => {
    const bridge = getPluginBridge();
    if (!bridge) return false;
    try {
      const res = await bridge.messages.setMuted(pluginId, muted);
      if (res.ok) {
        set({ mutedPlugins: res.muted ?? [] });
        return true;
      }
      console.error('[plugin-store] set mute failed:', res.error);
      return false;
    } catch (err) {
      console.error('[plugin-store] set mute failed:', err);
      return false;
    }
  },

  loadCatalog: async (force = false) => {
    // A refresh after changing download sources supersedes any older request.
    const request = ++catalogRequest;
    const bridge = getPluginBridge();
    if (!bridge) {
      set({ catalogError: t('当前环境不支持插件市场') });
      return;
    }
    set({ catalogLoading: true, catalogError: undefined });
    try {
      const res = await bridge.market.catalog(force);
      if (request !== catalogRequest) return;
      if (res.ok) {
        set({ catalog: res.plugins ?? [], registryUrl: res.registryUrl, catalogLoading: false });
      } else {
        set({ catalogError: res.error ?? t('加载失败'), catalogLoading: false });
      }
    } catch (err) {
      if (request !== catalogRequest) return;
      set({ catalogError: err instanceof Error ? err.message : String(err), catalogLoading: false });
    }
  },

  checkForUpdates: async () => {
    if (!getPluginBridge()) return 0;
    // `loadCatalog` records its own failure; an unreachable market is not a
    // startup problem worth a toast — the plugin center shows it when opened.
    await get().loadCatalog();
    return countPluginUpdates(get().installed, get().catalog);
  },

  installPlugin: async (pluginId) => {
    const bridge = getPluginBridge();
    if (!bridge) return false;
    // Replacing a plugin's code restarts its backend; a tab holding an
    // unsaved buffer gets no chance to save afterwards. Close first and let
    // the plugin's beforeClose veto.
    if (!(await closePluginTabs(pluginId))) {
      set((s) => ({
        marketErrors: { ...s.marketErrors, [pluginId]: t('有未保存的改动，已取消操作') },
      }));
      return false;
    }
    set((s) => {
      const progress = { ...s.installProgress };
      delete progress[pluginId];
      return {
        installPhases: { ...s.installPhases, [pluginId]: 'downloading' },
        installProgress: progress,
        marketErrors: { ...s.marketErrors, [pluginId]: undefined },
      };
    });
    // The IPC reply normally carries every failure, but a missing handler or a
    // dead main process rejects the call itself — clear the spinner either way.
    let res: { ok: boolean; error?: string; canceled?: boolean };
    try {
      res = await bridge.market.install(pluginId);
    } catch (err) {
      res = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    set((s) => {
      const phases = { ...s.installPhases };
      delete phases[pluginId];
      const progress = { ...s.installProgress };
      delete progress[pluginId];
      return {
        installPhases: phases,
        installProgress: progress,
        // A user cancel is not a failure — no red row for pressing 取消.
        marketErrors:
          res.ok || res.canceled
            ? s.marketErrors
            : { ...s.marketErrors, [pluginId]: res.error },
      };
    });
    if (res.ok) {
      await get().loadPlugins();
      await get().loadCatalog(true);
    }
    return res.ok;
  },

  inspectLocalPlugin: async (filePath) => {
    const bridge = getPluginBridge();
    if (!bridge) return { ok: false, error: t('当前环境不支持插件市场') };
    try {
      return await bridge.market.inspectLocal(filePath);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  installFromFile: async (filePath, pluginId) => {
    const bridge = getPluginBridge();
    if (!bridge) return { ok: false, error: t('当前环境不支持插件市场') };
    // `installing` rather than `downloading`: the bytes are already local, and
    // a percentage would be a lie. Progress events from main replace it with
    // `activating` once the package is in place.
    set((s) => ({
      installPhases: { ...s.installPhases, [pluginId]: 'installing' },
      marketErrors: { ...s.marketErrors, [pluginId]: undefined },
    }));
    let res: { ok: boolean; error?: string; pluginId?: string };
    try {
      res = await bridge.market.installLocal(filePath);
    } catch (err) {
      res = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    // The id main read from the manifest is authoritative; if it differs from
    // the inspected one (a package swapped between the two calls), the phase
    // was keyed under the stale id.
    const failedId = res.pluginId ?? pluginId;
    set((s) => {
      const phases = { ...s.installPhases };
      delete phases[pluginId];
      delete phases[failedId];
      return {
        installPhases: phases,
        marketErrors: res.ok
          ? s.marketErrors
          : { ...s.marketErrors, [failedId]: res.error },
      };
    });
    if (res.ok) {
      await get().loadPlugins();
      await get().loadCatalog(true);
      return { ok: true };
    }
    return { ok: false, error: res.error };
  },

  cancelInstall: async (pluginId) => {
    const bridge = getPluginBridge();
    if (!bridge) return;
    try {
      await bridge.market.cancel(pluginId);
    } catch {
      // The install promise reports the outcome; nothing to surface here.
    }
  },

  uninstallPlugin: async (pluginId, keepData = true) => {
    const bridge = getPluginBridge();
    if (!bridge) return false;
    // A retry starts from a clean slate: the previous veto's red row is about
    // the last attempt, not this one.
    set((s) => ({ marketErrors: { ...s.marketErrors, [pluginId]: undefined } }));
    if (!(await closePluginTabs(pluginId))) {
      set((s) => ({
        marketErrors: { ...s.marketErrors, [pluginId]: t('有未保存的改动，已取消操作') },
      }));
      return false;
    }
    const res = await bridge.market.uninstall(pluginId, keepData);
    if (!res.ok && res.error) {
      set((s) => ({ marketErrors: { ...s.marketErrors, [pluginId]: res.error } }));
    }
    await get().loadPlugins();
    await get().loadCatalog(true);
    return res.ok;
  },

  rollbackPlugin: async (pluginId) => {
    const bridge = getPluginBridge();
    if (!bridge) return false;
    set((s) => ({ marketErrors: { ...s.marketErrors, [pluginId]: undefined } }));
    if (!(await closePluginTabs(pluginId))) {
      set((s) => ({
        marketErrors: { ...s.marketErrors, [pluginId]: t('有未保存的改动，已取消操作') },
      }));
      return false;
    }
    const res = await bridge.market.rollback(pluginId);
    if (!res.ok && res.error) {
      set((s) => ({ marketErrors: { ...s.marketErrors, [pluginId]: res.error } }));
    }
    await get().loadPlugins();
    return res.ok;
  },

  setPluginEnabled: async (pluginId, enabled) => {
    const bridge = getPluginBridge();
    if (!bridge) return false;
    set((s) => ({ marketErrors: { ...s.marketErrors, [pluginId]: undefined } }));
    // Disabling kills the backend; an editor tab with unsaved work must be
    // asked first (and can veto). Enabling has no tabs yet.
    if (!enabled && !(await closePluginTabs(pluginId))) {
      set((s) => ({
        marketErrors: { ...s.marketErrors, [pluginId]: t('有未保存的改动，已取消操作') },
      }));
      return false;
    }
    const res = await bridge.market.setEnabled(pluginId, enabled);
    if (!res.ok && res.error) {
      set((s) => ({ marketErrors: { ...s.marketErrors, [pluginId]: res.error } }));
    }
    await get().loadPlugins();
    return res.ok;
  },

  restoreDefaultPlugin: async (pluginId) => {
    const bridge = getPluginBridge();
    if (!bridge) return { ok: false, error: t('当前环境不支持插件市场') };
    if (pluginId) set((s) => ({ marketErrors: { ...s.marketErrors, [pluginId]: undefined } }));
    try {
      const res = await bridge.market.restoreDefault(pluginId);
      await get().loadPlugins();
      return res;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  setInstallPhase: (pluginId, phase) =>
    set((s) => {
      const phases = { ...s.installPhases };
      if (phase === undefined) delete phases[pluginId];
      else phases[pluginId] = phase;
      return { installPhases: phases };
    }),

  setInstallProgress: (pluginId, progress) =>
    set((s) => {
      const next = { ...s.installProgress };
      if (progress === undefined) delete next[pluginId];
      else next[pluginId] = progress;
      return { installProgress: next };
    }),

  collectPluginContext: async (message) => {
    const bridge = getPluginBridge();
    if (!bridge) return [];
    try {
      const res = await bridge.collectContext(message);
      return res?.sections ?? [];
    } catch {
      return [];
    }
  },

  loadPluginSettings: async (pluginId) => {
    const bridge = getPluginBridge();
    if (!bridge) return {};
    const res = await bridge.getSettings(pluginId);
    return (res?.settings ?? {}) as Record<string, unknown>;
  },

  setPluginSetting: async (pluginId, key, value) => {
    const bridge = getPluginBridge();
    if (!bridge) return false;
    const res = await bridge.setSetting(pluginId, key, value);
    return res?.ok === true;
  },

  executePluginCommand: async (pluginId, name, args) => {
    const bridge = getPluginBridge();
    if (!bridge) return { ok: false, error: 'no plugin bridge' };
    return bridge.executeCommand(pluginId, name, args);
  },

  setPanelStatus: (status) =>
    set((s) => ({
      panelStatuses: { ...s.panelStatuses, [status.pluginId]: status },
    })),
}));
