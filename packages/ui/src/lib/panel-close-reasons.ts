import type { PanelCloseReason } from '@pi/types';

/**
 * Close reasons captured in the renderer since the previous ledger sync.
 * `closeTab` records one before the store changes; the next snapshot carries
 * the map to main so `tab-closed` can report WHY the tab went away.
 */
const pendingCloseReasons = new Map<string, PanelCloseReason>();

export function notePanelCloseReason(tabKey: string, reason: PanelCloseReason | undefined): void {
  if (!reason || reason === 'user') return;
  pendingCloseReasons.set(tabKey, reason);
}

export function drainPanelCloseReasons(): Record<string, PanelCloseReason> | undefined {
  if (pendingCloseReasons.size === 0) return undefined;
  const out: Record<string, PanelCloseReason> = {};
  for (const [key, reason] of pendingCloseReasons) out[key] = reason;
  pendingCloseReasons.clear();
  return out;
}

export function clearPendingPanelCloseReasons(): void {
  pendingCloseReasons.clear();
}

export function clearPendingPanelCloseReason(tabKey: string): void {
  pendingCloseReasons.delete(tabKey);
}
