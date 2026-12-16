/**
 * The host's logical panel-tab ledger.
 *
 * The renderer owns presentation state (strip order, layout, which native
 * views are mounted) and reports a full snapshot whenever it changes. This
 * ledger keeps the semantic record main needs: which tabs exist, which
 * session/workspace they belong to, focus, plugin-published summary state, a
 * short closed history, and the logical transitions (opened / activated /
 * deactivated / updated / closed) that plugin backends and the agent consume.
 *
 * Deliberately independent of native views: a hibernated tab with no
 * WebContentsView is still open, and closing it must still reach its plugin.
 */

import type {
  PanelCloseReason,
  PanelClosedTab,
  PanelLedgerSync,
  PanelLedgerTab,
  PanelSnapshot,
  PanelSnapshotTab,
  PanelTabState,
  PluginTabClosedInfo,
  PluginTabInfo,
} from '@pi/types';

export interface LedgerTabRecord {
  rowKey: string;
  tabKey: string;
  panelId: string;
  pluginId?: string;
  panelTitle: string;
  tabTitle?: string;
  params?: Record<string, unknown>;
  identity?: string;
  resource?: string;
  region: 'left' | 'right';
  sessionId: string | null;
  global: boolean;
  focused: boolean;
  mounted: boolean;
  workspaceId?: string;
  state?: PanelTabState;
  openedAt: number;
  updatedAt: number;
}

export type TabTransition =
  | { type: 'opened'; tab: LedgerTabRecord }
  | { type: 'activated'; tab: LedgerTabRecord }
  | { type: 'deactivated'; tab: LedgerTabRecord }
  | { type: 'updated'; tab: LedgerTabRecord }
  | { type: 'closed'; info: PluginTabClosedInfo; rowKey: string };

interface WindowLedger {
  windowId: number;
  currentSessionId: string | null;
  columnOpen: boolean;
  workspaceId?: string | null;
  tabs: Map<string, LedgerTabRecord>;
}

interface Tombstone {
  tab: LedgerTabRecord;
  closedAt: number;
  reason: PanelCloseReason;
}

const MAX_SUMMARY_CHARS = 300;
const MAX_FIELDS = 24;
const MAX_FIELD_KEY_CHARS = 64;
const MAX_FIELD_STRING_CHARS = 200;
const MAX_RESOURCE_CHARS = 500;
const MAX_TOMBSTONES = 30;
const TOMBSTONE_TTL_MS = 5 * 60_000;
const MAX_AMBIENT_CHARS = 1500;
const MAX_AMBIENT_TABS = 12;


function normalizeSessionId(sessionId: string | null | undefined): string | null {
  return sessionId && sessionId !== 'default' ? sessionId : null;
}

function normalizeCloseReason(value: unknown): PanelCloseReason | undefined {
  return value === 'user' ||
    value === 'agent' ||
    value === 'window-close' ||
    value === 'session-delete' ||
    value === 'plugin-disabled' ||
    value === 'uninstall'
    ? value
    : undefined;
}

function resourceFromParams(params: Record<string, unknown> | undefined): string | undefined {
  const file = typeof params?.file === 'string' ? params.file : '';
  if (file) return file;
  const url = typeof params?.url === 'string' ? params.url : '';
  return url || undefined;
}

function copyParams(params: unknown): Record<string, unknown> | undefined {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value;
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function rowKeyFor(tab: PanelLedgerTab): string {
  if (tab.global) return `g:${tab.tabKey}`;
  return `s:${normalizeSessionId(tab.sessionId) ?? ''}:${tab.tabKey}`;
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return '';
  }
}

function sanitizeTabState(
  raw: Record<string, unknown>,
  previous?: PanelTabState,
): { state?: PanelTabState; stale?: boolean } {
  const record = (raw.state && typeof raw.state === 'object' && !Array.isArray(raw.state)
    ? (raw.state as Record<string, unknown>)
    : raw) as Record<string, unknown>;

  const incomingRevision =
    typeof record.revision === 'number' && Number.isFinite(record.revision)
      ? Math.floor(record.revision)
      : undefined;
  if (
    incomingRevision !== undefined &&
    typeof previous?.revision === 'number' &&
    incomingRevision <= previous.revision
  ) {
    return { stale: true, state: previous };
  }

  const state: PanelTabState = {};
  if (typeof record.summary === 'string') {
    const summary = record.summary.replace(/\s+/g, ' ').trim();
    if (summary) state.summary = summary.slice(0, MAX_SUMMARY_CHARS);
    else state.summary = '';
  }
  if (record.dirty === true || record.dirty === false) state.dirty = record.dirty;
  if (typeof record.resource === 'string' && record.resource.trim()) {
    state.resource = record.resource.trim().slice(0, MAX_RESOURCE_CHARS);
  }
  if (record.fields && typeof record.fields === 'object' && !Array.isArray(record.fields)) {
    const fields: Record<string, string | number | boolean> = {};
    let kept = 0;
    for (const [rawKey, value] of Object.entries(record.fields as Record<string, unknown>)) {
      if (kept >= MAX_FIELDS) break;
      const key = rawKey.trim().slice(0, MAX_FIELD_KEY_CHARS);
      if (!key) continue;
      if (typeof value === 'string') {
        fields[key] = value.slice(0, MAX_FIELD_STRING_CHARS);
        kept += 1;
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        fields[key] = value;
        kept += 1;
      } else if (typeof value === 'boolean') {
        fields[key] = value;
        kept += 1;
      }
    }
    if (Object.keys(fields).length > 0) state.fields = fields;
  }
  if (state.summary === '') delete state.summary;

  const hasState =
    Object.keys(state).length > 0 ||
    state.summary !== undefined ||
    state.dirty !== undefined ||
    state.resource !== undefined;
  if (!hasState) return { state: undefined };

  state.revision =
    incomingRevision !== undefined
      ? incomingRevision
      : (typeof previous?.revision === 'number' ? previous.revision + 1 : 1);
  state.updatedAt = Date.now();
  return { state };
}

function manifestPanelId(pluginId: string | undefined, panelId: string): string {
  const prefix = pluginId ? `plugin:${pluginId}:` : '';
  if (prefix && panelId.startsWith(prefix)) return panelId.slice(prefix.length);
  return panelId;
}

export function toPluginTabInfo(record: LedgerTabRecord): PluginTabInfo {
  return {
    tabId: record.tabKey,
    panelId: manifestPanelId(record.pluginId, record.panelId),
    ...(record.pluginId ? { pluginId: record.pluginId } : {}),
    title: record.tabTitle ?? record.panelTitle,
    ...(record.resource ?? resourceFromParams(record.params)
      ? { resource: record.resource ?? resourceFromParams(record.params) }
      : {}),
    ...(record.params ? { params: record.params } : {}),
    ...(record.identity ? { identity: record.identity } : {}),
    sessionId: record.sessionId,
    ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
    focused: record.focused,
    mounted: record.mounted,
    openedAt: record.openedAt,
    updatedAt: record.updatedAt,
    ...(record.state ? { state: record.state } : {}),
  };
}

export class PanelTabLedger {
  private readonly windows = new Map<number, WindowLedger>();
  private tombstones: Tombstone[] = [];
  private readonly lastAmbient = new Map<
    string,
    Array<{ key: string; label: string; summary: string; dirty: boolean; focused: boolean; resource: string }>
  >();

  get windowCount(): number {
    return this.windows.size;
  }

  /**
   * Replace one window's ledger with the renderer's latest snapshot and return
   * the transitions that happened between the previous and the new state.
   */
  replaceWindow(windowId: number, sync: PanelLedgerSync): TabTransition[] {
    const previous = this.windows.get(windowId);
    const now = Date.now();
    const nextTabs = new Map<string, LedgerTabRecord>();
    const transitions: TabTransition[] = [];

    const incoming = Array.isArray(sync.tabs) ? sync.tabs : [];

    for (const raw of incoming) {
      if (!raw || typeof raw !== 'object') continue;
      const tab = raw as PanelLedgerTab;
      const tabKey = typeof tab.tabKey === 'string' ? tab.tabKey : '';
      const panelId = typeof tab.panelId === 'string' ? tab.panelId : '';
      if (!tabKey || !panelId) continue;

      const global = tab.global === true;
      const sessionId = global ? null : normalizeSessionId(tab.sessionId);
      const region: 'left' | 'right' = tab.region === 'left' ? 'left' : 'right';
      const rowKey = rowKeyFor({ ...tab, tabKey, panelId, global, sessionId });
      const prev = previous?.tabs.get(rowKey);
      const params = copyParams(tab.params);
      const identity = typeof tab.identity === 'string' ? tab.identity : undefined;
      const resource =
        (typeof tab.resource === 'string' && tab.resource) ||
        resourceFromParams(params) ||
        undefined;

      const record: LedgerTabRecord = {
        rowKey,
        tabKey,
        panelId,
        ...(typeof tab.pluginId === 'string' && tab.pluginId ? { pluginId: tab.pluginId } : {}),
        panelTitle: typeof tab.panelTitle === 'string' && tab.panelTitle ? tab.panelTitle : panelId,
        ...(typeof tab.tabTitle === 'string' && tab.tabTitle ? { tabTitle: tab.tabTitle } : {}),
        ...(params ? { params } : {}),
        ...(identity ? { identity } : {}),
        ...(resource ? { resource } : {}),
        region,
        sessionId,
        global,
        focused: tab.focused === true,
        mounted: tab.mounted === true,
        ...(sync.workspaceId || prev?.workspaceId
          ? { workspaceId: sync.workspaceId ?? prev?.workspaceId ?? undefined }
          : {}),
        ...(prev?.state ? { state: prev.state } : {}),
        openedAt: prev?.openedAt ?? now,
        updatedAt: prev?.updatedAt ?? now,
      };

      if (!prev) {
        record.updatedAt = now;
        transitions.push({ type: 'opened', tab: record });
      } else {
        const semanticChanged =
          prev.panelTitle !== record.panelTitle ||
          prev.tabTitle !== record.tabTitle ||
          prev.resource !== record.resource ||
          prev.identity !== record.identity ||
          prev.panelId !== record.panelId ||
          stableJson(prev.params) !== stableJson(record.params) ||
          prev.region !== record.region ||
          prev.mounted !== record.mounted;
        const focusChanged = prev.focused !== record.focused;
        if (semanticChanged) record.updatedAt = now;
        if (focusChanged) {
          if (record.focused) transitions.push({ type: 'activated', tab: record });
          else transitions.push({ type: 'deactivated', tab: record });
        }
        if (semanticChanged) transitions.push({ type: 'updated', tab: record });
      }
      nextTabs.set(rowKey, record);
    }

    if (previous) {
      const reasons = sync.reasons ?? {};
      for (const [rowKey, prev] of previous.tabs) {
        if (nextTabs.has(rowKey)) continue;
        const reason = normalizeCloseReason(reasons[rowKey] ?? reasons[prev.tabKey]) ?? 'user';
        this.addTombstone(prev, now, reason);
        transitions.push({
          type: 'closed',
          rowKey,
          info: {
            tabId: prev.tabKey,
            panelId: manifestPanelId(prev.pluginId, prev.panelId),
            ...(prev.pluginId ? { pluginId: prev.pluginId } : {}),
            sessionId: prev.sessionId,
            ...(prev.workspaceId ? { workspaceId: prev.workspaceId } : {}),
            closedAt: now,
            reason,
            last: {
              ...(prev.tabTitle ?? prev.panelTitle ? { title: prev.tabTitle ?? prev.panelTitle } : {}),
              ...(prev.resource ? { resource: prev.resource } : {}),
              ...(prev.params ? { params: prev.params } : {}),
              ...(prev.state ? { state: prev.state } : {}),
            },
          },
        });
      }
    }

    this.windows.set(windowId, {
      windowId,
      currentSessionId: normalizeSessionId(sync.currentSessionId),
      columnOpen: sync.columnOpen !== false,
      workspaceId: sync.workspaceId ?? previous?.workspaceId ?? null,
      tabs: nextTabs,
    });
    return transitions;
  }

  /** A window went away: every plugin tab in it is closed with `window-close`. */
  closeWindow(windowId: number): TabTransition[] {
    const previous = this.windows.get(windowId);
    if (!previous) return [];
    const now = Date.now();
    const transitions: TabTransition[] = [];
    for (const [rowKey, tab] of previous.tabs) {
      this.addTombstone(tab, now, 'window-close');
      transitions.push({
        type: 'closed',
        rowKey,
        info: {
          tabId: tab.tabKey,
          panelId: manifestPanelId(tab.pluginId, tab.panelId),
          ...(tab.pluginId ? { pluginId: tab.pluginId } : {}),
          sessionId: tab.sessionId,
          ...(tab.workspaceId ? { workspaceId: tab.workspaceId } : {}),
          closedAt: now,
          reason: 'window-close',
          last: {
            ...(tab.tabTitle ?? tab.panelTitle ? { title: tab.tabTitle ?? tab.panelTitle } : {}),
            ...(tab.resource ? { resource: tab.resource } : {}),
            ...(tab.params ? { params: tab.params } : {}),
            ...(tab.state ? { state: tab.state } : {}),
          },
        },
      });
    }
    this.windows.delete(windowId);
    return transitions;
  }

  private addTombstone(tab: LedgerTabRecord, closedAt: number, reason: PanelCloseReason): void {
    this.pruneTombstones(closedAt);
    this.tombstones.unshift({ tab, closedAt, reason });
    this.tombstones = this.tombstones.slice(0, MAX_TOMBSTONES);
  }

  private pruneTombstones(now: number): void {
    this.tombstones = this.tombstones.filter((entry) => now - entry.closedAt <= TOMBSTONE_TTL_MS);
  }

  private windowForSession(sessionId: string | null | undefined): WindowLedger | undefined {
    const wanted = normalizeSessionId(sessionId);
    const windows = [...this.windows.values()].sort((a, b) => a.windowId - b.windowId);
    const onScreen = windows.find((win) => win.currentSessionId === wanted);
    if (onScreen) return onScreen;
    const stashed = windows.find((win) =>
      [...win.tabs.values()].some((tab) => !tab.global && tab.sessionId === wanted),
    );
    if (stashed) return stashed;
    return undefined;
  }

  /** The right column for one conversation, as the agent sees it. */
  snapshotForSession(
    sessionId: string | null | undefined,
    options: { includeClosed?: boolean } = {},
  ): PanelSnapshot | null {
    const wanted = normalizeSessionId(sessionId);
    const win = this.windowForSession(wanted);
    if (!win) return null;
    const onScreen = win.currentSessionId === wanted;
    const tabs: PanelSnapshotTab[] = [];
    for (const tab of win.tabs.values()) {
      if (tab.region !== 'right') continue;
      if (!tab.global && tab.sessionId !== wanted) continue;
      const focused = onScreen ? tab.focused : tab.global ? false : tab.focused;
      tabs.push({
        key: tab.tabKey,
        panelId: tab.panelId,
        ...(tab.pluginId ? { pluginId: tab.pluginId } : {}),
        panelTitle: tab.panelTitle,
        ...(tab.tabTitle ? { tabTitle: tab.tabTitle } : {}),
        ...(tab.params ? { params: tab.params } : {}),
        ...(tab.identity ? { identity: tab.identity } : {}),
        ...(tab.resource ? { resource: tab.resource } : {}),
        focused,
        mounted: tab.mounted,
        ...(tab.state?.summary ? { stateSummary: tab.state.summary } : {}),
        ...(tab.state?.fields ? { stateFields: tab.state.fields } : {}),
        ...(tab.state?.dirty !== undefined ? { dirty: tab.state.dirty } : {}),
        ...(tab.state?.revision !== undefined ? { stateRevision: tab.state.revision } : {}),
        ...(tab.updatedAt ? { updatedAt: tab.updatedAt } : {}),
      });
    }

    const snapshot: PanelSnapshot = {
      sessionId: wanted,
      onScreen,
      columnOpen: win.columnOpen,
      tabs,
    };
    if (options.includeClosed) {
      const now = Date.now();
      this.pruneTombstones(now);
      snapshot.recentlyClosed = this.tombstones
        .filter(
          (entry) =>
            entry.tab.region === 'right' &&
            (entry.tab.global || entry.tab.sessionId === wanted),
        )
        .map((entry) => this.toClosedTab(entry));
    }
    return snapshot;
  }

  private toClosedTab(entry: Tombstone): PanelClosedTab {
    const tab = entry.tab;
    return {
      key: tab.tabKey,
      panelId: tab.panelId,
      ...(tab.pluginId ? { pluginId: tab.pluginId } : {}),
      panelTitle: tab.panelTitle,
      ...(tab.tabTitle ? { tabTitle: tab.tabTitle } : {}),
      ...(tab.resource ? { resource: tab.resource } : {}),
      closedAt: entry.closedAt,
      reason: entry.reason,
      ...(tab.state ? { lastState: tab.state } : {}),
    };
  }

  /** Open tabs of one plugin, for `tab-sync` and `panel.listTabs`. */
  listTabsForPlugin(pluginId: string): PluginTabInfo[] {
    const out: PluginTabInfo[] = [];
    for (const win of [...this.windows.values()].sort((a, b) => a.windowId - b.windowId)) {
      for (const tab of win.tabs.values()) {
        if (tab.pluginId !== pluginId) continue;
        out.push(toPluginTabInfo(tab));
      }
    }
    return out;
  }

  /** Find one open tab for a session (global tabs match every session). */
  findTab(sessionId: string | null | undefined, tabKey: string): LedgerTabRecord | undefined {
    const wanted = normalizeSessionId(sessionId);
    const win = this.windowForSession(wanted);
    if (win) {
      for (const tab of win.tabs.values()) {
        if (tab.tabKey !== tabKey) continue;
        if (tab.global || tab.sessionId === wanted) return tab;
      }
    }
    for (const candidate of this.windows.values()) {
      for (const tab of candidate.tabs.values()) {
        if (tab.tabKey === tabKey) return tab;
      }
    }
    return undefined;
  }

  /**
   * Publish model-visible summary state for one of the plugin's own tabs.
   * Each update replaces the previous one (last-write-wins per revision).
   */
  setTabState(
    pluginId: string,
    params: Record<string, unknown>,
  ): { ok: boolean; revision?: number; stale?: boolean } {
    const tabId = String(params.tabId ?? '');
    const panelId = typeof params.panelId === 'string' ? params.panelId : '';
    if (!tabId) throw new Error('panel.setState needs a tabId');
    let target: LedgerTabRecord | undefined;
    for (const win of this.windows.values()) {
      for (const tab of win.tabs.values()) {
        if (tab.tabKey !== tabId || tab.pluginId !== pluginId) continue;
        if (panelId && tab.panelId !== panelId && tab.panelId !== `plugin:${pluginId}:${panelId}`) {
          continue;
        }
        target = tab;
        break;
      }
      if (target) break;
    }
    if (!target) {
      throw new Error(`panel.setState: "${tabId}" is not an open tab of "${pluginId}"`);
    }
    const result = sanitizeTabState(params, target.state);
    if (result.stale) {
      return { ok: true, stale: true, revision: target.state?.revision };
    }
    target.state = result.state;
    target.updatedAt = Date.now();
    if (result.state?.resource) target.resource = result.state.resource;
    else if (!resourceFromParams(target.params)) target.resource = undefined;
    return { ok: true, revision: result.state?.revision };
  }

  /**
   * A compact ambient context block, or null when there are no tabs and none
   * were open last time. Because the injected context is ephemeral (not
   * persisted in the session), it is returned on every LLM request while tabs
   * are open — retries and tool-call loops must still see the right column.
   * Comparison is per conversation: the first request after a change also
   * carries a since-last-request delta.
   */
  ambientContextFor(sessionId: string | null | undefined): string | null {
    const wanted = normalizeSessionId(sessionId);
    const win = this.windowForSession(wanted);
    if (!win) return null;
    const snapshot = this.snapshotForSession(wanted);
    if (!snapshot) return null;
    const sessionKey = wanted ?? '__none__';

    const items = snapshot.tabs.map((tab) => {
      const label =
        (tab.tabTitle ?? '').trim() ||
        (() => {
          const file = typeof tab.params?.file === 'string' ? tab.params.file : '';
          if (file) return file.split(/[\\/]/).pop() || file;
          const url = typeof tab.params?.url === 'string' ? tab.params.url : '';
          if (url) return url;
          return tab.panelTitle;
        })();
      return {
        key: tab.key,
        label,
        summary: (tab.stateSummary ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY_CHARS),
        dirty: tab.dirty === true,
        focused: tab.focused,
        resource: tab.resource ?? '',
      };
    });

    const previous = this.lastAmbient.get(sessionKey);
    if (items.length === 0) {
      if (!previous || previous.length === 0) return null;
      this.lastAmbient.set(sessionKey, []);
      return '[当前右栏]\n右栏现在没有打开的标签。';
    }
    const changed = !previous || stableJson(previous) !== stableJson(items);

    const prevByKey = new Map((previous ?? []).map((item) => [item.key, item]));
    const nextByKey = new Map(items.map((item) => [item.key, item]));
    const lines: string[] = ['[当前右栏]'];
    if (!snapshot.columnOpen) lines.push('（右栏当前收起；标签仍然算打开）');
    // Focused tab first, the rest in strip order.
    const ordered = [...items].sort((a, b) => Number(b.focused) - Number(a.focused));
    for (const item of ordered.slice(0, MAX_AMBIENT_TABS)) {
      const resourceText =
        item.resource && item.resource !== item.label ? ` — ${item.resource}` : '';
      const summaryText = item.summary ? `：${item.summary}` : '';
      const dirtyText = item.dirty && !/未保存|unsaved|dirty/i.test(item.summary) ? ' · 未保存' : '';
      lines.push(
        `- ${item.focused ? '[聚焦] ' : ''}${item.label}${resourceText}${summaryText}${dirtyText}`,
      );
    }
    if (items.length > MAX_AMBIENT_TABS) {
      lines.push(`（还有 ${items.length - MAX_AMBIENT_TABS} 个标签，用 panels_list 查看）`);
    }

    if (changed && previous && previous.length > 0) {
      const opened = items.filter((item) => !prevByKey.has(item.key)).map((item) => item.label);
      const closed = previous
        .filter((item) => !nextByKey.has(item.key))
        .map((item) => item.label);
      const changedLabels = items
        .filter((item) => {
          const prev = prevByKey.get(item.key);
          if (!prev) return false;
          return (
            prev.summary !== item.summary ||
            prev.dirty !== item.dirty ||
            prev.label !== item.label ||
            prev.resource !== item.resource
          );
        })
        .map((item) => item.label);
      const parts: string[] = [];
      if (opened.length) parts.push(`+ 打开 ${opened.join('、')}`);
      if (closed.length) parts.push(`- 关闭 ${closed.join('、')}`);
      if (changedLabels.length) parts.push(`~ 状态变化 ${changedLabels.join('、')}`);
      if (parts.length) lines.push(`自上一轮以来：${parts.join('；')}`);
    } else if (changed && previous && previous.length === 0) {
      const opened = items.map((item) => item.label);
      if (opened.length) lines.push(`自上一轮以来：+ 打开 ${opened.join('、')}`);
    }
    lines.push('（精确列表用 panels_list，读取详情用 panels_read）');

    let text = lines.join('\n');
    if (text.length > MAX_AMBIENT_CHARS) {
      text = `${text.slice(0, MAX_AMBIENT_CHARS - 1)}…`;
    }
    this.lastAmbient.set(sessionKey, items);
    return text;
  }

  /** Forget per-session ambient bookkeeping (e.g. after a conversation is deleted). */
  forgetSession(sessionId: string | null | undefined): void {
    this.lastAmbient.delete(normalizeSessionId(sessionId) ?? '__none__');
  }

  /** Test/diagnostic view of all open records. */
  allRecords(): LedgerTabRecord[] {
    const out: LedgerTabRecord[] = [];
    for (const win of this.windows.values()) out.push(...win.tabs.values());
    return out;
  }
}
