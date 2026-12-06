/**
 * Cloud embedding client — OpenAI-compatible `POST {base}/embeddings`.
 *
 * Used by the workspace file index for semantic matching. TokenHub is the
 * intended provider (Guangzhou: https://tokenhub.tencentmaas.com/v1), but any
 * OpenAI-compatible endpoint works.
 *
 * No dimensions parameter is sent: TokenHub's `kinfra-text-embedding-4b`
 * rejects it with a 400, and both its models have a fixed native dimension.
 *
 * Vectors are L2-normalized here, so cosine similarity is a plain dot product
 * and a provider that forgets to normalize cannot skew the ranking.
 */

export interface EmbeddingEndpoint {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
}

export interface EmbeddingOutput {
  vectors: Float32Array[];
  dim: number;
  tokens: number;
}

const BATCH_SIZE = 32;
const TIMEOUT_MS = 30_000;
const MAX_QUERY_CACHE = 100;
const RETRY_DELAYS_MS = [600, 1_800, 4_000];

export class EmbeddingError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'EmbeddingError';
  }
}

export class EmbeddingModelClient {
  /** Recent query vectors; a chat turn often repeats the same lookup. */
  private readonly queryCache = new Map<string, Float32Array>();

  constructor(private readonly resolve: () => Promise<EmbeddingEndpoint | null>) {}

  /** Send one short text; returns null when embeddings are unavailable. */
  async embedQuery(text: string): Promise<Float32Array | null> {
    const key = text.trim().toLowerCase();
    if (!key) return null;
    const cached = this.queryCache.get(key);
    if (cached) return cached;

    const endpoint = await this.resolve().catch(() => null);
    if (!endpoint) return null;
    try {
      // A search must not wait a minute for a dead endpoint: one short try,
      // then fall back to keyword matching.
      const { vectors } = await this.embed([text], endpoint, { timeoutMs: 5_000, retries: 0 });
      const vector = vectors[0] ?? null;
      if (vector) {
        this.queryCache.set(key, vector);
        if (this.queryCache.size > MAX_QUERY_CACHE) {
          const oldest = this.queryCache.keys().next().value;
          if (oldest !== undefined) this.queryCache.delete(oldest);
        }
      }
      return vector;
    } catch (err) {
      console.warn('[file-index] query embedding failed:', errorMessage(err));
      return null;
    }
  }

  /**
   * Embed documents in batches. Throws on the first batch that cannot be
   * embedded after retries — callers treat semantic search as optional and
   * keep the cards.
   */
  async embed(
    texts: string[],
    endpoint?: EmbeddingEndpoint | null,
    options: { timeoutMs?: number; retries?: number } = {},
  ): Promise<EmbeddingOutput> {
    const resolved = endpoint === undefined ? await this.resolve() : endpoint;
    if (!resolved) throw new EmbeddingError('未配置嵌入模型');

    const vectors: Float32Array[] = [];
    let tokens = 0;
    for (let offset = 0; offset < texts.length; offset += BATCH_SIZE) {
      const batch = texts.slice(offset, offset + BATCH_SIZE);
      const result = await this.request(resolved, batch, options);
      vectors.push(...result.vectors);
      tokens += result.tokens;
    }
    const dim = vectors[0]?.length ?? 0;
    if (dim === 0) throw new EmbeddingError('嵌入接口返回了空向量');
    return { vectors, dim, tokens };
  }

  private async request(
    endpoint: EmbeddingEndpoint,
    input: string[],
    options: { timeoutMs?: number; retries?: number } = {},
  ): Promise<EmbeddingOutput> {
    const url = `${endpoint.baseUrl.replace(/\/+$/, '')}/embeddings`;
    const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    const maxRetries = Math.max(0, Math.min(RETRY_DELAYS_MS.length, options.retries ?? RETRY_DELAYS_MS.length));
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${endpoint.apiKey}`,
          },
          body: JSON.stringify({ model: endpoint.model, input, encoding_format: 'float' }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          const body = (await response.text().catch(() => '')).slice(0, 300);
          const retryable =
            response.status === 408 ||
            response.status === 429 ||
            response.status === 504 ||
            response.status >= 500;
          if (retryable && attempt < maxRetries) {
            await sleep(RETRY_DELAYS_MS[attempt]!);
            continue;
          }
          throw new EmbeddingError(
            `嵌入接口 ${response.status} ${response.statusText}${body ? ` — ${body}` : ''}`,
            response.status,
          );
        }
        const payload = (await response.json()) as {
          data?: Array<{ embedding?: unknown; index?: number }>;
          usage?: { total_tokens?: number };
        };
        const data = Array.isArray(payload.data) ? [...payload.data] : [];
        if (data.length !== input.length) {
          throw new EmbeddingError(`嵌入接口返回 ${data.length} 条向量，期望 ${input.length} 条`);
        }
        data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        const vectors = data.map((item) => {
          if (!Array.isArray(item.embedding)) throw new EmbeddingError('嵌入接口返回的向量格式不正确');
          return normalize(Float32Array.from(item.embedding as number[]));
        });
        return { vectors, dim: vectors[0]?.length ?? 0, tokens: payload.usage?.total_tokens ?? 0 };
      } catch (err) {
        lastError = err;
        const status = err instanceof EmbeddingError ? err.status : undefined;
        const retryable = status === undefined || status === 408 || status === 429 || status === 504 || status >= 500;
        if (!retryable || attempt >= maxRetries) break;
        await sleep(RETRY_DELAYS_MS[attempt]!);
      }
    }
    if (lastError instanceof EmbeddingError) throw lastError;
    throw new EmbeddingError(errorMessage(lastError));
  }
}

function normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vector.length; i += 1) sum += vector[i]! * vector[i]!;
  const norm = Math.sqrt(sum);
  if (norm > 0) {
    for (let i = 0; i < vector.length; i += 1) vector[i] = vector[i]! / norm;
  }
  return vector;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
