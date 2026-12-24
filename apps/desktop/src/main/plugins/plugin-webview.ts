import { join } from 'path';
import type { BrowserWindow, WebContents } from 'electron';
import { WebContentsView, shell } from 'electron';
import { panelUrl } from '@pi/types';
import type { BrowserManager } from '@main/browser/browser-manager';
import type {
  LiveSlotHandler,
  LiveSlotRegistry,
  LiveSlotSnapshotLayer,
} from './slots';
import type { PluginRegistry } from './registry';

/**
 * Name of the engine live slot a plugin page can bind with
 * `piSDK.liveSlot(ENGINE_SLOT_NAME, element)`. A plugin holding the `browser`
 * permission gets one such slot PER HOST TAB (`<pluginId>:engine:page:<tabKey>`),
 * bound lazily from the page's attach payload; the slot positions that tab's
 * engine view, not the plugin page itself. Must not collide with any panel id
 * of that plugin.
 */
export const ENGINE_SLOT_NAME = 'page';

/**
 * The secondary engine slot a browser page binds for its own in-page split.
 * It is per host tab like `page`; the right-column split uses two separate
 * host tabs (each with its own `page` slot) instead. Focus (address bar,
 * navigation, agent tools) always stays with the primary.
 */
export const ENGINE_SLOT_B_NAME = 'page-b';

/**
 * The live webContents behind a view, or null once it is gone.
 *
 * Reading `view.webContents` directly is not safe after destruction: Electron
 * (41+) turns the getter into `undefined` at teardown, so the common guard
 * `view.webContents.isDestroyed()` throws a TypeError from inside an event
 * handler — and an async callback that reaches a dead view is exactly where
 * that happens. Every read in this file goes through here instead
 * (electron/electron#50249).
 */
function liveContents(view: WebContentsView): WebContents | null {
  try {
    const wc = view.webContents as WebContents | null | undefined;
    return wc && !wc.isDestroyed() ? wc : null;
  } catch {
    return null;
  }
}

/** Whether a mount report carries open params (a file, a URL, …). */
function hasOpenParams(params: unknown): boolean {
  if (!params || typeof params !== 'object') return false;
  return Object.keys(params as Record<string, unknown>).length > 0;
}

/** The part of a mount/activation report a plugin page needs to restore. */
interface PanelLifecyclePayload {
  panelId?: string;
  tabId?: string;
  params?: unknown;
  sessionId?: string;
  workspaceId?: string;
}

/**
 * Plugin web panels as native views.
 *
 * Every plugin panel — a manifest panel with an `entry` — is a web page. This
 * hosts those pages in a `WebContentsView` instead of an iframe, so
 * a panel gets a real top-level frame: correct IME, working print/alert/download
 * (an iframe sandbox blocks all three), its own renderer process, and no
 * dependence on the shell's DOM.
 *
 * Three consequences, all deliberate:
 *
 *  - **The shell cannot draw over a panel.** Native views sit above ALL DOM.
 *    Popups drawn *inside* a panel are unaffected (that is how genoffice does
 *    its selection popover); only host-level overlays over a panel are lost.
 *  - **Panel bounds are reported, not laid out.** A WebContentsView keeps
 *    exactly the rectangle it is given, so the renderer measures its slot and
 *    reports the rect here. 0×0 means "hide" — leaving a stale view visible
 *    would swallow real mouse clicks.
 *  - **The UI message channel moves.** The page can no longer reach the shell
 *    via `window.parent`; `preload/plugin-view.ts` re-establishes it, and
 *    `plugin-sdk-js.ts` shims `window.parent` so existing plugin code is
 *    unchanged.
 */
export class PluginWebViews {
  private readonly views = new Map<string, WebContentsView>();
  /** Listeners for pointer activity inside a panel view (see onNativeInput). */
  private readonly nativeInputCallbacks: (() => void)[] = [];
  /** Slots we have registered a handler for, so re-registration is cheap. */
  private readonly registered = new Set<string>();
  /**
   * Engine slots this class registered. Their teardown releases the handler
   * but never touches the panel view map — the engine page belongs to the
   * browser manager, not to this class.
   */
  private readonly engineRegistered = new Set<string>();
  /** Engine slots per host tab (`page` / `page-b`), so hiding one pane leaves the other alone. */
  private readonly engineSlotsByTab = new Map<string, Set<string>>();
  /** Engine slot → the engine tab it currently shows (snapshot target). */
  private readonly engineTagBySlot = new Map<string, string>();
  /** Host tab key ↔ the panel slot that hosts its page. */
  private readonly tabByPanelSlot = new Map<string, string>();
  private readonly panelSlotByTab = new Map<string, string>();
  /**
   * Last theme the shell pushed. A view created after that push would
   * otherwise never learn the shell's colours, because the shell only
   * broadcasts on change and on panel mount of the panels IT renders.
   */
  private lastTheme: Record<string, string> | null = null;
  /**
   * Last lifecycle report per slot. `panel.mounted` is replayed after a page
   * reload; both are replayed when a plugin BACKEND restarts — its new process
   * has no idea which tabs exist, and the pages themselves never find out.
   */
  private readonly mounted = new Map<string, PanelLifecyclePayload>();
  private readonly activated = new Map<string, PanelLifecyclePayload>();

  constructor(
    private readonly opts: {
      registry: PluginRegistry;
      liveSlots: LiveSlotRegistry;
      getWindow: () => BrowserWindow | null;
      browserManager?: BrowserManager;
      /** Registry id of the window these views belong to (diagnostics). */
      windowId?: number;
      /** Shell theme from before this window existed — replayed to panel views. */
      initialTheme?: Record<string, string> | null;
    },
  ) {
    this.lastTheme = opts.initialTheme ?? null;
    // Multi-instance panels are not known at boot: their slot ids carry a
    // per-tab instance suffix, so the renderer's first attach is what tells us
    // which view to create. Singleton slots still resolve through this factory
    // too — it is the one place that validates the pane belongs to the plugin.
    opts.liveSlots.setFactory((slotId, meta) => this.createSlot(slotId, meta));
  }

  /**
   * Register a callback for pointer activity inside a plugin panel view.
   * A WebContentsView sits above the shell's DOM; once the pointer moves here
   * the renderer gets no `pointerleave`, so anything it left open (a tooltip)
   * would keep covering the panel. The window forwards this to the shell.
   */
  onNativeInput(cb: () => void): void {
    this.nativeInputCallbacks.push(cb);
  }

  /** Route a `panel.mounted` report to the plugin page's view. The shell owns
   * the panel's open params; the view owns the MessagePort they must travel
   * on. Registered once per process by the window registry, which resolves
   * the sender window first — so two windows mounting the same panel each
   * deliver to their own view.
   */
  handlePanelMounted(msg: {
    pluginId?: string;
    panelId?: string;
    tabId?: string;
    slotId?: string;
    params?: unknown;
    sessionId?: string;
    workspaceId?: string;
  }): { ok: boolean; error?: string } {
    const slotId = msg?.slotId || `${msg?.pluginId}:${msg?.panelId}`;
    const payload = {
      panelId: msg?.panelId,
      tabId: msg?.tabId,
      params: msg?.params,
      sessionId: msg?.sessionId,
      // The shell reports this, rather than main reading it off the window
      // context: React flushes the panel's mount effect before the shell's own
      // "active workspace changed" IPC, so ctx still holds the PREVIOUS
      // workspace at this moment — and that stale value would stick.
      workspaceId: msg?.workspaceId,
    };
    // The map is what a page that reloads (crash recovery, dev reload) is
    // replayed from: the shell only reports on mount, and a reload is not a
    // mount — without it the page comes back believing it serves no workspace,
    // and every scoped panel silently falls back to "everything".
    //
    // Recorded BEFORE the view lookup on purpose. On a brand-new tab the shell
    // raises `panel.mounted` first and attaches the slot second (two effects in
    // declaration order), so the view does not exist yet. Dropping the report
    // there left a freshly opened panel blank until something re-reported it —
    // exactly the first file click after a fresh install. A packaged build runs
    // effects once; dev's StrictMode runs them twice, which masked the race.
    // `did-finish-load` replays this map, so the view created a moment later
    // still learns its params and renders.
    const previous = this.mounted.get(slotId);
    this.mounted.set(slotId, payload);

    const view = this.views.get(slotId);
    const wc = view ? liveContents(view) : null;
    if (!wc) {
      return { ok: true };
    }
    wc.send('pi:plugin:panel-mounted', payload);
    // A tab created empty (the right column's panel picker, a split's blank
    // tab) was mounted with no open params: its page booted against "nothing
    // to show" and only re-reads that on load. The first open that fills it
    // (a file in the editor, a URL in the browser) updates the backend via
    // panel.mounted, but a page that keeps its own copy of the state (the
    // editor's breadcrumb and banner) never sees it and stays on "no file".
    // Reload on that empty → non-empty transition so the page boots against
    // the real params; did-finish-load replays the report just stored above.
    // Later param changes stay incremental (browser navigation, file switching).
    if (previous && !hasOpenParams(previous.params) && hasOpenParams(payload.params)) {
      if (wc.isLoading?.() !== true) {
        try {
          wc.reload?.();
        } catch {
          /* view went away between the lookup and the reload */
        }
      }
    }
    return { ok: true };
  }

  // ── target access for the UI automation runtime ─────────────────────

  /**
   * The live webContents behind a tab key, once the tab's view is mounted.
   *
   * The UI automation service (main/ui-automation) resolves a panel target to
   * this WebContents and drives it through CDP. A tab that was never mounted
   * (hibernated from birth, keepAlive 'never', or restored without rendering)
   * has no view yet; main reports that instead of guessing a target.
   */
  webContentsForTab(tabKey: string): WebContents | null {
    const slotId = this.panelSlotByTab.get(tabKey);
    if (!slotId) return null;
    const view = this.views.get(slotId);
    return view ? liveContents(view) : null;
  }

  hasTab(tabKey: string): boolean {
    return this.webContentsForTab(tabKey) !== null;
  }

  /**
   * Whether the tab's view is currently attached to the window view tree.
   * A mounted-but-hidden view (collapsed column, settings dialog, frozen
   * overlay) is still drivable through its webContents, but the user cannot
   * see the effect — the automation result says so.
   */
  isTabAttached(tabKey: string): boolean {
    const slotId = this.panelSlotByTab.get(tabKey);
    return slotId ? this.attached.has(slotId) : false;
  }

  /**
   * Forward "this tab is now active" to its view. The backend uses it to keep
   * "current document / current page" per conversation correct when several
   * tabs of a multi-instance panel share one backend process.
   */
  handlePanelActivated(msg: {
    pluginId?: string;
    panelId?: string;
    tabId?: string;
    slotId?: string;
    params?: unknown;
    sessionId?: string;
    workspaceId?: string;
  }): { ok: boolean; error?: string } {
    const slotId = msg?.slotId || `${msg?.pluginId}:${msg?.panelId}`;
    const payload = {
      panelId: msg?.panelId,
      tabId: msg?.tabId,
      params: msg?.params,
      sessionId: msg?.sessionId,
      workspaceId: msg?.workspaceId,
    };
    // Recorded before the view lookup for the same reason as the mount report:
    // on a brand-new tab the activation effect can run before the attach
    // effect created the view. A later page load replays it, so the backend
    // still learns which tab the user is looking at.
    this.activated.set(slotId, payload);
    const view = this.views.get(slotId);
    const wc = view ? liveContents(view) : null;
    if (!wc) return { ok: true };
    wc.send('pi:plugin:panel-activated', payload);
    return { ok: true };
  }

  /**
   * Teach a freshly (re)started plugin backend which tabs are already open.
   *
   * Panel pages survive a backend restart untouched — only their port is
   * replaced — so neither the page nor React re-reports anything. Without
   * this replay the new backend believes no tab exists: "the current page",
   * per-tab documents and titles all go blank until the user happens to switch
   * tabs. The reports mirror exactly what the shell sent at mount time.
   */
  replayPluginState(pluginId: string): void {
    const prefix = `${pluginId}:`;
    const slots = [...this.views.keys()].filter((slotId) => slotId.startsWith(prefix));
    for (const slotId of slots) {
      const view = this.views.get(slotId);
      const wc = view ? liveContents(view) : null;
      if (!wc) continue;
      const mounted = this.mounted.get(slotId);
      if (mounted) wc.send('pi:plugin:panel-mounted', mounted);
    }
    for (const slotId of slots) {
      const view = this.views.get(slotId);
      const wc = view ? liveContents(view) : null;
      if (!wc) continue;
      const activated = this.activated.get(slotId);
      if (activated) wc.send('pi:plugin:panel-activated', activated);
    }
  }

  /** Theme tokens are collected by any shell renderer; fan them out to this window's views. */
  applyTheme(tokens: Record<string, string>): void {
    if (!tokens || typeof tokens !== 'object') return;
    this.lastTheme = tokens;
    for (const view of this.views.values()) {
      const wc = liveContents(view);
      if (!wc) continue;
      wc.send('pi:plugin:theme', tokens);
    }
  }

  /** True when `wc` is one of this window's panel views. */
  ownsWebContents(wc: WebContents): boolean {
    for (const view of this.views.values()) {
      if (liveContents(view) === wc) return true;
    }
    return false;
  }

  /**
   * Window is going away: unregister every slot (this registry is per window),
   * detach the views from its contentView and close their pages.
   */
  dispose(): void {
    for (const slotId of [...this.registered]) {
      this.opts.liveSlots.unregister(slotId);
    }
    const win = this.opts.getWindow();
    for (const [slotId, view] of this.views) {
      try {
        win?.contentView.removeChildView(view);
      } catch {
        /* window already gone */
      }
      try {
        liveContents(view)?.close();
      } catch {
        /* already closed */
      }
      this.attached.delete(slotId);
    }
    this.views.clear();
    this.registered.clear();
    this.mounted.clear();
    this.activated.clear();
    this.engineRegistered.clear();
    this.engineSlotsByTab.clear();
    this.engineTagBySlot.clear();
    this.tabByPanelSlot.clear();
    this.panelSlotByTab.clear();
  }

  /**
   * Register a live slot for every plugin web panel, plus the engine slot
   * for plugins holding the `browser` permission. Called at boot and again
   * whenever the plugin set changes (install / enable / disable / uninstall —
   * which is also where stale slots get reconciled away).
   */
  sync(): void {
    // Panel views and engine slots are created LAZILY from the first attach
    // payload: a multi-instance panel's tab key (and therefore its engine
    // slot) is not known until the host tab mounts. `sync` only reconciles
    // slots whose plugin was uninstalled, disabled or broke.
    this.reconcile();
  }

  /**
   * Build the live-slot handler for one panel view from the renderer's attach
   * payload. The slot id alone is opaque (it carries an instance suffix for
   * multi-instance tabs); pluginId/panelId/entry/tabKey come from the shell,
   * and this is where main re-validates that the plugin really contributes
   * that panel and that the entry matches its manifest.
   */
  private createSlot(
    slotId: string,
    meta?: Record<string, unknown>,
  ): LiveSlotHandler | undefined {
    if (meta?.engine === true) return this.createEngineSlot(slotId, meta);

    const pluginId = String(meta?.pluginId ?? '');
    const panelId = String(meta?.panelId ?? '');
    const entry = String(meta?.entry ?? '');
    const tabKey = String(meta?.tabKey ?? slotId);
    if (!pluginId || !panelId || !entry) return undefined;
    const plugin = this.opts.registry.get(pluginId);
    if (
      !plugin ||
      !plugin.enabled ||
      plugin.state === 'incompatible' ||
      plugin.state === 'error'
    ) {
      return undefined;
    }
    const panel = (plugin.manifest.contributes?.panels ?? []).find((p) => p.id === panelId);
    if (!panel || panel.entry !== entry) return undefined;

    this.registered.add(slotId);
    this.tabByPanelSlot.set(slotId, tabKey);
    this.panelSlotByTab.set(tabKey, slotId);
    return {
      attach: () => {
        this.ensureView(slotId, pluginId, panelId, entry, tabKey);
      },
      show: (bounds) => {
        const view = this.ensureView(slotId, pluginId, panelId, entry, tabKey);
        if (!view) return;
        const win = this.opts.getWindow();
        if (!win) return;
        view.setBounds({
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height),
        });
        // addChildView is idempotent-by-replacement: adding an already
        // attached child would reorder it, so track attachment explicitly.
        if (!this.attached.has(slotId)) {
          win.contentView.addChildView(view);
          this.attached.add(slotId);
        }
        // The panel view remounts with its page exactly as it was — no resize
        // inside the page, so its live slot will not re-report and the engine
        // view positioned there stays hidden. Replay THIS tab's engine slots
        // (a split's other pane replays its own when it becomes visible).
        for (const engineId of this.engineSlotsByTab.get(tabKey) ?? []) {
          void this.opts.liveSlots.reshow(engineId);
        }
      },
      hide: () => this.hideSlot(slotId),
      destroy: () => this.destroySlot(slotId),
      snapshot: () => this.snapshotSlot(slotId),
    };
  }

  /**
   * Capture a panel slot as a stack: the panel view itself, then every engine
   * view embedded in its page at its offset. The engine views are siblings of
   * the panel in the window's view tree, not children, so capturing the panel
   * alone would leave a hole where the page is.
   *
   * Returns [] when the slot is not on screen (nothing worth freezing) or the
   * platform returns an empty image; the caller then falls back to hiding.
   */
  private async snapshotSlot(slotId: string): Promise<LiveSlotSnapshotLayer[]> {
    const view = this.views.get(slotId);
    const wc = view ? liveContents(view) : null;
    if (!view || !wc || !this.attached.has(slotId)) return [];
    const panel = view.getBounds();
    if (panel.width <= 0 || panel.height <= 0) return [];

    const panelImage = await wc.capturePage();
    if (panelImage.isEmpty()) return [];
    const layers: LiveSlotSnapshotLayer[] = [
      {
        dataUrl: panelImage.toDataURL(),
        x: 0,
        y: 0,
        width: panel.width,
        height: panel.height,
      },
    ];

    const tabKey = this.tabByPanelSlot.get(slotId);
    for (const engineId of (tabKey && this.engineSlotsByTab.get(tabKey)) || []) {
      const tag = this.engineTagBySlot.get(engineId);
      const engineView = tag ? this.opts.browserManager?.getTabView(tag) : null;
      const engineWc = engineView ? liveContents(engineView) : null;
      if (!engineView || !engineWc) continue;
      const bounds = engineView.getBounds();
      if (bounds.width <= 0 || bounds.height <= 0) continue;
      const image = await engineWc.capturePage();
      if (image.isEmpty()) continue;
      layers.push({
        dataUrl: image.toDataURL(),
        x: bounds.x - panel.x,
        y: bounds.y - panel.y,
        width: bounds.width,
        height: bounds.height,
      });
    }
    return layers;
  }

  /**
   * A plugin page's embedded engine view (`piSDK.liveSlot('page', el)`),
   * scoped to the host tab that reported it.
   *
   * `plugin-webview` owns one handler per tab and engine slot name. Two
   * panels can be on screen at once (right-column split), and each needs its
   * own engine rectangle; the handler therefore translates bounds against the
   * tab's OWN panel view, never "whichever panel is attached first".
   */
  private createEngineSlot(
    slotId: string,
    meta: Record<string, unknown>,
  ): LiveSlotHandler | undefined {
    const bm = this.opts.browserManager;
    if (!bm) return undefined;
    const m = /^([^:]+):engine:(page(?:-b)?):(.+)$/.exec(slotId);
    if (!m) return undefined;
    const [, pluginId, name, encodedTab] = m;
    const tabKey = decodeURIComponent(encodedTab || String(meta.tabKey ?? ''));
    if (!tabKey) return undefined;
    const plugin = this.opts.registry.get(pluginId);
    if (
      !plugin ||
      !plugin.enabled ||
      plugin.state === 'incompatible' ||
      plugin.state === 'error' ||
      !(plugin.manifest.permissions ?? []).includes('browser')
    ) {
      return undefined;
    }
    const panelIds = new Set((plugin.manifest.contributes?.panels ?? []).map((p) => p.id));
    if (panelIds.has(name)) {
      console.warn(
        `[plugin-view] plugin "${pluginId}" has a panel named "${name}" — ` +
          `engine slot not registered (slot ids would collide)`,
      );
      return undefined;
    }

    this.registered.add(slotId);
    this.engineRegistered.add(slotId);
    let slots = this.engineSlotsByTab.get(tabKey);
    if (!slots) {
      slots = new Set();
      this.engineSlotsByTab.set(tabKey, slots);
    }
    slots.add(slotId);

    let lastTag = '';
    let hideSeq = 0;
    return {
      attach: () => {
        // Display only — no CDP. The debugger attaches lazily when an
        // automation command (browser.*) runs, so a human-browsed tab stays
        // fingerprint-free (see BrowserManager.openUrl / the injectHelpers
        // gating on automationActive).
      },
      show: (bounds, tag) => {
        hideSeq++;
        const panelSlot = this.panelSlotByTab.get(tabKey);
        const view = panelSlot ? this.views.get(panelSlot) : undefined;
        if (!view || !panelSlot || !this.attached.has(panelSlot) || !tag) {
          // The hosting panel is gone or this slot has no target: never leave
          // a stale engine rectangle above the UI.
          if (lastTag) bm.hideTab(lastTag);
          lastTag = '';
          this.engineTagBySlot.delete(slotId);
          return;
        }
        if (lastTag && lastTag !== tag) bm.hideTab(lastTag);
        lastTag = tag;
        this.engineTagBySlot.set(slotId, tag);
        const host = view.getBounds();
        bm.showTabTile(tag, {
          x: host.x + bounds.x,
          y: host.y + bounds.y,
          width: bounds.width,
          height: bounds.height,
        });
      },
      hide: () => {
        // A hide arriving right after a show is the panel's display:none
        // report racing its re-show; give the show one tick to win.
        const seq = ++hideSeq;
        setTimeout(() => {
          if (hideSeq !== seq) return;
          if (lastTag) bm.hideTab(lastTag);
          lastTag = '';
          this.engineTagBySlot.delete(slotId);
        }, 60);
      },
      destroy: () => {
        // The host tab this page was embedded in is GONE — not switched away
        // from, closed. Hiding it was not enough: the page kept running behind
        // a zero-sized view, so a video went on playing after its tab (and
        // the panel showing it) had disappeared, with no surface left to
        // pause it. The engine tab is what the user perceives as the tab, so
        // it closes with the host tab — the same thing the plugin does for
        // its own strip (`tabs.close`).
        hideSeq++;
        const tag = lastTag || this.engineTagBySlot.get(slotId) || '';
        lastTag = '';
        this.engineTagBySlot.delete(slotId);
        if (!tag || this.engineTagClaimedBy(tag, slotId)) return;
        try {
          bm.closeTab(tag);
        } catch (err) {
          console.warn(`[plugin-view] closing engine tab ${tag} failed:`, err);
        }
      },
    };
  }

  /**
   * Whether a live slot OTHER than `exceptSlotId` still shows engine view
   * `tag`.
   *
   * A right-column split can put two panes of the same panel on screen, and
   * both may be parked on the same page. Closing one host tab must not close
   * the page underneath the other.
   */
  private engineTagClaimedBy(tag: string, exceptSlotId: string): boolean {
    for (const [slotId, shown] of this.engineTagBySlot) {
      if (slotId !== exceptSlotId && shown === tag) return true;
    }
    return false;
  }

  /**
   * Drop slots whose plugin is gone, hide slots whose plugin is disabled or
   * broken. Runs at the end of every sync — install / uninstall / rollback /
   * enable / disable all funnel through `onExtensionsChanged → sync()`.
   */
  private reconcile(): void {
    const { registry } = this.opts;
    for (const slotId of [...this.registered]) {
      const pluginId = slotId.slice(0, slotId.indexOf(':'));
      const plugin = pluginId ? registry.get(pluginId) : undefined;
      if (!plugin) this.destroyPluginSlots(pluginId);
      else if (!plugin.enabled || plugin.state === 'incompatible' || plugin.state === 'error')
        this.hidePluginSlots(pluginId);
    }
  }

  /** Slots currently present in the window's view tree. */
  private readonly attached = new Set<string>();

  private hideSlot(slotId: string): void {
    const view = this.views.get(slotId);
    if (!view) {
      // No panel view to remove, but the slot going away is still a signal
      // that any engine whose host it was must not linger.
      this.hideOrphanedEngines();
      return;
    }
    const win = this.opts.getWindow();
    if (win && this.attached.has(slotId)) {
      try {
        win.contentView.removeChildView(view);
      } catch {
        /* window or view already gone */
      }
    }
    this.attached.delete(slotId);
    // The panel went away, so any engine view positioned inside its page must
    // go too — a hidden panel with a live engine rectangle would eat clicks.
    // ONLY this tab's engine slots: the split's other pane keeps its page.
    const tabKey = this.tabByPanelSlot.get(slotId);
    if (tabKey) {
      for (const id of this.engineSlotsByTab.get(tabKey) ?? []) {
        this.opts.liveSlots.detach(id);
      }
    }
    this.hideOrphanedEngines();
  }

  /**
   * Hide engine views whose hosting panel is no longer attached.
   *
   * Normally the panel's own `hideSlot` detaches its tab's engines. This is
   * the safety net for the states where that mapping is gone or was never
   * made — e.g. the right column unmounts with a split/hibernated tab — which
   * otherwise leaves a live engine rectangle painting over the chat.
   */
  private hideOrphanedEngines(): void {
    for (const [tabKey, engineIds] of this.engineSlotsByTab) {
      const panelSlot = this.panelSlotByTab.get(tabKey);
      if (panelSlot && this.attached.has(panelSlot)) continue;
      for (const engineId of engineIds) {
        this.opts.liveSlots.detach(engineId);
      }
    }
  }

  /** Hide every panel view — the stale-overlay guard for renderer reloads. */
  hideAll(): void {
    for (const slotId of [...this.attached]) this.hideSlot(slotId);
    this.hideOrphanedEngines();
  }

  /**
   * Hand every surviving panel view of `pluginId` to `wire` — which should
   * push a fresh backend MessagePort (PluginSystem.ensureUiPort).
   *
   * Views are reused across disable/enable and crash restarts: the page never
   * reloads, so its preload never re-requests the port, and without this the
   * panel would keep talking into the dead process's port — every
   * piSDK.request timing out, every backend push silently dropped.
   */
  rewirePluginPorts(pluginId: string, wire: (wc: WebContents) => void): void {
    for (const [slotId, view] of this.views) {
      if (!slotId.startsWith(`${pluginId}:`)) continue;
      const wc = liveContents(view);
      if (!wc) continue;
      wire(wc);
    }
  }

  /** Tear down one panel view entirely. Only ever for a plugin that is GONE
   *  (uninstalled) or a dead webContents being rebuilt — disable keeps views. */
  private destroySlot(slotId: string): void {
    this.hideSlot(slotId);
    const view = this.views.get(slotId);
    const mounted = this.mounted.get(slotId);
    this.views.delete(slotId);
    this.registered.delete(slotId);
    this.mounted.delete(slotId);
    this.activated.delete(slotId);

    // This tab will never come back under the same key: RELEASE its engine
    // slots. Release, not unregister — unregister only hides, which left the
    // embedded page running (and audible) with nothing on screen to stop it.
    // The engine tab closes with the tab that was showing it.
    const tabKey = this.tabByPanelSlot.get(slotId);
    if (tabKey) {
      for (const engineId of [...(this.engineSlotsByTab.get(tabKey) ?? [])]) {
        this.opts.liveSlots.release(engineId);
        this.engineRegistered.delete(engineId);
        this.registered.delete(engineId);
        this.engineTagBySlot.delete(engineId);
      }
      this.engineSlotsByTab.delete(tabKey);
      if (this.panelSlotByTab.get(tabKey) === slotId) this.panelSlotByTab.delete(tabKey);
      this.tabByPanelSlot.delete(slotId);
    }
    // Tell the backend this tab is gone before the page dies, so per-tab
    // state (the viewer's open document, "current file" bookkeeping) is
    // released. The send is queued to the renderer; closing on the next tick
    // gives the preload a chance to forward it onto the panel's port.
    const closedWc = view ? liveContents(view) : null;
    if (closedWc && mounted?.tabId) {
      try {
        closedWc.send('pi:plugin:panel-closed', {
          panelId: mounted.panelId,
          tabId: mounted.tabId,
        });
      } catch {
        /* page already gone */
      }
    }
    setTimeout(() => {
      try {
        if (view) liveContents(view)?.close();
      } catch {
        /* already gone */
      }
    }, 0);
  }

  /**
   * Uninstall cleanup: close every panel view of `pluginId` (its webContents
   * and renderer process go away) and unregister its engine slot handler —
   * which hides the engine view but must NOT close it, since the engine and
   * its persisted session belong to the host, not to the plugin.
   */
  destroyPluginSlots(pluginId: string): void {
    for (const slotId of [...this.registered]) {
      if (!slotId.startsWith(`${pluginId}:`)) continue;
      if (this.engineRegistered.has(slotId)) {
        this.opts.liveSlots.unregister(slotId);
        this.engineRegistered.delete(slotId);
        this.registered.delete(slotId);
        this.engineTagBySlot.delete(slotId);
      } else {
        this.destroySlot(slotId);
      }
    }
  }

  /**
   * Disable / error cleanup: hide everything the plugin has on screen — panel
   * views and engine — but keep views, slots and their pages intact so a
   * re-enable brings them back exactly as they were (藏而不毁).
   */
  hidePluginSlots(pluginId: string): void {
    for (const slotId of [...this.registered]) {
      if (!slotId.startsWith(`${pluginId}:`)) continue;
      this.opts.liveSlots.detach(slotId);
    }
  }

  /**
   * Lazily create the view for a slot, or return the existing one.
   *
   * Created on first attach rather than at boot so that a plugin with many
   * panels costs nothing until a panel is actually shown, and so a panel that
   * is never opened never loads its page.
   */
  private ensureView(
    slotId: string,
    pluginId: string,
    panelId: string,
    entry: string,
    tabKey?: string,
  ): WebContentsView | null {
    const existing = this.views.get(slotId);
    if (existing && liveContents(existing)) return existing;
    if (existing) this.destroySlot(slotId); // dead webContents (crash) → rebuild

    const view = new WebContentsView({
      webPreferences: {
        // Same posture as the shell window (window-manager.ts): the preload
        // needs Node's process.argv to learn its plugin id, and runs with
        // contextIsolation on so the page never sees ipcRenderer directly.
        preload: join(__dirname, '../preload/plugin-view.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        // The preload reads this to know which plugin it is serving — a view is
        // created per panel, so it cannot be baked into the script.
        additionalArguments: [
          `--pi-plugin-id=${pluginId}`,
          `--pi-tab-key=${tabKey ?? ''}`,
        ],
      },
    });
    // Start hidden at 0×0: the renderer reports real bounds in show().
    view.setBounds({ x: 0, y: 0, width: 0, height: 0 });

    // Pointer activity here is invisible to the shell's DOM (separate native
    // view) — tell the window so it can dismiss shell tooltips/menus.
    let lastPointerNote = 0;
    view.webContents.on('input-event', (_event, input) => {
      if (input.type !== 'mouseMove' && input.type !== 'mouseDown') return;
      const now = Date.now();
      if (now - lastPointerNote < 250) return;
      lastPointerNote = now;
      this.nativeInputCallbacks.forEach((cb) => cb());
    });

    // A plugin page must not escape the panel system. `window.open` /
    // target=_blank would pop a child window outside the app's layout, and a
    // top-frame navigation to the wider web would REPLACE the panel page —
    // the panel, its backend channel and its open params gone with it. (The
    // browser engine carries the same two guards for the same reason.)
    // External http(s) links open in the user's browser instead; navigations
    // within the plugin's own origin are its own business (multi-page UIs).
    view.webContents.setWindowOpenHandler(({ url }) => {
      // A child window on the plugin's OWN origin is allowed: that is how a
      // plugin opens a second surface it owns (the slides presenter view's
      // audience window). It is still fenced in — same origin, same injection,
      // same session — and anything else is denied as before.
      try {
        const target = new URL(url);
        if (target.protocol === 'pi-plugin:' && target.host === pluginId) {
          return {
            action: 'allow',
            overrideBrowserWindowOptions: {
              width: 1280,
              height: 720,
              backgroundColor: '#000000',
              autoHideMenuBar: true,
            },
          };
        }
      } catch {
        /* unparseable → fall through to deny */
      }
      if (/^https?:/i.test(url)) {
        void shell.openExternal(url).catch(() => {});
      }
      return { action: 'deny' };
    });
    view.webContents.on('will-navigate', (event, url) => {
      let target: URL | null = null;
      try {
        target = new URL(url);
      } catch {
        /* unparseable → treat as external below */
      }
      if (target && target.protocol === 'pi-plugin:' && target.host === pluginId) return;
      event.preventDefault();
      if (target && /^https?:$/.test(target.protocol)) {
        void shell.openExternal(url).catch(() => {});
      }
    });

    // The pi-plugin:// handler injects __pi_sdk.js into HTML responses, so the
    // page gets the SDK exactly as it did inside an iframe. The panel id on the
    // query string is how the handler learns which panel is loading — a
    // pi-plugin:// request carries no caller identity of its own.
    const url = panelUrl(pluginId, panelId, entry);
    view.webContents.loadURL(url).catch((err) => {
      console.error(`[plugin-view] load failed for ${slotId}:`, err?.message ?? err);
    });

    // Late-created views miss the shell's last theme push, so replay it once
    // the page can receive it. The same goes for the mount report on a RELOAD:
    // the shell only reports when it mounts the slot, so a page that comes
    // back on its own would otherwise never learn its session or workspace.
    view.webContents.on('did-finish-load', () => {
      const wc = liveContents(view);
      if (!wc) return;
      if (this.lastTheme) wc.send('pi:plugin:theme', this.lastTheme);
      const mounted = this.mounted.get(slotId);
      if (mounted) wc.send('pi:plugin:panel-mounted', mounted);
      const activated = this.activated.get(slotId);
      if (activated) wc.send('pi:plugin:panel-activated', activated);
    });

    // A crashed renderer leaves a blank rectangle above the shell; surface it
    // rather than letting it silently swallow clicks. The page is gone, so its
    // engine slot has no live reporter either — hide the plugin's everything.
    // Deferred: this fires while Electron is still retiring the renderer, and
    // detaching native views from inside that callback re-enters Chromium's
    // process-exit path.
    view.webContents.on('render-process-gone', (_e, details) => {
      console.error(`[plugin-view] ${slotId} renderer gone: ${details.reason}`);
      setImmediate(() => {
        try {
          this.hidePluginSlots(pluginId);
          this.hideSlot(slotId);
        } catch (err) {
          console.warn(`[plugin-view] ${slotId} cleanup after renderer crash failed:`, err);
        }
        // Only drop the map entry if it is still THIS dead view: the slot may
        // have been rebuilt in the tick between the crash and this cleanup.
        if (this.views.get(slotId) === view) this.views.delete(slotId);
      });
    });

    // A different-document navigation (incl. reload) tears down the page's
    // live-slot binding: the fresh page re-binds on load and its first bounds
    // report re-positions the engine, but until then the old rect must not
    // linger. Same-document (SPA) navigations keep the page alive — skip them.
    view.webContents.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      // Only THIS tab's engine slot loses its reporter; a split's other pane
      // keeps showing its page.
      for (const id of (tabKey ? this.engineSlotsByTab.get(tabKey) : undefined) ?? []) {
        this.opts.liveSlots.detach(id);
      }
    });

    this.views.set(slotId, view);
    return view;
  }
}
