/**
 * TokenHub web search / web fetch backend.
 *
 * One direct HTTP request per call, no extra model in the middle. The tool
 * layer only calls `search()` / `fetchPage()`; everything provider-specific —
 * endpoint, auth header, timeout, cancellation, search rate limit, response
 * validation and the error-code table — lives here, so swapping providers is
 * a config change rather than a tool change.
 *
 * Trust boundary: the API key is written only to the Authorization header. It
 * never enters the URL, a tool parameter, an error message, a log line or a
 * result. Provider failures are mapped to short, model-readable messages; the
 * raw response body is never echoed.
 */

import type { WebToolsConfig } from './config';

export type WebFetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type WebToolsErrorKind = 'aborted' | 'timeout' | 'network' | 'http' | 'response';

export class WebToolsError extends Error {
  readonly kind: WebToolsErrorKind;
  /** Provider `error.code`, e.g. 401002; absent for local failures. */
  readonly code?: string;
  readonly httpStatus?: number;
  readonly requestId?: string;
  readonly retryable: boolean;

  constructor(
    message: string,
    info: {
      kind: WebToolsErrorKind;
      code?: string;
      httpStatus?: number;
      requestId?: string;
      retryable?: boolean;
    },
  ) {
    super(message);
    this.name = 'WebToolsError';
    this.kind = info.kind;
    this.code = info.code;
    this.httpStatus = info.httpStatus;
    this.requestId = info.requestId;
    this.retryable = info.retryable === true;
  }
}

export interface WebSearchItem {
  title: string;
  url: string;
  summary: string;
  snippet: string;
  siteName: string | null;
  date: string | null;
  authority: number | null;
  rerankScore: number | null;
}

export interface WebSearchOutput {
  query: string;
  results: WebSearchItem[];
}

export interface WebFetchOutput {
  url: string;
  title: string;
  content: string;
}

export interface WebToolsProviderOptions {
  config: WebToolsConfig;
  /** Test seam; production uses the app's proxy-aware global fetch. */
  fetch?: WebFetchLike;
  /** Test seam for the rate limiter. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** `error.code` → model-readable cause (from the API's documented table). */
const WEB_ERROR_TEXT: Record<string, string> = {
  '400001': '请求不合法，请检查查询词或 URL',
  '401002': 'API Key 无效、已被禁用或鉴权失败，请检查 TOKENHUB_API_KEY 配置',
  '403001': '当前 API Key 没有该插件的访问权限，请检查 Key 的可访问范围',
  '403006': '该插件未开通、已停用或未开启按量计费，请在 TokenHub 控制台开通',
  '404001': '网页正文不可用（URL 无法访问、被站点策略拦截或页面没有可提取的正文）',
  '413001': '请求体过大',
  '429002': '请求过于频繁，请稍后再试',
  '429007': '服务繁忙，请稍后再试',
  '500001': '服务内部错误，请稍后再试',
  '502001': '服务通信异常，请稍后再试',
  '502003': '暂无可用服务，请稍后再试',
  '503001': '服务暂不可用，请稍后再试',
  '504001': '处理超时，请稍后再试',
  '504002': '读取请求超时，请稍后再试',
};

const RETRYABLE_CODES = new Set([
  '429002',
  '429007',
  '500001',
  '502001',
  '502003',
  '503001',
  '504001',
  '504002',
]);

/** Strip the key from anything that might be shown or logged. */
export function scrubSecret(text: string, apiKey: string): string {
  if (!apiKey) return text;
  return text.split(apiKey).join('[REDACTED]');
}

export class WebToolsProvider {
  readonly config: WebToolsConfig;
  private readonly fetchImpl: WebFetchLike;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Earliest timestamp the next search request may be sent at. */
  private nextSearchAt = 0;

  constructor(options: WebToolsProviderOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? abortableSleep;
  }

  async search(query: string, signal?: AbortSignal): Promise<WebSearchOutput> {
    await this.reserveSearchSlot(signal);
    const raw = await this.postJson(
      'search',
      { query, count: this.config.search.count },
      this.config.search.timeoutMs,
      signal,
    );
    return { query, results: parseSearchResponse(raw) };
  }

  async fetchPage(url: string, signal?: AbortSignal): Promise<WebFetchOutput> {
    const raw = await this.postJson(
      'fetch',
      { url },
      this.config.fetch.timeoutMs,
      signal,
    );
    return parseFetchResponse(raw, url);
  }

  /**
   * Book the next search slot. Calls are spaced by `minIntervalMs` (no
   * overlap), so parallel tool calls cannot burst past the provider's QPS.
   */
  private async reserveSearchSlot(signal?: AbortSignal): Promise<void> {
    const interval = this.config.search.minIntervalMs;
    if (signal?.aborted) throw abortedError();
    if (interval <= 0) return;
    const now = this.now();
    const wait = Math.max(0, this.nextSearchAt - now);
    this.nextSearchAt = Math.max(now, this.nextSearchAt) + interval;
    if (wait > 0) await this.sleep(wait, signal);
    if (signal?.aborted) throw abortedError();
  }

  private async postJson(
    service: 'search' | 'fetch',
    body: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const label = service === 'search' ? '网页搜索' : '网页抓取';
    const endpoint =
      service === 'search' ? this.config.search.endpoint : this.config.fetch.endpoint;
    const url = joinUrl(this.config.baseUrl, endpoint);

    if (signal?.aborted) throw abortedError();

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    let response: Response;
    let rawText: string;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        // Never follow redirects: the request carries credentials, and a
        // redirect would send them somewhere else.
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        throw new WebToolsError(
          `${label}服务返回重定向（HTTP ${response.status}），已拒绝跟随。请检查 TOKENHUB_WEB_BASE_URL 配置。`,
          { kind: 'http', httpStatus: response.status, retryable: false },
        );
      }
      rawText = await response.text();
    } catch (err) {
      if (err instanceof WebToolsError) throw err;
      if (signal?.aborted) throw abortedError();
      if (timedOut) throw timeoutError(label, timeoutMs);
      const reason = scrubSecret(err instanceof Error ? err.message : String(err), this.config.apiKey);
      throw new WebToolsError(
        `${label}服务无法连接（${reason || '网络错误'}），请检查网络或配置。`,
        { kind: 'network', retryable: true },
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    let parsed: unknown;
    let parsedOk = true;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = undefined;
      parsedOk = false;
    }

    if (!response.ok) {
      throw httpError(label, response.status, parsedOk ? parsed : undefined);
    }
    if (!parsedOk) {
      throw new WebToolsError(`${label}服务返回了无法解析的响应。`, {
        kind: 'response',
        httpStatus: response.status,
        retryable: false,
      });
    }
    return parsed;
  }
}

function joinUrl(baseUrl: string, endpoint: string): string {
  if (/^https?:\/\//i.test(endpoint)) return endpoint;
  return `${baseUrl.replace(/\/+$/, '')}/${endpoint.replace(/^\/+/, '')}`;
}

function abortedError(): WebToolsError {
  return new WebToolsError('请求已取消。', { kind: 'aborted', retryable: false });
}

function timeoutError(label: string, timeoutMs: number): WebToolsError {
  const duration = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
  return new WebToolsError(`${label}请求超时（${duration}），请稍后再试。`, {
    kind: 'timeout',
    retryable: true,
  });
}

function sanitizeToken(value: string): string | undefined {
  const trimmed = value.trim();
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(trimmed) ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readErrorInfo(parsed: unknown): { code?: string; requestId?: string } {
  if (!isRecord(parsed)) return {};
  const errorObj = isRecord(parsed.error) ? parsed.error : undefined;
  const rawCode = errorObj?.code ?? parsed.code;
  const rawRequestId = parsed.request_id ?? parsed.requestId ?? errorObj?.request_id;
  const code =
    typeof rawCode === 'string' || typeof rawCode === 'number'
      ? sanitizeToken(String(rawCode))
      : undefined;
  const requestId = typeof rawRequestId === 'string' ? sanitizeToken(rawRequestId) : undefined;
  return { ...(code ? { code } : {}), ...(requestId ? { requestId } : {}) };
}

function httpError(label: string, status: number, parsed: unknown): WebToolsError {
  const { code, requestId } = readErrorInfo(parsed);
  const mapped = code ? WEB_ERROR_TEXT[code] : undefined;
  const detail = mapped ?? `服务返回 HTTP ${status}${code ? `（错误码 ${code}）` : ''}`;
  const retryable = status === 429 || status >= 500 || (code ? RETRYABLE_CODES.has(code) : false);
  const suffix = requestId ? `（request_id: ${requestId}）` : '';
  return new WebToolsError(`${label}失败：${detail}${suffix}`, {
    kind: 'http',
    ...(code ? { code } : {}),
    httpStatus: status,
    ...(requestId ? { requestId } : {}),
    retryable,
  });
}

function invalidResponse(message: string): WebToolsError {
  return new WebToolsError(`${message}`, { kind: 'response', retryable: false });
}

function optionalStringField(
  item: Record<string, unknown>,
  field: string,
  index: number,
): string | null | undefined {
  const value = item[field];
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string') {
    throw invalidResponse(`网页搜索返回的第 ${index + 1} 条结果中 ${field} 不是字符串。`);
  }
  return value;
}

function optionalNumberField(
  item: Record<string, unknown>,
  field: string,
  index: number,
): number | null {
  const value = item[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidResponse(`网页搜索返回的第 ${index + 1} 条结果中 ${field} 不是数字。`);
  }
  return value;
}

function parseSearchResponse(raw: unknown): WebSearchItem[] {
  if (!isRecord(raw) || !Array.isArray(raw.results)) {
    throw invalidResponse('网页搜索返回结构不合法（缺少 results 数组）。');
  }
  return raw.results.map((item, index) => {
    if (!isRecord(item)) {
      throw invalidResponse(`网页搜索返回的第 ${index + 1} 条结果格式不合法。`);
    }
    const title = optionalStringField(item, 'title', index);
    const url = optionalStringField(item, 'url', index);
    if (typeof title !== 'string' || typeof url !== 'string' || !url.trim()) {
      throw invalidResponse(`网页搜索返回的第 ${index + 1} 条结果缺少 title 或 url。`);
    }
    const summary = optionalStringField(item, 'summary', index) ?? '';
    const snippet = optionalStringField(item, 'snippet', index) ?? '';
    const siteName = optionalStringField(item, 'site_name', index) ?? null;
    const date = optionalStringField(item, 'date', index) ?? null;
    return {
      title,
      url,
      summary,
      snippet,
      siteName,
      date,
      authority: optionalNumberField(item, 'authority', index),
      rerankScore: optionalNumberField(item, 'rerank_score', index),
    };
  });
}

function parseFetchResponse(raw: unknown, url: string): WebFetchOutput {
  if (!isRecord(raw) || typeof raw.content !== 'string') {
    throw invalidResponse('网页抓取返回结构不合法（缺少 content 文本）。');
  }
  if (!raw.content.trim()) {
    throw new WebToolsError(
      '网页抓取失败：该页面没有可提取的正文（URL 无法访问、被站点策略拦截或内容为空）。',
      { kind: 'response', retryable: false },
    );
  }
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  return { url, title, content: raw.content };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
