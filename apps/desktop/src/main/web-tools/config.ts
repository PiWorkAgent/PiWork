/**
 * Configuration for the built-in web tools (`web_search` / `web_fetch`).
 *
 * The tools call the TokenHub Search/Fetch plugin API
 * (https://cloud.tencent.com/document/product/1823/142261), which proxies
 * DeepSeek's original Search/Fetch API. Everything a deployment may want to
 * swap lives here, so replacing the provider is a configuration change:
 *
 *   TOKENHUB_API_KEY       Bearer key for the Search/Fetch plugins. Overrides
 *                          the TokenHub model provider's key.
 *   TOKENHUB_WEB_BASE_URL  API base, default https://tokenhub.tencentmaas.com
 *                          (point it at the .cn mirror or a compatible gateway).
 *
 * With no env key, `resolveWebToolsDeploymentConfig` falls back to the key of
 * the TokenHub model provider the user already configured (the same key can
 * enable the Search/Fetch plugins in the TokenHub console). The key stays in
 * main: it is only ever written to the Authorization header. Without either
 * source the host does not register the tools at all — the model never sees a
 * schema it cannot call.
 *
 * The tunables below are deployment configuration; none of them is a tool
 * parameter the model can set.
 */

export type WebService = 'search' | 'fetch';

export interface WebToolsConfig {
  apiKey: string;
  /** No trailing slash. */
  baseUrl: string;
  search: {
    endpoint: string;
    /** Results per query sent to the API (1–50). */
    count: number;
    /** Most queries one `web_search` call may carry. */
    maxQueries: number;
    timeoutMs: number;
    /** Minimum gap between two search requests from this process. */
    minIntervalMs: number;
    /** Length cap for each summary shown to the model. */
    maxSummaryChars: number;
  };
  fetch: {
    endpoint: string;
    timeoutMs: number;
    /** Length cap for the page body shown to the model. */
    maxContentChars: number;
  };
}

export const WEB_SEARCH_TOOL_NAME = 'web_search';
export const WEB_FETCH_TOOL_NAME = 'web_fetch';

export const DEFAULT_WEB_BASE_URL = 'https://tokenhub.tencentmaas.com';
export const DEFAULT_WEB_SEARCH_ENDPOINT = '/v1/tools/search';
export const DEFAULT_WEB_FETCH_ENDPOINT = '/v1/tools/fetch';

export const WEB_LIMITS = {
  maxSearchCount: 50,
  maxQueryChars: 128,
  maxFetchUrlChars: 8192,
  defaultSearchCount: 5,
  defaultMaxQueries: 3,
  defaultSearchTimeoutMs: 15_000,
  defaultFetchTimeoutMs: 30_000,
  /** The API allows 100 QPS for search; this just stops bursty loops. */
  defaultSearchMinIntervalMs: 200,
  defaultMaxSummaryChars: 800,
  defaultMaxContentChars: 20_000,
} as const;

/** Validate/normalise a configurable base URL; null when it is unusable. */
export function normalizeWebBaseUrl(raw: string | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export interface WebToolsConfigInput {
  apiKey: string;
  baseUrl?: string;
  search?: Partial<WebToolsConfig['search']>;
  fetch?: Partial<WebToolsConfig['fetch']>;
}

/** Build a complete config with defaults; tests/embedders override parts. */
export function createWebToolsConfig(input: WebToolsConfigInput): WebToolsConfig {
  const baseUrl = normalizeWebBaseUrl(input.baseUrl) ?? DEFAULT_WEB_BASE_URL;
  const search = input.search ?? {};
  const fetch = input.fetch ?? {};
  return {
    apiKey: input.apiKey.trim(),
    baseUrl,
    search: {
      endpoint: search.endpoint ?? DEFAULT_WEB_SEARCH_ENDPOINT,
      count: clampInt(search.count, 1, WEB_LIMITS.maxSearchCount, WEB_LIMITS.defaultSearchCount),
      maxQueries: clampInt(search.maxQueries, 1, 10, WEB_LIMITS.defaultMaxQueries),
      timeoutMs: clampInt(search.timeoutMs, 100, 300_000, WEB_LIMITS.defaultSearchTimeoutMs),
      minIntervalMs: clampInt(search.minIntervalMs, 0, 60_000, WEB_LIMITS.defaultSearchMinIntervalMs),
      maxSummaryChars: clampInt(search.maxSummaryChars, 50, 5_000, WEB_LIMITS.defaultMaxSummaryChars),
    },
    fetch: {
      endpoint: fetch.endpoint ?? DEFAULT_WEB_FETCH_ENDPOINT,
      timeoutMs: clampInt(fetch.timeoutMs, 100, 300_000, WEB_LIMITS.defaultFetchTimeoutMs),
      maxContentChars: clampInt(
        fetch.maxContentChars,
        500,
        200_000,
        WEB_LIMITS.defaultMaxContentChars,
      ),
    },
  };
}

function readEnvKey(env: NodeJS.ProcessEnv): string | null {
  const apiKey = (env.TOKENHUB_API_KEY ?? '').trim();
  // A header value cannot carry CR/LF; refuse a mangled key instead of
  // letting fetch fail every call with an opaque error.
  if (!apiKey || /[\r\n]/.test(apiKey)) {
    if (apiKey) console.warn('[web-tools] TOKENHUB_API_KEY contains invalid characters; ignored');
    return null;
  }
  return apiKey;
}

function readEnvBaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const configuredBase = (env.TOKENHUB_WEB_BASE_URL ?? '').trim();
  if (!configuredBase) return undefined;
  const normalized = normalizeWebBaseUrl(configuredBase);
  if (normalized) return normalized;
  console.warn(
    `[web-tools] TOKENHUB_WEB_BASE_URL is not a plain http(s) URL; using ${DEFAULT_WEB_BASE_URL}`,
  );
  return undefined;
}

/**
 * A model provider base URL is OpenAI-compatible (`.../v1`), while the web
 * tool endpoints carry their own `/v1/tools/*` path. Strip the version suffix
 * so the same configured provider can supply the API root.
 */
export function webBaseUrlFromProviderBaseUrl(raw: string | undefined): string | null {
  const normalized = normalizeWebBaseUrl(raw);
  if (!normalized) return null;
  return normalizeWebBaseUrl(normalized.replace(/\/v1$/i, ''));
}

/**
 * Read the deployment configuration from the environment. Returns null when
 * no usable key is present.
 */
export function resolveWebToolsConfig(env: NodeJS.ProcessEnv = process.env): WebToolsConfig | null {
  const apiKey = readEnvKey(env);
  if (!apiKey) return null;
  return createWebToolsConfig({ apiKey, baseUrl: readEnvBaseUrl(env) });
}

export interface ProviderWebCredentialSource {
  provider: string;
  apiKey: string;
  baseUrl?: string;
}

/**
 * Deployment config with the full credential resolution order:
 *
 *   1. `TOKENHUB_API_KEY` from the environment;
 *   2. otherwise the TokenHub model provider already configured in
 *      `models.json` (the key the user enabled the plugins on).
 *
 * `TOKENHUB_WEB_BASE_URL` always wins for the base URL; with a provider key
 * the provider's base URL (minus `/v1`) is the fallback before the default.
 * Returns null when neither source has a usable key, so the tools stay
 * unregistered.
 */
export async function resolveWebToolsDeploymentConfig(options: {
  env?: NodeJS.ProcessEnv;
  resolveProviderCredential?: () => Promise<ProviderWebCredentialSource | null>;
}): Promise<WebToolsConfig | null> {
  const env = options.env ?? process.env;
  const baseUrl = readEnvBaseUrl(env);
  const envKey = readEnvKey(env);
  if (envKey) return createWebToolsConfig({ apiKey: envKey, baseUrl });

  if (!options.resolveProviderCredential) return null;
  let credential: ProviderWebCredentialSource | null = null;
  try {
    credential = await options.resolveProviderCredential();
  } catch {
    credential = null;
  }
  const providerKey = typeof credential?.apiKey === 'string' ? credential.apiKey.trim() : '';
  if (!providerKey || /[\r\n]/.test(providerKey)) return null;
  return createWebToolsConfig({
    apiKey: providerKey,
    baseUrl: baseUrl ?? webBaseUrlFromProviderBaseUrl(credential?.baseUrl) ?? undefined,
  });
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, n));
}
