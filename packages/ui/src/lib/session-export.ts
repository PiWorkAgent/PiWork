/**
 * Helpers shared by the sidebar's raw session export.
 *
 * The export saves the session's original `.jsonl` file byte-for-byte, not a
 * re-rendered transcript: developers get the same lossless journal pi writes
 * (every branch, model/thinking change, per-call timing and usage), and the
 * repo's diagnostics (`scripts/diagnostics/session-report.mjs`) can read it
 * as-is.
 */

import type { Session } from '@pi/types';

export const SESSION_EXPORT_MIME = 'application/x-ndjson';

/** Replace characters that cannot appear in a file name on any desktop OS. */
function sanitizeFileNamePart(value: string): string {
  return value
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
}

/** Short, stable identifier from the session path (or id) for the file name. */
function sessionShortId(session: Session): string {
  const base = session.id.split(/[\\/]/).pop() ?? '';
  const withoutExt = base.replace(/\.jsonl$/i, '');
  const tail = withoutExt.includes('_') ? withoutExt.split('_').pop() ?? '' : withoutExt;
  return sanitizeFileNamePart(tail).replace(/\s+/g, '-').slice(0, 8);
}

/**
 * `<title>-<short id>.jsonl` — travels well when a user sends the file to a
 * developer, and two sessions with the same title do not collide.
 */
export function sessionExportFileName(session: Session): string {
  const title = sanitizeFileNamePart(session.title || '').slice(0, 60) || 'session';
  const id = sessionShortId(session);
  return id ? `${title}-${id}.jsonl` : `${title}.jsonl`;
}
