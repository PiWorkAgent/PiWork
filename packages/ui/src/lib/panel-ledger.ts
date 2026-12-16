import type { PanelLedgerSync, PanelLedgerTab } from '@pi/types';
import { panelIdOfTab, usePanelStore } from '@/stores/panel-store';

/**
 * Flatten the renderer's panel store into the full ledger snapshot main keeps.
 *
 * The snapshot covers the current conversation AND the stashed conversations
 * (session-scoped tabs the store kept when the user switched away), so a
 * session switch is not mistaken for closing every tab and a background
 * conversation still has its right column.
 */

const MAX_PARAM_CHARS = 400;
const MAX_PARAM_KEYS = 12;

function visibleParams(
  params: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!params) return undefined;
  const out: Record<string, unknown> = {};
  let kept = 0;
  for (const [key, value] of Object.entries(params)) {
    if (kept >= MAX_PARAM_KEYS) break;
    if (typeof value === 'string') {
      out[key] = value.length > MAX_PARAM_CHARS ? `${value.slice(0, MAX_PARAM_CHARS)}…` : value;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else {
      continue;
    }
    kept += 1;
  }
  return kept > 0 ? out : undefined;
}

function normalizeSessionId(sessionId: string | null | undefined): string | null {
  return sessionId && sessionId !== 'default' ? sessionId : null;
}

export { drainPanelCloseReasons, notePanelCloseReason } from './panel-close-reasons';

export function buildPanelLedgerSync(options: {
  columnOpen: boolean;
  workspaceId?: string | null;
}): PanelLedgerSync {
  const state = usePanelStore.getState();
  const byId = new Map(state.panels.map((panel) => [panel.id, panel]));
  const tabs: PanelLedgerTab[] = [];
  const seen = new Set<string>();

  const push = (
    key: string,
    region: 'left' | 'right',
    focused: boolean,
    source: {
      sessionId: string | null;
      global: boolean;
      params?: Record<string, unknown>;
      title?: string;
      identity?: string;
    },
  ) => {
    const panelId = panelIdOfTab(key);
    const entry = byId.get(panelId);
    const rowKey = source.global ? `g:${key}` : `s:${source.sessionId ?? ''}:${key}`;
    if (seen.has(rowKey)) return;
    seen.add(rowKey);
    const params = visibleParams(source.params);
    const resource =
      (typeof params?.file === 'string' && params.file) ||
      (typeof params?.url === 'string' && params.url) ||
      undefined;
    const tab: PanelLedgerTab = {
      tabKey: key,
      panelId,
      ...(entry?.pluginId ? { pluginId: entry.pluginId } : {}),
      panelTitle: entry?.title ?? panelId,
      ...(source.title ? { tabTitle: source.title } : {}),
      ...(params ? { params } : {}),
      ...(source.identity ? { identity: source.identity } : {}),
      ...(resource ? { resource } : {}),
      region,
      sessionId: source.sessionId,
      global: source.global,
      focused,
      mounted: state.mountedIds.includes(key),
    };
    tabs.push(tab);
  };

  const currentSession = normalizeSessionId(state.currentSessionId);
  for (const region of ['left', 'right'] as const) {
    for (const key of state.openPanelIds[region]) {
      const panelId = panelIdOfTab(key);
      const entry = byId.get(panelId);
      const global = entry?.scope !== 'session';
      push(key, region, state.focusedId[region] === key, {
        sessionId: global ? null : currentSession,
        global,
        params: state.params[key],
        title: state.tabTitles[key],
        identity: state.tabIdentity[key],
      });
    }
  }

  for (const [rawSessionId, stash] of Object.entries(state.sessionPanels)) {
    const sessionId = normalizeSessionId(rawSessionId);
    // The current conversation's live openPanelIds are authoritative; its
    // stored stash is only the snapshot from the last time it was left.
    if (sessionId === currentSession) continue;
    for (const key of stash.selected ?? []) {
      const panelId = panelIdOfTab(key);
      const entry = byId.get(panelId);
      if (!entry || entry.scope !== 'session') continue;
      const region: 'left' | 'right' = entry.region === 'left' ? 'left' : 'right';
      push(key, region, stash.focused === key, {
        sessionId,
        global: false,
        params: stash.params?.[key] ?? state.params[key],
        title: stash.titles?.[key] ?? state.tabTitles[key],
        identity: stash.identities?.[key] ?? state.tabIdentity[key],
      });
    }
  }

  return {
    currentSessionId: currentSession,
    columnOpen: options.columnOpen,
    ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
    tabs,
  };
}
