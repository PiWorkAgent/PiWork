import type {
  EmbeddingTestResult,
  FileIndexSettings,
  FileIndexStatus,
} from '@pi/types';

/**
 * Workspace file index: the semantic "file map" the agent queries before it
 * reads files.
 *
 * Desktop-only. `workspaceId` is the workspace's absolute path; the main
 * process owns the index and the embedding client, the renderer only reads
 * settings/status and can ask for a rebuild.
 */
export interface FileIndexService {
  getSettings(): Promise<FileIndexSettings>;
  setSettings(settings: Partial<FileIndexSettings>): Promise<FileIndexSettings>;
  /** Aggregate status for the focused workspace, or an empty idle status. */
  status(): Promise<FileIndexStatus>;
  /** Force a full rescan of the focused workspace. */
  reindex(): Promise<FileIndexStatus>;
  /** Send one short text through the configured embedding model. */
  testEmbedding(input: { provider: string; model: string; baseUrl?: string }): Promise<EmbeddingTestResult>;
}
