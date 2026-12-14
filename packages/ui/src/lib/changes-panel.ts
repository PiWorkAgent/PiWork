import { usePanelStore } from '@/stores/panel-store';
import { useUIStore } from '@/stores/ui-store';
import { toast } from '@/stores/toast-store';
import { t } from '@/i18n';

/** The first-party plugin that contributes the 改动 panel (protocol 13). */
const CHANGES_PROVIDER = 'com.pi.editor';

/**
 * Open the 改动 panel, optionally preselecting a file.
 *
 * Review was a host panel (`host:review`) until protocol 13 moved it into the
 * editor plugin: the changes and the code they belong to are one surface, and
 * the host should not own an agent-specific view. The cost of that move is
 * this function's failure branch — a disabled or uninstalled editor plugin
 * has no 改动 panel, so say why instead of opening an empty column.
 */
export function openChangesPanel(params?: { file?: string }): boolean {
  const panels = usePanelStore.getState().panels;
  const panel =
    panels.find(
      (entry) => entry.pluginId === CHANGES_PROVIDER && entry.panelId === 'changes',
    ) ?? panels.find((entry) => entry.source !== 'host' && entry.panelId === 'changes');
  if (!panel) {
    toast(t('「改动」面板由「代码编辑器」插件提供；插件未安装或已停用时不可用。'));
    return false;
  }
  useUIStore.setState({ rightPanelOpen: true });
  usePanelStore.getState().openPanel(panel.id, {
    focus: true,
    ...(params?.file ? { params: { file: params.file } } : {}),
  });
  return true;
}
