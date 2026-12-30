/**
 * Borrow the TokenHub key from the model providers the user already
 * configured in pi's `models.json`.
 *
 * The app's credentials live in one place: a TokenHub model provider holds the
 * API key, and the TokenHub console lets that same key enable the Web Search /
 * Web Fetch plugins. Requiring the key a second time as an environment
 * variable would leave the web tools silently absent for exactly the users
 * who have the key configured. This resolver only picks a provider that
 * clearly belongs to TokenHub (by name or by its base URL host), and never
 * logs or persists the key.
 */

export interface ModelProviderSource {
  /** Models with their provider id and base URL (ModelRegistry.getAll()). */
  getAll(): ReadonlyArray<{ provider: string; baseUrl?: string | null }>;
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
}

export interface ProviderWebCredential {
  provider: string;
  apiKey: string;
  baseUrl?: string;
}

const TOKENHUB_HOSTS = new Set(['tokenhub.tencentmaas.com', 'tokenhub.tencentmaas.cn']);

function hostOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isTokenHubProvider(entry: { provider: string; baseUrl?: string | null }): boolean {
  if (/tokenhub/i.test(entry.provider)) return true;
  const host = hostOf(entry.baseUrl ?? undefined);
  return host ? TOKENHUB_HOSTS.has(host) : false;
}

function rank(provider: string): number {
  if (provider === 'TokenHub') return 0;
  if (/^tokenhub$/i.test(provider)) return 1;
  if (/tokenhub/i.test(provider)) return 2;
  return 3;
}

/** First usable TokenHub provider credential, or null when none is configured. */
export async function resolveTokenHubProviderCredential(
  source: ModelProviderSource,
): Promise<ProviderWebCredential | null> {
  const candidates = new Map<string, string | undefined>();
  for (const model of source.getAll()) {
    if (!model || typeof model.provider !== 'string') continue;
    if (!isTokenHubProvider(model)) continue;
    const current = candidates.get(model.provider);
    if (!candidates.has(model.provider) || (!current && model.baseUrl)) {
      candidates.set(model.provider, model.baseUrl ?? current);
    }
  }

  const ordered = [...candidates.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  for (const provider of ordered) {
    const raw = await source.getApiKeyForProvider(provider).catch(() => undefined);
    const apiKey = typeof raw === 'string' ? raw.trim() : '';
    // A bearer header cannot carry CR/LF; skip a mangled value instead of
    // failing every call with an opaque error.
    if (!apiKey || /[\r\n]/.test(apiKey)) continue;
    const baseUrl = candidates.get(provider);
    return { provider, apiKey, ...(baseUrl ? { baseUrl } : {}) };
  }
  return null;
}
