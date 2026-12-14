import type { ToolResultDetails } from '@pi/types';

/**
 * Keep the display-relevant parts of a tool result's `details` payload.
 *
 * pi's `edit` tool returns `{ diff, patch, firstChangedLine }`; plugin tools
 * may also put their own trees there (notably `card`, which the host already
 * reads separately). Only the diff fields are copied so a result message never
 * carries a whole plugin card tree twice, and unknown payloads are ignored.
 */
export function pickToolResultDetails(details: unknown): ToolResultDetails | undefined {
  if (!details || typeof details !== 'object') return undefined;
  const source = details as Record<string, unknown>;
  const picked: ToolResultDetails = {};
  if (typeof source.diff === 'string' && source.diff) picked.diff = source.diff;
  if (typeof source.patch === 'string' && source.patch) picked.patch = source.patch;
  if (typeof source.firstChangedLine === 'number') {
    picked.firstChangedLine = source.firstChangedLine;
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}
