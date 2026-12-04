import type { PanelSnapshot, PanelSnapshotTab } from '@pi/types';
import { panelIdOfTab, usePanelStore } from '@/stores/panel-store';

/**
 * The right column of one conversation, flattened into a snapshot the agent
 * can read.
 *
 * The panel store is the only place that has the COMPLETE picture: plugin
 * backends learn a tab only when it mounts or is activated, so a hibernated
 * tab is invisible to them. That is why this lives in the shell instead of
 * being assembled from the plugins.
 *
 * `sessionId` is the conversation the tool call belongs to, which is not
 * necessarily the one on screen. When they differ, the conversation's
 * session-scoped tabs come from the stash `enterSession` left behind; global
 * tabs (the left-column arrangement) never move.
 */

/** Params are rendered verbatim, so cap every string before it reaches a model. */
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

/**
 * Build the snapshot for `sessionId`.
 *
 * `columnOpen` comes from the UI store; the caller passes it in so this module
 * depends on the panel store alone (the web build and the tests can use it
 * without a window).
 */
export function panelSnapshotFor(
  sessionId: string | null | undefined,
  options: { columnOpen: boolean },
): PanelSnapshot {
  const state = usePanelStore.getState();
  const wanted = normalizeSessionId(sessionId);
  const onScreen = wanted === null || wanted === state.currentSessionId;
  const stash = wanted ? state.sessionPanels[wanted] : undefined;
  const byId = new Map(state.panels.map((panel) => [panel.id, panel]));

  // The current conversation has both scopes in `openPanelIds`; a conversation
  // that is stashed away kept only its session-scoped tabs, so its list is
  // "the globals still open now + its own stash".
  const keys: string[] = [];
  if (onScreen) {
    keys.push(...state.openPanelIds.right);
  } else {
    for (const key of state.openPanelIds.right) {
      const panel = byId.get(panelIdOfTab(key));
      if (panel?.scope !== 'session') keys.push(key);
    }
    if (stash) keys.push(...stash.selected);
  }

  const focused = onScreen ? state.focusedId.right : (stash?.focused ?? null);
  const tabs: PanelSnapshotTab[] = keys.map((key) => {
    const panelId = panelIdOfTab(key);
    const entry = byId.get(panelId);
    const params = visibleParams(
      onScreen ? state.params[key] : (stash?.params?.[key] ?? state.params[key]),
    );
    const tabTitle = onScreen
      ? state.tabTitles[key]
      : (stash?.titles?.[key] ?? state.tabTitles[key]);
    return {
      key,
      panelId,
      ...(entry?.pluginId ? { pluginId: entry.pluginId } : {}),
      panelTitle: entry?.title ?? panelId,
      ...(tabTitle ? { tabTitle } : {}),
      ...(params ? { params } : {}),
      focused: key === focused,
    };
  });

  return {
    sessionId: wanted,
    onScreen,
    columnOpen: options.columnOpen,
    tabs,
  };
}
