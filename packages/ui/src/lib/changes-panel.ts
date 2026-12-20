import { usePanelStore } from '@/stores/panel-store';
import { useUIStore } from '@/stores/ui-store';
import { toast } from '@/stores/toast-store';
import { t } from '@/i18n';

/** The first-party plugin that contributes the 变更 panel. */
const CHANGES_PROVIDER = 'com.pi.changes';

/**
 * Open the 变更 panel, optionally preselecting a file.
 *
 * Review was a host panel (`host:review`) until protocol 13 moved it into a
 * plugin, and protocol 15 split it out of the editor into its own: the review
 * surface and the code editor look and behave nothing alike, and the host
 * should not own an agent-specific view. The cost is this function's failure
 * branch — with the plugin disabled or uninstalled there is no 改动 panel, so
 * say why instead of opening an empty column. An editor plugin older than the
 * split still carries a `changes` panel, hence the fallback lookup.
 */
export function openChangesPanel(params?: { file?: string }): boolean {
  const panels = usePanelStore.getState().panels;
  const panel =
    panels.find(
      (entry) => entry.pluginId === CHANGES_PROVIDER && entry.panelId === 'changes',
    ) ?? panels.find((entry) => entry.source !== 'host' && entry.panelId === 'changes');
  if (!panel) {
    toast(t('「变更」面板由「变更」插件提供；插件未安装或已停用时不可用。'));
    return false;
  }
  useUIStore.setState({ rightPanelOpen: true });
  usePanelStore.getState().openPanel(panel.id, {
    focus: true,
    ...(params?.file ? { params: { file: params.file } } : {}),
  });
  return true;
}
