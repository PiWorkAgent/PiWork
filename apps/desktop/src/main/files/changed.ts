import type { FileChangedEvent } from '@pi/types';
import { windows } from '@main/windows';

/**
 * One bus for "a workspace file changed".
 *
 * Before protocol 11 this was three ad-hoc `windows.broadcast('pi:file:changed')`
 * calls (checkpoint, revert, LSP rename) that only the renderer saw. Editor
 * plugins need the same signal, so every producer goes through here: the
 * renderer keeps its channel, and plugin backends with `workspace.files` get
 * the typed event through the host-event pump.
 */

let sequence = 0;
let pluginSink: ((event: FileChangedEvent) => void) | null = null;

/** Wired once the PluginSystem exists; null disables plugin fan-out. */
export function setFileChangePluginSink(
  sink: ((event: FileChangedEvent) => void) | null,
): void {
  pluginSink = sink;
}

export function publishFileChanged(
  event: Omit<FileChangedEvent, 'seq'>,
): FileChangedEvent {
  const full: FileChangedEvent = { ...event, seq: (sequence += 1) };
  windows.broadcast('pi:file:changed', full);
  if (pluginSink) {
    try {
      pluginSink(full);
    } catch (error) {
      console.warn(
        '[file-changed] plugin fan-out failed:',
        error instanceof Error ? error.message : error,
      );
    }
  }
  return full;
}
