import type { PanelRegion, PluginInfo } from '@pi/types';
import { panelIdOfTab } from './tab-keys';

/**
 * Which open tabs a plugin owns, and whether its contributed editor can
 * actually open a file — the two questions every "disable / update / remove
 * this plugin" action has to answer before it touches code the user is still
 * editing.
 */

/**
 * Every open tab whose panel is contributed by `pluginId`, across regions.
 *
 * Tab keys encode the owning panel (`plugin:<id>:<panelId>##instance`), which
 * is what lets a host action that replaces or removes a plugin's code first
 * close the views that would lose their buffers.
 */
export function pluginTabKeys(
  openPanelIds: Record<string, string[]>,
  pluginId: string,
): Array<{ region: PanelRegion; key: string }> {
  const prefix = `plugin:${pluginId}:`;
  const out: Array<{ region: PanelRegion; key: string }> = [];
  for (const [region, keys] of Object.entries(openPanelIds)) {
    for (const key of keys ?? []) {
      // The instance suffix is stripped first: `plugin:a:b##1` belongs to
      // `plugin:a:`, while a plugin whose id merely starts the same
      // (`plugin:a2:…`) and host tabs (`host:plugins`) never match.
      if (panelIdOfTab(key).startsWith(prefix)) out.push({ region: region as PanelRegion, key });
    }
  }
  return out;
}

/**
 * A plugin contributes `editors` and can actually open a file: neither parked
 * as incompatible, crashed, nor switched off by the user. A disabled copy does
 * NOT count — files go to the system app and settings offers the one-click
 * restore.
 */
export function hasUsableEditorPlugin(installed: readonly PluginInfo[]): boolean {
  return installed.some(
    (plugin) =>
      (plugin.editors?.length ?? 0) > 0 &&
      plugin.state !== 'disabled' &&
      plugin.state !== 'incompatible' &&
      plugin.state !== 'error',
  );
}
