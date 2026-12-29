/**
 * Automatic vision fallback for failed locate/act browser capabilities.
 *
 * Flow (bounded, single pass):
 *   text/selector locate fails (element missing / not actionable)
 *   → capture screenshot + current element snapshot
 *   → ask the configured VLM for a candidate anchor (text / role+name / css)
 *   → validate the candidate against the LIVE DOM (unique, visible, actionable)
 *   → only when the original failure happened *before* any interaction
 *     (missing / not actionable — no side effect could have occurred) retry ONCE
 *   → verify the retry result; on any failure keep the diagnostic text
 *
 * Safety:
 *  - never runs on login / auth / checkout / banking pages, or pages with a
 *    password field (checked live);
 *  - one VLM call per failure, 30s cooldown per tab+url+action+selector;
 *  - URL must be unchanged before/after the VLM call (a navigation invalidates
 *    the screenshot and the suggestion);
 *  - a candidate with multiple visible matches is never clicked;
 *  - password / payment errors are never sent to a VLM;
 *  - all failures fall back to the original error (vision is best-effort).
 */

import type { BrowserManager } from '@main/browser/browser-manager';
import type { VlmAnalyzer } from '@main/browser/vlm-analyzer';

export interface VisionFallbackMeta {
  used: true;
  ms: number;
  validated: boolean;
  selector?: string;
  retried: boolean;
  recovered: boolean;
}

export interface VisionSuggestion {
  selector?: string;
  description?: string;
}

const SENSITIVE_URL =
  /(^|[/_.-])(login|signin|sign-in|signup|register|auth|authorize|passport|sso|oauth|captcha|verify|challenge|checkout|payment|pay|wallet|bank|banking|alipay|paypal|stripe|withdraw|transfer|billing|invoice-pay)([/_.?#-]|$)/i;
const SENSITIVE_HOST = /(bank|alipay|paypal|stripe|wallet|pay\.)/i;
const PASSWORD_ERROR = /密码|password|密码字段/i;
const MISSING_TARGET_ERROR =
  /Element not found|Input element not found|找不到|定位不到|Cannot locate|现在不可操作|现在不可填写|不可操作/;
const EMBEDDED_RESULT_ERROR = /Value did not stick/;

const COOLDOWN_MS = 30_000;
/** tab|url|action|selector → last VLM call time. Bounded set. */
const recentCalls = new Map<string, number>();

/** True when the URL must never be sent for visual analysis. */
export function isSensitiveVisionUrl(url: string): boolean {
  if (!url) return false;
  let host = '';
  let pathname = url;
  try {
    const u = new URL(url);
    host = u.hostname;
    // Hash included: an SPA checkout route lives at #/checkout, not /checkout.
    pathname = u.pathname + u.search + u.hash;
  } catch {
    /* raw string */
  }
  if (host && SENSITIVE_HOST.test(host)) return true;
  return SENSITIVE_URL.test(pathname);
}

/**
 * Extract a candidate anchor from the VLM reply. The prompt asks for strict
 * JSON, but models sometimes wrap it in prose/markdown — so also accept the
 * first `text="…"` / `role=…` selector mentioned in the text. Any candidate
 * returned here is still validated against the live DOM before use.
 */
export function parseVisionSuggestion(raw: string): VisionSuggestion | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  let obj: Record<string, unknown> | null = null;
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      /* not JSON — fall through to prose extraction */
    }
  }
  const asStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const description =
    asStr(obj?.reason) || asStr(obj?.description) || text.slice(0, 500);
  if (obj) {
    const kind = asStr(obj.kind).toLowerCase();
    const value = asStr(obj.value);
    const role = asStr(obj.role).toLowerCase();
    const name = asStr(obj.name);
    if (kind === 'text' && value) {
      return { selector: `text=${JSON.stringify(value)}`, description };
    }
    if (kind === 'role' && role && name && !name.includes('"')) {
      return { selector: `role=${role}[name=${JSON.stringify(name)}]`, description };
    }
    if (kind === 'css' && value) {
      return { selector: value, description };
    }
    const direct = asStr(obj.selector);
    if (direct) return { selector: direct, description };
  }
  const textSel = text.match(/text=(?:"[^"\n]{1,120}"|'[^'\n]{1,120}')/);
  if (textSel) return { selector: textSel[0], description };
  const roleSel = text.match(/role=\w+(?:\[name=(?:"[^"\n]{1,120}"|'[^'\n]{1,120}')\])?/);
  if (roleSel) return { selector: roleSel[0], description };
  return { description };
}

/** Build the in-page probe that counts visible matches and checks actionability. */
function validationExpression(selector: string): string {
  return `(function () {
    var sel = ${JSON.stringify(selector)};
    function vis(el) {
      if (!el || !el.isConnected) return false;
      try {
        var r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        var cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
      } catch (e) { return false; }
    }
    function actionable(el) {
      if (!el) return false;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    var docs = [document];
    for (var di = 0; di < docs.length; di++) {
      try {
        var frames = docs[di].querySelectorAll('iframe, frame');
        for (var fi = 0; fi < frames.length; fi++) {
          try { if (frames[fi].contentDocument) docs.push(frames[fi].contentDocument); } catch (e) {}
        }
      } catch (e) {}
    }
    var list = [];
    try {
      if (sel.indexOf('text=') === 0) {
        var t = sel.slice(5).replace(/^["']|["']$/g, '');
        var interactive = 'a, button, input, select, textarea, label, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [onclick], div, span, p, li, td, h1, h2, h3, h4, h5, h6';
        var exact = [];
        var partial = [];
        docs.forEach(function (d) {
          try {
            d.querySelectorAll(interactive).forEach(function (el) {
              if (!vis(el)) return;
              var tx = (el.textContent || '').trim();
              if (tx === t) exact.push(el);
              else if (tx.indexOf(t) !== -1) partial.push(el);
            });
          } catch (e) {}
        });
        list = exact.length ? exact : partial;
      } else if (sel.indexOf('role=') === 0) {
        var m = sel.match(/^role=(\\w+)(?:\\[name="(.+?)"\\])?$/);
        if (!m) return { count: 0, actionable: false };
        var role = m[1];
        var want = m[2];
        var map = {
          button: 'button, [role="button"], summary',
          link: 'a[href], [role="link"]',
          textbox: 'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]), textarea, [role="textbox"]',
          checkbox: 'input[type="checkbox"], [role="checkbox"]',
          radio: 'input[type="radio"], [role="radio"]',
          combobox: 'select, [role="combobox"]',
          heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
          tab: '[role="tab"]',
          menuitem: '[role="menuitem"]',
          option: 'option, [role="option"]',
          switch: '[role="switch"]',
          searchbox: 'input[type="search"], [role="searchbox"]'
        };
        var q = map[role] || '[role="' + role + '"]';
        docs.forEach(function (d) {
          try {
            d.querySelectorAll(q).forEach(function (el) {
              if (!vis(el)) return;
              if (want) {
                var nm = el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') || (el.textContent || '').trim() || el.getAttribute('placeholder') || '';
                if (nm.indexOf(want) === -1) return;
              }
              list.push(el);
            });
          } catch (e) {}
        });
      } else {
        docs.forEach(function (d) {
          try {
            d.querySelectorAll(sel).forEach(function (el) {
              if (vis(el)) list.push(el);
            });
          } catch (e) {}
        });
      }
    } catch (e) {
      return { count: 0, actionable: false };
    }
    list = list.filter(function (el, i) { return list.indexOf(el) === i; });
    return { count: list.length, actionable: list.length === 1 && actionable(list[0]) };
  })()`;
}

async function pageHasPasswordField(manager: BrowserManager, tabId?: string): Promise<boolean> {
  try {
    const r = await manager.evaluate(
      "(() => { try { return !!document.querySelector('input[type=\"password\"]'); } catch (e) { return false; } })()",
      tabId,
    );
    return r?.result === true;
  } catch {
    return false;
  }
}

/**
 * Wraps a failed browser action with one bounded vision attempt.
 *
 * `retry` runs the SAME action with a validated replacement selector; it is
 * only invoked when the original failure happened before any interaction
 * (missing element / not actionable) — an ambiguous failure (value did not
 * stick, timeouts) never retries, because the action may already have had an
 * effect.
 */
export async function withVisionFallback<
  T extends {
    error?: string;
    recoveredBy?: string;
    visionFallback?: VisionFallbackMeta;
  },
>(
  analyzer: VlmAnalyzer | undefined,
  manager: BrowserManager,
  tabId: string | undefined,
  result: T,
  ctx: { action: string; selector: string; value?: string },
  retry?: (selector: string) => Promise<T>,
): Promise<T> {
  if (!analyzer || !result || !result.error) return result;
  const error = String(result.error);
  if (PASSWORD_ERROR.test(error)) return result;
  if (!MISSING_TARGET_ERROR.test(error)) return result;
  if (EMBEDDED_RESULT_ERROR.test(error)) return result;

  const started = Date.now();
  let url = '';
  try {
    url = String((await manager.getUrl(tabId))?.url ?? '');
  } catch {
    return result;
  }
  if (isSensitiveVisionUrl(url)) return result;
  if (await pageHasPasswordField(manager, tabId)) return result;

  const cooldownKey = `${tabId ?? ''}|${url}|${ctx.action}|${ctx.selector}`;
  const last = recentCalls.get(cooldownKey) ?? 0;
  if (started - last < COOLDOWN_MS) return result;
  if (recentCalls.size > 500) recentCalls.clear();
  recentCalls.set(cooldownKey, started);

  try {
    const shot = await manager.screenshot(undefined, tabId);
    if (!shot?.base64) return result;
    const snapshot = await manager.getSnapshot(tabId).catch(() => '');
    const prompt = [
      `目标：对页面元素 "${ctx.selector}" 执行「${ctx.action}」${ctx.value !== undefined ? `（值：${String(ctx.value).slice(0, 80)}）` : ''}`,
      `文字/选择器定位失败：${error.slice(0, 240)}`,
      snapshot ? `当前页面可交互元素（节选）：\n${snapshot.slice(0, 1800)}` : '',
      '请看截图，只输出一个 JSON 对象（不要 markdown），不超过 120 字：',
      '{"kind":"text|role|css","value":"页面上精确的可见文字（kind=text）或 CSS 选择器（kind=css，须唯一匹配）","role":"button/link/textbox/...（kind=role 时）","name":"role 的可访问名称（kind=role 时）","reason":"简短原因"}',
      '优先 kind=text（页面上的精确可见文字）；其次 kind=role；只有前两者找不到才用 kind=css 且必须唯一匹配。',
    ]
      .filter(Boolean)
      .join('\n');

    const rawHint = await analyzer.analyze(shot.base64, prompt);
    const ms = Date.now() - started;
    console.info(
      '[vision-fallback]',
      JSON.stringify({
        url,
        action: ctx.action,
        selector: ctx.selector.slice(0, 120),
        ms,
        gotHint: Boolean(rawHint),
      }),
    );
    if (!rawHint || !rawHint.trim()) return result;

    // A navigation while the VLM was thinking makes both screenshot and
    // suggestion stale — discard them and keep the original error.
    let urlAfter = '';
    try {
      urlAfter = String((await manager.getUrl(tabId))?.url ?? '');
    } catch {
      return result;
    }
    if (urlAfter !== url) return result;

    const suggestion = parseVisionSuggestion(rawHint);
    const hintText = (suggestion?.description || rawHint).trim().slice(0, 500);
    let validated = false;
    let candidate = '';
    if (suggestion?.selector) {
      const probe = await manager.evaluate(validationExpression(suggestion.selector), tabId);
      const info = probe?.result as { count?: number; actionable?: boolean } | null;
      if (info && info.count === 1 && info.actionable === true) {
        validated = true;
        candidate = suggestion.selector;
      }
    }
    const validationNote = suggestion?.selector
      ? validated
        ? ''
        : '\n（视觉模型给的选择器在当前页面上无法唯一匹配或不可操作，未自动执行。）'
      : '';
    const diagnostic = `${error}\n\n【自动视觉兜底：已截图分析当前画面】\n${hintText}${validationNote}`;

    if (validated && candidate && retry && MISSING_TARGET_ERROR.test(error) && !EMBEDDED_RESULT_ERROR.test(error)) {
      const retried = await retry(candidate);
      const totalMs = Date.now() - started;
      if (!retried?.error) {
        return {
          ...retried,
          recoveredBy: candidate,
          visionFallback: {
            used: true,
            ms: totalMs,
            validated: true,
            selector: candidate,
            retried: true,
            recovered: true,
          },
        };
      }
      return {
        ...result,
        error: `${diagnostic}\n（已按验证过的建议 "${candidate}" 自动重试一次，仍失败：${retried.error}）`,
        visionFallback: {
          used: true,
          ms: totalMs,
          validated: true,
          selector: candidate,
          retried: true,
          recovered: false,
        },
      };
    }
    return {
      ...result,
      error: diagnostic,
      visionFallback: {
        used: true,
        ms,
        validated,
        ...(candidate ? { selector: candidate } : {}),
        retried: false,
        recovered: false,
      },
    };
  } catch {
    /* vision is best-effort; keep the original error */
    return result;
  }
}
