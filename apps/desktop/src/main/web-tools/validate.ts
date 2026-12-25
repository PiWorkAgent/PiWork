/**
 * Request-side validation for the web tools. Pure functions: the model's
 * arguments are checked before any network call, and every message tells the
 * model what to fix (and never echoes unrelated input).
 */

import { WEB_LIMITS } from './config';

/** Unicode code points, which is what the API counts ("Unicode 字符"). */
function charCount(value: string): number {
  return Array.from(value).length;
}

/** Validate the `queries` array of `web_search`; returns trimmed queries. */
export function normalizeSearchQueries(raw: unknown, maxQueries: number): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`web_search: queries 必须是 1..${maxQueries} 项的字符串数组`);
  }
  if (raw.length > maxQueries) {
    throw new Error(`web_search: 一次最多 ${maxQueries} 个查询（收到 ${raw.length} 个）`);
  }
  return raw.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw new Error(`web_search: 第 ${index + 1} 个查询必须是字符串`);
    }
    const query = entry.trim();
    if (!query) throw new Error(`web_search: 第 ${index + 1} 个查询不能为空`);
    if (charCount(query) > WEB_LIMITS.maxQueryChars) {
      throw new Error(`web_search: 查询词超过 ${WEB_LIMITS.maxQueryChars} 个字符`);
    }
    if (/[\u0000-\u001f\u007f]/.test(query)) {
      throw new Error(`web_search: 第 ${index + 1} 个查询包含控制字符`);
    }
    return query;
  });
}

/**
 * Validate the `url` argument of `web_fetch` against the API's rules: an
 * http(s) URL with a host, no embedded credentials, bounded length.
 */
export function validateWebFetchUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('web_fetch: 缺少 url');
  }
  const value = raw.trim();
  if (value.length > WEB_LIMITS.maxFetchUrlChars) {
    throw new Error(`web_fetch: url 超过 ${WEB_LIMITS.maxFetchUrlChars} 个字符`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('web_fetch: url 不是合法的绝对地址');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('web_fetch: 只支持 http 或 https 地址');
  }
  if (!url.hostname) throw new Error('web_fetch: url 缺少主机名');
  if (url.username || url.password) {
    throw new Error('web_fetch: url 不能包含用户名或密码');
  }
  return url.toString();
}
