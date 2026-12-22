/**
 * Export a conversation from the session list.
 *
 * Saves the original session file (raw JSONL) so developers can analyze the
 * exact journal pi wrote — branches, model/thinking changes and per-call
 * timing included — with the diagnostics tooling in the repo.
 *
 * Desktop gets a native save dialog; web gets a browser download. Failures
 * surface as a toast — an export that silently does nothing reads as a broken
 * menu item.
 */

import type { PiSDKClient } from '@pi/sdk-wrapper';
import type { Session } from '@pi/types';
import { t } from '@/i18n';
import { toast } from '@/stores/toast-store';
import { getDesktopBridge } from '@/lib/window-identity';
import { SESSION_EXPORT_MIME, sessionExportFileName } from './session-export';

/** Ask the desktop shell where to save; null means the user cancelled. */
async function pickDesktopSavePath(fileName: string): Promise<string | null> {
  const invoke = getDesktopBridge()?.invoke;
  if (!invoke) return null;

  let defaultPath = fileName;
  try {
    const dir = await invoke('pi:app:getPath', 'documents');
    if (typeof dir === 'string' && dir) {
      const separator = dir.includes('\\') ? '\\' : '/';
      defaultPath = `${dir.replace(/[\\/]$/, '')}${separator}${fileName}`;
    }
  } catch {
    // Fall back to the bare file name: the dialog still opens somewhere sane.
  }

  const result = (await invoke('pi:dialog:saveFile', {
    title: t('导出会话'),
    defaultPath,
    filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
  })) as { canceled?: boolean; filePath?: string } | null;
  if (!result || result.canceled || !result.filePath) return null;
  return result.filePath;
}

function downloadInBrowser(fileName: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: SESSION_EXPORT_MIME }));
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // Revoking immediately can cancel the download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function saveExport(fileName: string, content: string): Promise<string | null> {
  const invoke = getDesktopBridge()?.invoke;
  if (invoke) {
    const filePath = await pickDesktopSavePath(fileName);
    if (!filePath) return null;
    const result = (await invoke('pi:fs:writeFile', filePath, content)) as
      | { success?: boolean; path?: string }
      | null;
    if (result?.success === false) throw new Error('Failed to write file');
    return result?.path ?? filePath;
  }
  downloadInBrowser(fileName, content);
  return fileName;
}

export async function exportSession(
  sdk: Pick<PiSDKClient, 'session'>,
  session: Session,
): Promise<void> {
  try {
    const content = await sdk.session.exportRaw(session.id);
    const savedPath = await saveExport(sessionExportFileName(session), content);
    if (!savedPath) return; // cancelled in the save dialog
    const invoke = getDesktopBridge()?.invoke;
    toast(invoke ? t('已导出到 {path}', { path: savedPath }) : t('已导出'));
  } catch (err) {
    toast(
      t('导出失败：{message}', {
        message: err instanceof Error ? err.message : String(err),
      }),
      'error',
    );
  }
}
