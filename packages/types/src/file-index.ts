/**
 * File index (workspace file map) settings and status, shared by main and the
 * renderer. The index itself never crosses the IPC boundary — only these
 * summaries do.
 */

export interface FileIndexEmbeddingSettings {
  /** Enables semantic matching on top of keyword matching. */
  enabled: boolean;
  /** Provider name in models.json (e.g. "tokenhub"); empty = not configured. */
  provider: string;
  /** Embedding model id, e.g. "kinfra-text-embedding-0.6b". */
  model: string;
  /** Optional base URL override; empty = resolve from the provider config. */
  baseUrl: string;
}

export interface FileIndexSettings {
  embedding: FileIndexEmbeddingSettings;
}

export type FileIndexState = 'idle' | 'indexing' | 'ready' | 'error';

export interface FileIndexStatus {
  /** Absolute workspace path this status describes; empty = no workspace. */
  workspace: string;
  state: FileIndexState;
  /** Files discovered by the last scan. */
  total: number;
  /** Files with a summary card. */
  indexed: number;
  /** Files still waiting for a card or vector. */
  pending: number;
  /** Files whose stored vector matches the configured model. */
  vectorReady: number;
  /** Configured embedding model, when semantic search is active. */
  embeddingModel?: string;
  error?: string;
  /** Epoch ms of the last completed scan. */
  updatedAt?: number;
}

export interface EmbeddingTestResult {
  ok: boolean;
  model?: string;
  dim?: number;
  latencyMs?: number;
  error?: string;
}
