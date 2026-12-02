/**
 * Recognizing an anti-bot challenge page without touching the page.
 *
 * Sites behind Cloudflare (producthunt.com, many others) answer a flagged
 * client with a "checking your browser" document that carries
 * `cf-mitigated: challenge`, and sometimes a 403/503 from their edge. The
 * banner the panel shows for such a tab must come from signals the HOST can
 * read natively — response headers and the document title — because running
 * script in the page is exactly what makes these systems suspicious in the
 * first place (see BrowserManager's display/automation split).
 *
 * This file is pure so the classification can be unit-tested without Electron.
 */

export type ChallengeKind = 'cloudflare' | 'cloudflare-block';

/** Header value case-insensitively; Electron hands arrays for repeated headers. */
function headerValue(headers: Readonly<Record<string, string | string[]>>, name: string): string {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  if (!key) return '';
  const value = headers[key];
  const first = Array.isArray(value) ? value[0] : value;
  return String(first ?? '').toLowerCase();
}

/**
 * What the main-frame response says about a challenge.
 * `cf-mitigated: challenge` is Cloudflare's explicit marker; an edge 403/503
 * is what a hard block looks like (a human cannot clear that by clicking —
 * the banner should suggest another route).
 */
export function challengeKindOf(
  statusCode: number,
  headers: Readonly<Record<string, string | string[]>>,
): ChallengeKind | null {
  if (headerValue(headers, 'cf-mitigated') === 'challenge') return 'cloudflare';
  const fromCloudflare = headerValue(headers, 'server') === 'cloudflare';
  if (fromCloudflare && (statusCode === 403 || statusCode === 503)) return 'cloudflare-block';
  return null;
}

/**
 * Titles challenge pages use. This signal only ADDS a banner; the header
 * verdict wins when the two disagree (BrowserManager.syncChallenge), so a
 * normal page whose title merely looks like a challenge cannot downgrade a
 * hard block — and a header-detected challenge is not cleared by a title that
 * happens not to match.
 */
const CHALLENGE_TITLE =
  /^(just a moment|checking your browser|attention required|one more step|verifying you are human|please wait|请稍候|请稍等|正在进行安全验证|安全验证)/i;

export function isChallengeTitle(title: string): boolean {
  return CHALLENGE_TITLE.test(title.trim());
}
