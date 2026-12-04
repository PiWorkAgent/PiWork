import { ipcMain } from 'electron';
import { assertHostWindow } from './guard.js';
import { resolveAttachmentPath } from '../files/resolve-attachment.js';

/**
 * Resolve a composer attachment to a path the agent can read.
 *
 * Same trust boundary as `pi:fs:importFiles`: the workspace root comes from
 * main's per-window context, never from the renderer. A file with an OS path
 * is referenced in place; pathless bytes (web build, virtual files) are the
 * only ones written into the workspace.
 */
export function registerAttachmentIpc(): void {
  ipcMain.handle('pi:fs:resolveAttachment', async (event, input: unknown) => {
    const ctx = assertHostWindow(event);
    if (!ctx.workspacePath) throw new Error('No active workspace');
    return resolveAttachmentPath(ctx.workspacePath, input);
  });
}
