/**
 * Tab keys: the identity of a tab inside `openPanelIds`, and the only place
 * that parses them.
 *
 *   singleton tab   → key === panel entry id (`plugin:com.pi.tasks:items`)
 *   instance tab    → key === `<panel entry id>##<instanceId>`
 *
 * The suffix is what lets one manifest panel have several host tabs (the file
 * viewer, the browser) without inventing panel ids the backend never declared.
 *
 * Kept free of store imports so host-side logic (which tabs belong to a
 * plugin, beforeClose guards) can be tested without a renderer.
 */
export const TAB_INSTANCE_SEP = '##';

/** The panel entry id behind a tab key (singleton keys ARE panel ids). */
export function panelIdOfTab(key: string): string {
  const at = key.indexOf(TAB_INSTANCE_SEP);
  return at === -1 ? key : key.slice(0, at);
}

/** The instance suffix of a multi-instance tab key, or null for a singleton. */
export function instanceIdOfTab(key: string): string | null {
  const at = key.indexOf(TAB_INSTANCE_SEP);
  return at === -1 ? null : key.slice(at + TAB_INSTANCE_SEP.length);
}

export function tabKeyOf(panelId: string, instanceId?: string | null): string {
  return instanceId ? `${panelId}${TAB_INSTANCE_SEP}${instanceId}` : panelId;
}
