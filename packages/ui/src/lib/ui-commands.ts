import type { QueryClient } from '@tanstack/react-query';
import type { PiSDKClient } from '@pi/sdk-wrapper';
import type {
  Config,
  UiCommand,
  UiCommandResult,
  UiCommandVia,
  UiSessionSummary,
  UiSettingsSection,
  UiStateSnapshot,
  UiWorkspaceSummary,
} from '@pi/types';
import { useUIStore, openFileInWorkspace } from '@/stores/ui-store';
import { usePanelStore, panelIdOfTab } from '@/stores/panel-store';
import { useThemeStore } from '@/stores/theme-store';
import { useLanguageStore } from '@/i18n';
import { usePermissionStore } from '@/stores/permission-store';
import { useToolStore } from '@/stores/tool-store';
import { panelSnapshotFor } from './panel-snapshot';
import { notePanelCloseReason } from './panel-close-reasons';
import { switchWorkspace } from './switch-workspace';
import { activateSession, openNewWindow } from './window-actions';
import { getDesktopWindowId } from './window-context';

/**
 * The renderer half of agent-driven UI control.
 *
 * Main asks a high-level question (“open settings → models”, “switch to this
 * conversation”); this module answers by finding the control a person would
 * use and clicking it with real pointer events. The UI therefore reacts the
 * way it does for a human — the dialog opens, the tab highlights, the theme
 * repaints — instead of a store write happening invisibly behind the screen.
 *
 * When a control genuinely does not exist (a value with no visible widget, a
 * collapsed column with no toggle), the command falls back to the same action
 * the control calls and reports `via: 'state'`. It never pretends a click
 * happened when it did not.
 */

export interface UiCommandContext {
  sdk: PiSDKClient;
  queryClient: QueryClient;
}

// ── timing helpers ──────────────────────────────────────────────────────

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Two frames plus a beat: enough for a dialog/list to finish its first paint. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => setTimeout(resolve, 40);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(done));
    } else {
      done();
    }
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await wait(intervalMs);
  }
  return predicate();
}

// ── element finding / visible input ─────────────────────────────────────

function inNativePane(el: Element): boolean {
  return el.closest('[data-live-slot]') !== null;
}

function elementText(el: Element): string {
  const aria = el.getAttribute('aria-label');
  if (aria && aria.trim()) return aria.trim();
  const html = el as HTMLElement;
  return (html.innerText ?? html.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function isVisible(el: Element): boolean {
  if (inNativePane(el)) return false;
  if (el.getClientRects().length === 0) return false;
  const style = window.getComputedStyle(el);
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse' ||
    Number(style.opacity) === 0
  ) {
    return false;
  }
  if (el.closest('[hidden],[aria-hidden="true"]')) return false;
  const rect = el.getBoundingClientRect();
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < window.innerHeight &&
    rect.left < window.innerWidth
  );
}

const INTERACTIVE_SELECTOR =
  'button,[role="button"],[role="menuitem"],[role="option"],[role="tab"],' +
  '[role="switch"],[role="checkbox"],a[href],label';

function area(el: Element): number {
  const rect = el.getBoundingClientRect();
  return rect.width * rect.height;
}

/** The first visible element matching a selector, and/or the visible text. */
function findElement(selector?: string, text?: string): Element | null {
  if (selector) {
    for (const el of Array.from(document.querySelectorAll(selector))) {
      if (isVisible(el)) return el;
    }
  }
  const needle = (text ?? '').trim().toLowerCase();
  if (!needle) return null;

  const interactive = Array.from(document.querySelectorAll(INTERACTIVE_SELECTOR));
  const leaves = Array.from(document.querySelectorAll('span,div,p')).filter(
    (el) => el.children.length === 0,
  );
  const matches = [...interactive, ...leaves].filter(
    (el) => isVisible(el) && elementText(el).toLowerCase().includes(needle),
  );
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    const ra = a.matches(INTERACTIVE_SELECTOR) ? 0 : 1;
    const rb = b.matches(INTERACTIVE_SELECTOR) ? 0 : 1;
    return ra - rb || area(a) - area(b);
  });
  return matches[0] ?? null;
}

/** A real pointer sequence, so React sees the same events a mouse produces. */
async function clickElement(el: Element): Promise<void> {
  if (inNativePane(el)) throw new Error('目标位于原生面板内，shell 无法点击。');
  el.scrollIntoView({ block: 'center', inline: 'center' });
  await settle();

  const rect = el.getBoundingClientRect();
  const x = Math.round(rect.left + rect.width / 2);
  const y = Math.round(rect.top + rect.height / 2);
  const base: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: x,
    clientY: y,
    button: 0,
    detail: 1,
  };

  (el as HTMLElement).focus?.({ preventScroll: true });
  el.dispatchEvent(
    new PointerEvent('pointerdown', {
      ...base,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      buttons: 1,
    }),
  );
  el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
  el.dispatchEvent(
    new PointerEvent('pointerup', {
      ...base,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      buttons: 0,
    }),
  );
  el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
  el.dispatchEvent(new MouseEvent('click', base));
  await settle();
}

function pressKey(key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean }): void {
  const target = (document.activeElement as HTMLElement | null) ?? document.body;
  const init: KeyboardEventInit = {
    key,
    bubbles: true,
    cancelable: true,
    metaKey: mods.meta === true,
    ctrlKey: mods.ctrl === true,
    shiftKey: mods.shift === true,
    altKey: mods.alt === true,
  };
  target.dispatchEvent(new KeyboardEvent('keydown', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
}

// ── column / surface helpers ────────────────────────────────────────────

type LayoutKind = 'sidebar' | 'center' | 'right' | 'chat-side';

function layoutValue(kind: LayoutKind): boolean {
  const ui = useUIStore.getState();
  switch (kind) {
    case 'sidebar':
      return ui.sidebarOpen;
    case 'center':
      return ui.centerPanelOpen;
    case 'right':
      return ui.rightPanelOpen;
    case 'chat-side':
      return ui.chatRightOfPanels;
  }
}

function setLayoutValue(kind: LayoutKind, value: boolean): void {
  const ui = useUIStore.getState();
  switch (kind) {
    case 'sidebar':
      ui.setSidebarOpen(value);
      return;
    case 'center':
      ui.setCenterPanelOpen(value);
      return;
    case 'right':
      ui.setRightPanelOpen(value);
      return;
    case 'chat-side':
      if (ui.chatRightOfPanels !== value) ui.toggleChatSide();
      return;
  }
}

/** Reveal a column by clicking its title-bar toggle; store action if hidden. */
async function ensureLayout(kind: LayoutKind, open: boolean): Promise<UiCommandVia> {
  if (layoutValue(kind) === open) return 'ui';
  const toggle = findElement(`[data-layout-toggle="${kind}"]`);
  if (toggle) {
    await clickElement(toggle);
    if (await waitFor(() => layoutValue(kind) === open, 1_200)) return 'ui';
  }
  setLayoutValue(kind, open);
  await settle();
  return 'state';
}

// ── state snapshot ──────────────────────────────────────────────────────

async function readState(ctx: UiCommandContext): Promise<UiStateSnapshot> {
  const ui = useUIStore.getState();
  const theme = useThemeStore.getState();
  const language = useLanguageStore.getState().language;

  let workspaces: UiWorkspaceSummary[] = [];
  try {
    workspaces = (await ctx.sdk.workspace.list()).map((w) => ({ id: w.id, name: w.name }));
  } catch {
    /* state.get must still answer when the workspace list is unavailable */
  }

  let sessions: UiSessionSummary[] = [];
  if (ui.activeWorkspaceId) {
    try {
      sessions = (await ctx.sdk.session.list(ui.activeWorkspaceId)).map((s) => ({
        id: s.id,
        title: s.title,
      }));
    } catch {
      /* same: partial state is more useful than an error */
    }
  }

  const activeWorkspace = workspaces.find((w) => w.id === ui.activeWorkspaceId) ?? null;
  const activeSession = sessions.find((s) => s.id === ui.activeSessionId) ?? null;

  let config = ctx.queryClient.getQueryData<Config>(['config']);
  if (!config) {
    try {
      config = await ctx.sdk.config.get();
    } catch {
      config = undefined;
    }
  }

  return {
    windowId: getDesktopWindowId(),
    workspace: activeWorkspace,
    session: activeSession,
    layout: {
      sidebarOpen: ui.sidebarOpen,
      rightPanelOpen: ui.rightPanelOpen,
      centerPanelOpen: ui.centerPanelOpen,
      chatRightOfPanels: ui.chatRightOfPanels,
      compactMode: ui.compactMode,
    },
    settings: { open: ui.settingsOpen, section: ui.settingsSection as UiSettingsSection },
    appearance: {
      theme: theme.theme,
      fontScale: theme.fontScale,
      language,
    },
    permissionMode: usePermissionStore.getState().mode,
    defaultModelId: config?.defaultModelId ?? null,
    panels: panelSnapshotFor(ui.activeSessionId, { columnOpen: ui.rightPanelOpen }),
    workspaces,
    sessions,
  };
}

// ── high-level actions ──────────────────────────────────────────────────

async function openSettings(section?: UiSettingsSection): Promise<UiCommandVia> {
  let via: UiCommandVia = 'ui';
  if (!useUIStore.getState().sidebarOpen) {
    via = mergeVia(via, await ensureLayout('sidebar', true));
  }
  if (!useUIStore.getState().settingsOpen) {
    const button = findElement('[data-testid="settings-rail-button"]');
    if (button) {
      await clickElement(button);
      if (!(await waitFor(() => useUIStore.getState().settingsOpen, 1_500))) {
        useUIStore.getState().openSettings();
        via = 'state';
      }
    } else {
      useUIStore.getState().openSettings();
      via = 'state';
    }
  }
  if (section) {
    if (!(await waitFor(() => useUIStore.getState().settingsOpen, 1_500))) return 'state';
    const tab = findElement(`[data-settings-section="${section}"]`);
    if (tab) {
      await clickElement(tab);
      if (!(await waitFor(() => useUIStore.getState().settingsSection === section, 1_200))) {
        useUIStore.getState().setSettingsSection(section);
        via = 'state';
      }
    } else {
      useUIStore.getState().setSettingsSection(section);
      via = 'state';
    }
  }
  return via;
}

/** Open the left sidebar's Sessions panel through the rail. */
async function showSessionsPanel(): Promise<UiCommandVia> {
  let via: UiCommandVia = 'ui';
  if (!useUIStore.getState().sidebarOpen) {
    via = mergeVia(via, await ensureLayout('sidebar', true));
  }
  const focused = usePanelStore.getState().focusedId.left;
  if (focused === 'host:sessions') return via;
  const railButton = findElement('[data-panel-id="host:sessions"]');
  if (railButton) {
    await clickElement(railButton);
    if (await waitFor(() => usePanelStore.getState().focusedId.left === 'host:sessions', 1_200)) {
      return via;
    }
  }
  usePanelStore.getState().openPanel('host:sessions', { focus: true });
  await settle();
  return 'state';
}

function sessionRow(sessionId: string): Element | null {
  return findElement(`[data-session-id="${cssEscape(sessionId)}"]`);
}

async function createSession(ctx: UiCommandContext): Promise<UiCommandResult> {
  const via = await showSessionsPanel();
  const before = useUIStore.getState().activeSessionId;
  const button = findElement('[data-session-create]');
  if (button) {
    await clickElement(button);
    if (await waitFor(() => useUIStore.getState().activeSessionId !== before, 4_000)) {
      return { ok: true, via, summary: '已新建会话并切换到它。' };
    }
  }
  const workspaceId = useUIStore.getState().activeWorkspaceId;
  if (!workspaceId) return { ok: false, error: '没有活动工作区，无法新建会话。' };
  const created = await ctx.sdk.session.create(workspaceId);
  const session = await ctx.sdk.session.get(created.id);
  ctx.queryClient.setQueryData(['session', created.id], session);
  ctx.queryClient.invalidateQueries({ queryKey: ['sessions'] });
  await activateSession(created.id);
  useUIStore.getState().setActiveWorkspaceAndSession(workspaceId, created.id);
  return { ok: true, via: 'state', summary: '已新建会话并切换到它。' };
}

async function switchToSession(sessionId: string): Promise<UiCommandResult> {
  const via = await showSessionsPanel();
  const row = sessionRow(sessionId);
  if (row) {
    await clickElement(row);
    if (await waitFor(() => useUIStore.getState().activeSessionId === sessionId, 2_500)) {
      return { ok: true, via, summary: '已切换到该会话。' };
    }
  }
  const ok = await activateSession(sessionId);
  if (!ok) return { ok: false, error: '该会话已在另一个窗口打开。' };
  return { ok: true, via: 'state', summary: '已切换到该会话。' };
}

async function switchToWorkspace(
  ctx: UiCommandContext,
  workspaceId: string,
): Promise<UiCommandResult> {
  const trigger = findElement('[data-workspace-trigger]');
  if (trigger) {
    await clickElement(trigger);
    const option = await waitForElement(
      `[data-workspace-id="${cssEscape(workspaceId)}"]`,
      1_500,
    );
    if (option) {
      await clickElement(option);
      if (await waitFor(() => useUIStore.getState().activeWorkspaceId === workspaceId, 4_000)) {
        return { ok: true, via: 'ui', summary: '已切换工作区。' };
      }
    } else {
      // Radix did not render the stable hook (older bundle): fall back to text.
      const byText = findElement(undefined, workspaceId);
      if (byText) {
        await clickElement(byText);
        if (await waitFor(() => useUIStore.getState().activeWorkspaceId === workspaceId, 4_000)) {
          return { ok: true, via: 'ui', summary: '已切换工作区。' };
        }
      }
    }
  }
  await switchWorkspace(ctx.sdk, ctx.queryClient, workspaceId);
  return { ok: true, via: 'state', summary: '已切换工作区。' };
}

async function waitForElement(selector: string, timeoutMs = 1_500): Promise<Element | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const el = findElement(selector);
    if (el) return el;
    await wait(50);
  }
  return findElement(selector);
}

function cssEscape(value: string): string {
  const escape = (window as unknown as { CSS?: { escape?: (v: string) => string } }).CSS?.escape;
  if (escape) return escape(value);
  return value.replace(/["\\]/g, '\\$&');
}

async function openPanel(
  panelId: string,
  options: { params?: Record<string, unknown>; focus?: boolean },
): Promise<UiCommandResult> {
  const store = usePanelStore.getState();
  const entry = store.panels.find((p) => p.id === panelId);
  if (!entry) {
    return { ok: false, error: `没有这个面板：${panelId}` };
  }
  const focus = options.focus !== false;

  // The left column switches panels from its rail; the right column's launcher
  // is the tab strip's `+` picker (there is deliberately no right rail).
  if (entry.region === 'left') {
    const via = await ensureLayout('sidebar', true);
    const railButton = findElement(`[data-panel-id="${cssEscape(panelId)}"]`);
    if (railButton && !options.params) {
      await clickElement(railButton);
      if (await waitFor(() => usePanelStore.getState().focusedId.left === panelId, 1_200)) {
        return { ok: true, via, summary: `已打开「${entry.title}」。` };
      }
    }
    usePanelStore.getState().openPanel(panelId, { focus, params: options.params });
    return { ok: true, via: 'state', summary: `已打开「${entry.title}」。` };
  }

  let via: UiCommandVia = await ensureLayout('right', true);

  // Already open: clicking its tab focuses it, same as a person would.
  const openKey = usePanelStore
    .getState()
    .openPanelIds.right.find((key) => panelIdOfTab(key) === panelId);
  if (openKey && !options.params) {
    const tab = findElement(`[data-panel-tab="${cssEscape(openKey)}"]`);
    if (tab) {
      await clickElement(tab);
      return { ok: true, via, summary: `已聚焦「${entry.title}」。` };
    }
  }

  // Params / no-focus opens cannot ride a picker click; the store is the only
  // carrier and the panel still appears visibly.
  if (options.params || !focus) {
    usePanelStore.getState().openPanel(panelId, { focus, params: options.params });
    await settle();
    return { ok: true, via: 'state', summary: `已打开「${entry.title}」。` };
  }

  const trigger = findElement('[data-panel-picker-trigger="right"]');
  if (trigger) {
    await clickElement(trigger);
    const pick = await waitForElement(`[data-panel-pick="${cssEscape(panelId)}"]`, 1_500);
    if (pick) {
      await clickElement(pick);
      await waitFor(
        () =>
          usePanelStore
            .getState()
            .openPanelIds.right.some((key) => panelIdOfTab(key) === panelId),
        2_000,
      );
      return { ok: true, via, summary: `已打开「${entry.title}」。` };
    }
  }
  usePanelStore.getState().openPanel(panelId, { focus: true });
  await settle();
  return { ok: true, via: 'state', summary: `已打开「${entry.title}」。` };
}

async function closePanel(options: { panelId?: string; tabKey?: string }): Promise<UiCommandResult> {
  const store = usePanelStore.getState();
  let region: 'left' | 'right' | null = null;
  let keys: string[] = [];

  if (options.tabKey) {
    for (const candidate of ['right', 'left'] as const) {
      if (store.openPanelIds[candidate].includes(options.tabKey)) {
        region = candidate;
        keys = [options.tabKey];
        break;
      }
    }
  } else if (options.panelId) {
    const entry = store.panels.find((p) => p.id === options.panelId);
    if (entry) {
      region = entry.region;
      // No tab named: close every tab of that panel (capability semantics).
      keys = store.openPanelIds[entry.region].filter(
        (candidate) => panelIdOfTab(candidate) === options.panelId,
      );
    }
  }

  if (!region || keys.length === 0) return { ok: false, error: '没有找到要关闭的标签。' };
  let clicked = 0;
  for (const key of keys) {
    // The agent is closing this tab: carry that as the close reason even when
    // the visible close button is what performs the state change.
    notePanelCloseReason(key, 'agent');
    const clickTarget = findElement(`[data-panel-tab-close="${cssEscape(key)}"]`);
    if (clickTarget) {
      // Active tabs keep their close button visible; for the rest the store is
      // the reliable path (the button only appears on hover).
      await clickElement(clickTarget);
      clicked += 1;
    } else {
      await usePanelStore.getState().requestCloseTab(region, key, { reason: 'agent' });
    }
  }
  return {
    ok: true,
    via: clicked > 0 ? 'ui' : 'state',
    summary: keys.length > 1 ? `已关闭 ${keys.length} 个标签。` : '已关闭该标签。',
  };
}

async function focusPanel(tabKey: string): Promise<UiCommandResult> {
  const store = usePanelStore.getState();
  const region = store.openPanelIds.right.includes(tabKey)
    ? 'right'
    : store.openPanelIds.left.includes(tabKey)
      ? 'left'
      : null;
  if (!region) return { ok: false, error: '该标签没有打开。' };
  const tab = findElement(`[data-panel-tab="${cssEscape(tabKey)}"]`);
  if (tab) {
    await clickElement(tab);
    return { ok: true, via: 'ui', summary: '已聚焦该标签。' };
  }
  usePanelStore.getState().setFocused(region, tabKey);
  return { ok: true, via: 'state', summary: '已聚焦该标签。' };
}

async function splitPanel(tabKey: string): Promise<UiCommandResult> {
  const store = usePanelStore.getState();
  if (!store.openPanelIds.right.includes(tabKey)) {
    return { ok: false, error: '只有右栏的标签可以拆分。' };
  }
  const split = findElement(`[data-panel-tab-split="${cssEscape(tabKey)}"]`);
  if (split) {
    await clickElement(split);
    return { ok: true, via: 'ui', summary: '已拆分该标签。' };
  }
  store.splitTab('right', tabKey);
  return { ok: true, via: 'state', summary: '已拆分该标签。' };
}

function mergeVia(a: UiCommandVia, b: UiCommandVia): UiCommandVia {
  return a === 'state' || b === 'state' ? 'state' : a === 'main' || b === 'main' ? 'main' : 'ui';
}

// ── executor ────────────────────────────────────────────────────────────

export async function executeUiCommand(
  command: UiCommand,
  ctx: UiCommandContext,
): Promise<UiCommandResult> {
  switch (command.action) {
    case 'state.get':
      return { ok: true, via: 'main', state: await readState(ctx) };

    case 'layout.set': {
      const results: UiCommandVia[] = [];
      const layout = useUIStore.getState();
      if (command.sidebarOpen !== undefined) {
        results.push(await ensureLayout('sidebar', command.sidebarOpen));
      }
      if (command.centerPanelOpen !== undefined) {
        results.push(await ensureLayout('center', command.centerPanelOpen));
      }
      if (command.rightPanelOpen !== undefined) {
        results.push(await ensureLayout('right', command.rightPanelOpen));
      }
      if (command.chatRightOfPanels !== undefined) {
        results.push(await ensureLayout('chat-side', command.chatRightOfPanels));
      }
      if (command.leftPanelWidth !== undefined) {
        layout.setLeftPanelWidth(Math.max(180, Math.min(600, command.leftPanelWidth)));
        results.push('state');
      }
      if (command.rightPanelWidth !== undefined) {
        layout.setRightPanelWidth(Math.max(320, Math.min(1_400, command.rightPanelWidth)));
        results.push('state');
      }
      if (command.compactMode !== undefined) {
        layout.setCompactMode(command.compactMode);
        results.push('state');
      }
      await settle();
      return {
        ok: true,
        via: results.includes('state') ? 'state' : 'ui',
        summary: '已调整布局。',
      };
    }

    case 'settings.open': {
      const via = await openSettings(command.section);
      return { ok: true, via, summary: '已打开设置。' };
    }

    case 'settings.close': {
      // Escape is what a person presses; the dialog's close button also works,
      // but it is localised and the key is the stable affordance.
      pressKey('Escape', {});
      if (!(await waitFor(() => !useUIStore.getState().settingsOpen, 800))) {
        useUIStore.getState().setSettingsOpen(false);
        return { ok: true, via: 'state', summary: '已关闭设置。' };
      }
      return { ok: true, via: 'ui', summary: '已关闭设置。' };
    }

    case 'settings.set': {
      let via: UiCommandVia = 'state';
      if (command.theme) useThemeStore.getState().setTheme(command.theme);
      if (command.fontScale !== undefined) {
        useThemeStore.getState().setFontScale(Math.max(0.8, Math.min(1.6, command.fontScale)));
      }
      if (command.language) {
        useLanguageStore.getState().setLanguage(command.language as 'zh' | 'en');
      }
      if (command.permissionMode) {
        usePermissionStore.getState().setMode(command.permissionMode);
      }
      if (command.defaultModelId || command.defaultThinkLevel) {
        const patch: Partial<Config> = {};
        if (command.defaultModelId) patch.defaultModelId = command.defaultModelId;
        if (command.defaultThinkLevel) {
          patch.defaultThinkLevel = command.defaultThinkLevel as Config['defaultThinkLevel'];
        }
        await ctx.sdk.config.update(patch);
        ctx.queryClient.invalidateQueries({ queryKey: ['config'] });
      }
      if (command.tool) {
        useToolStore.getState().setEnabled(command.tool.name, command.tool.enabled);
      }
      if (command.skill) {
        const ui = useUIStore.getState();
        const disabled = ui.disabledSkills.includes(command.skill.id);
        if (command.skill.enabled === disabled) ui.toggleSkillEnabled(command.skill.id);
      }
      await settle();
      return { ok: true, via, summary: '已更新设置。' };
    }

    case 'workspace.list': {
      const workspaces = await ctx.sdk.workspace.list();
      return {
        ok: true,
        via: 'state',
        summary: `共 ${workspaces.length} 个工作区。`,
        state: await readState(ctx),
      };
    }

    case 'workspace.switch':
      return switchToWorkspace(ctx, command.workspaceId);

    case 'workspace.create': {
      const path = command.path.trim();
      if (!path) return { ok: false, error: '缺少工作区路径。' };
      const name = path.split(/[/\\]/).filter(Boolean).pop() ?? path;
      try {
        const workspace = await ctx.sdk.workspace.create(name, path);
        ctx.queryClient.setQueryData<unknown[]>(['workspaces'], (old) =>
          Array.isArray(old) ? [workspace, ...old] : [workspace],
        );
        ctx.queryClient.invalidateQueries({ queryKey: ['workspaces'] });
        await switchWorkspace(ctx.sdk, ctx.queryClient, workspace.id);
        return { ok: true, via: 'state', summary: `已创建工作区「${workspace.name}」并切换。` };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    case 'session.list': {
      const workspaceId = useUIStore.getState().activeWorkspaceId;
      if (!workspaceId) return { ok: false, error: '没有活动工作区。' };
      const sessions = await ctx.sdk.session.list(workspaceId);
      return {
        ok: true,
        via: 'state',
        summary: `共 ${sessions.length} 个会话。`,
        state: await readState(ctx),
      };
    }

    case 'session.create':
      return createSession(ctx);

    case 'session.switch':
      return switchToSession(command.sessionId);

    case 'session.rename': {
      try {
        await ctx.sdk.session.updateTitle(command.sessionId, command.title);
        ctx.queryClient.invalidateQueries({ queryKey: ['sessions'] });
        return { ok: true, via: 'state', summary: `已重命名为「${command.title}」。` };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    case 'session.clear': {
      try {
        await ctx.sdk.session.clear(command.sessionId);
        ctx.queryClient.invalidateQueries({ queryKey: ['session', command.sessionId] });
        ctx.queryClient.invalidateQueries({ queryKey: ['sessions'] });
        return { ok: true, via: 'state', summary: '已清空该会话的消息。' };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    case 'session.delete': {
      try {
        await ctx.sdk.session.delete(command.sessionId);
        ctx.queryClient.invalidateQueries({ queryKey: ['sessions'] });
        if (useUIStore.getState().activeSessionId === command.sessionId) {
          useUIStore.getState().setActiveSession(null);
        }
        return { ok: true, via: 'state', summary: '已删除该会话。' };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    case 'panel.open':
      return openPanel(command.panelId, { params: command.params, focus: command.focus });

    case 'panel.close':
      return closePanel({ panelId: command.panelId, tabKey: command.tabKey });

    case 'panel.focus':
      return focusPanel(command.tabKey);

    case 'panel.split':
      return splitPanel(command.tabKey);

    case 'file.open': {
      await openFileInWorkspace(command.path);
      return { ok: true, via: 'state', summary: `已打开「${command.path}」。` };
    }

    case 'window.new': {
      openNewWindow();
      return { ok: true, via: 'main', summary: '已新建窗口。' };
    }

    default: {
      const exhaustive: never = command;
      return { ok: false, error: `未知命令：${JSON.stringify(exhaustive)}` };
    }
  }
}

// ── bridge installation ─────────────────────────────────────────────────

interface ShellBridge {
  on?: (channel: string, cb: (payload: unknown) => void) => void;
  removeListener?: (channel: string, cb: (payload: unknown) => void) => void;
  invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>;
}

/**
 * Subscribe the shell renderer to UI commands from main. Returns an
 * unsubscribe function; call it from the effect cleanup.
 */
export function installUiCommandBridge(ctx: UiCommandContext): () => void {
  const api = (window as unknown as { electronAPI?: ShellBridge }).electronAPI;
  if (!api?.on || !api.invoke) return () => undefined;
  const invoke = api.invoke;

  const handler = (payload: unknown): void => {
    const p = payload as { requestId?: string; command?: UiCommand } | undefined;
    if (!p?.requestId || !p.command) return;
    void executeUiCommand(p.command, ctx)
      .catch((err): UiCommandResult => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }))
      .then((result) => {
        void invoke('pi:ui:command-reply', { requestId: p.requestId, result }).catch(
          () => undefined,
        );
      });
  };

  api.on('pi:ui:command', handler);
  // A cheap diagnostic hook: the agent's window probe and the devtools can
  // tell whether this renderer is listening, without reaching into preload.
  document.documentElement.dataset.uiCommandBridge = '1';
  return () => {
    api.removeListener?.('pi:ui:command', handler);
    delete document.documentElement.dataset.uiCommandBridge;
  };
}
