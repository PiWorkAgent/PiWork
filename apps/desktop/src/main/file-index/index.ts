/**
 * Workspace file map — the index the agent searches before it reads files.
 *
 * Build: scan → extract a short text preview → one-line card per file →
 * (optional) cloud embedding. Query: keyword + cosine, fused with RRF. Cards
 * and vectors live in one JSON file per workspace under userData.
 *
 * Everything here is best-effort. A failed summary leaves a name card; a
 * failed embedding leaves the index keyword-only. A file missing from the map
 * is the one outcome that is not acceptable.
 */

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type {
  EmbeddingTestResult,
  FileIndexSettings,
  FileIndexState,
  FileIndexStatus,
} from '@pi/types';
import { extractIndexText } from '@pi/sdk-wrapper/adapters';
import type { TextModelClient } from '../ai/text-model-client.js';
import type { EmbeddingEndpoint, EmbeddingModelClient } from '../ai/embedding-model-client.js';
import { scanWorkspace } from './scan.js';
import { summarizeFile } from './summarize.js';
import { decodeVector, encodeVector, indexFileFor, loadIndex, saveIndex } from './store.js';
import { cardText, fileNameCard, type FileIndexFile, type FileRecord } from './types.js';
import type { FileIndexSettingsService } from './settings.js';

export interface SearchHit {
  path: string;
  summary: string;
  score: number;
  vectorScore?: number;
}

export interface FileIndexDeps {
  /** userData/file-index — one JSON per workspace. */
  rootDir: string;
  aiClient: TextModelClient;
  settings: FileIndexSettingsService;
  embedding: EmbeddingModelClient;
  /** Resolves provider credentials; an override is used by the settings test. */
  resolveEndpoint: (override?: {
    provider: string;
    model: string;
    baseUrl?: string;
  }) => Promise<EmbeddingEndpoint | null>;
  onStatus?: (status: FileIndexStatus) => void;
}

interface BuildState {
  state: FileIndexState;
  total: number;
  indexed: number;
  pending: number;
  error?: string;
}

/** Files whose card may use the model per run; the rest get extractive cards. */
const DEFAULT_LLM_BUDGET = 600;
const SUMMARY_CONCURRENCY = 4;
const EMBED_BATCH = 32;
const FRESH_FOR_MS = 120_000;

/** Decoded vectors, keyed by record identity (records are rebuilt on load). */
const decodedVectors = new WeakMap<FileRecord, Float32Array>();

export class FileIndexService {
  private readonly indexes = new Map<string, FileIndexFile>();
  private readonly builds = new Map<string, Promise<FileIndexFile>>();
  private readonly states = new Map<string, BuildState>();
  private readonly llmBudget = DEFAULT_LLM_BUDGET;
  private disposed = false;

  constructor(private readonly deps: FileIndexDeps) {}

  dispose(): void {
    this.disposed = true;
  }

  // ── status ────────────────────────────────────────────────────────────

  status(workspacePath?: string): FileIndexStatus {
    const workspace = workspacePath ? resolve(workspacePath) : '';
    if (!workspace) {
      return { workspace: '', state: 'idle', total: 0, indexed: 0, pending: 0, vectorReady: 0 };
    }
    const index = this.indexes.get(workspace) ?? loadIndex(indexFileFor(this.deps.rootDir, workspace));
    const state = this.states.get(workspace);
    const records = index ? Object.values(index.files) : [];
    const total = state?.total ?? records.length;
    const indexed = state?.indexed ?? records.filter((record) => record.summary).length;
    const vectorReady = records.filter((record) => record.embedHash && record.vector).length;
    return {
      workspace,
      state: state?.state ?? (index ? 'ready' : 'idle'),
      total,
      indexed,
      pending: state?.pending ?? Math.max(0, total - indexed),
      vectorReady,
      embeddingModel: index?.embedding?.model,
      ...(state?.error ? { error: state.error } : {}),
      ...(index?.builtAt ? { updatedAt: index.builtAt } : {}),
    };
  }

  // ── build ─────────────────────────────────────────────────────────────

  /** Build or refresh the workspace index; concurrent callers share one build. */
  async ensure(workspacePath: string, options: { force?: boolean } = {}): Promise<FileIndexFile> {
    const workspace = resolve(workspacePath);
    const inflight = this.builds.get(workspace);
    if (inflight) return inflight;

    const cached = this.indexes.get(workspace);
    if (!options.force && cached && Date.now() - cached.builtAt < FRESH_FOR_MS) {
      return cached;
    }

    return this.startBuild(workspace, options.force === true);
  }

  /**
   * Incremental rescan that ignores the freshness window. Used after a run
   * settles, where files may have changed but the map is still warm.
   */
  async refresh(workspacePath: string): Promise<void> {
    const workspace = resolve(workspacePath);
    try {
      const inflight = this.builds.get(workspace);
      if (inflight) {
        await inflight.catch(() => undefined);
        return;
      }
      await this.startBuild(workspace, false);
    } catch (err) {
      console.warn('[file-index] refresh failed:', errorMessage(err));
    }
  }

  /**
   * The index as it exists right now.
   *
   * Kicks off a build when none is running and waits only briefly for the
   * build to publish its first records — a query must not hang for minutes on
   * a cold, large workspace.
   */
  private async loadedForQuery(workspacePath: string, waitMs = 15_000): Promise<FileIndexFile> {
    const workspace = resolve(workspacePath);
    const cached = this.indexes.get(workspace);
    if (cached && !this.builds.has(workspace)) return cached;

    if (!this.builds.has(workspace)) {
      void this.ensure(workspace).catch(() => undefined);
    }
    const published = this.indexes.get(workspace);
    if (published) return published;

    // The scan publishes the index before summarizing starts, so this usually
    // returns in well under a second even though the build keeps running.
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await sleep(100);
      const ready = this.indexes.get(workspace);
      if (ready) return ready;
      if (!this.builds.has(workspace)) break;
    }
    return (
      this.indexes.get(workspace) ??
      loadIndex(indexFileFor(this.deps.rootDir, workspace)) ??
      { version: 1, workspace, builtAt: 0, embedding: null, files: {} }
    );
  }

  private startBuild(workspace: string, discard: boolean): Promise<FileIndexFile> {
    const build = this.build(workspace, discard).finally(() => {
      this.builds.delete(workspace);
    });
    this.builds.set(workspace, build);
    return build;
  }

  private async build(workspace: string, force: boolean): Promise<FileIndexFile> {
    const filePath = indexFileFor(this.deps.rootDir, workspace);
    let index = force ? null : (this.indexes.get(workspace) ?? loadIndex(filePath));
    if (!index) {
      index = { version: 1, workspace, builtAt: 0, embedding: null, files: {} };
    }
    // Publish early: a search that arrives while the build runs should see the
    // cards already produced instead of waiting minutes for the whole map.
    this.indexes.set(workspace, index);
    const state: BuildState = { state: 'indexing', total: 0, indexed: 0, pending: 0 };
    this.states.set(workspace, state);
    this.emitStatus(workspace);

    try {
      const scanned = await scanWorkspace(workspace);
      state.total = scanned.length;
      this.emitStatus(workspace);

      const present = new Set(scanned.map((entry) => entry.relPath));
      for (const path of Object.keys(index.files)) {
        if (!present.has(path)) delete index.files[path];
      }

      const changed = scanned.filter((entry) => {
        const record = index!.files[entry.relPath];
        return !record || record.mtime !== entry.mtime || record.size !== entry.size;
      });

      let llmLeft = this.llmBudget;
      let processed = 0;

      await mapLimit(changed, SUMMARY_CONCURRENCY, async (entry) => {
        if (this.disposed) return;
        const record = index!.files[entry.relPath] ?? {
          path: entry.relPath,
          size: entry.size,
          mtime: entry.mtime,
          summary: '',
          keywords: [],
          terms: [],
        };
        try {
          const text = await extractIndexText(entry.path);
          const allowModel = llmLeft > 0;
          if (allowModel) llmLeft -= 1;
          const card = await summarizeFile(this.deps.aiClient, entry.relPath, text, allowModel);
          record.path = entry.relPath;
          record.size = entry.size;
          record.mtime = entry.mtime;
          record.summary = card.summary;
          record.keywords = card.keywords;
          record.terms = card.terms;
          record.embedHash = undefined;
          record.vector = undefined;
        } catch {
          const fallback = fileNameCard(entry.relPath);
          record.summary = fallback.summary;
          record.keywords = fallback.keywords;
          record.terms = fallback.terms;
          record.embedHash = undefined;
          record.vector = undefined;
        }
        index!.files[entry.relPath] = record;
        processed += 1;
        state.indexed = Object.values(index!.files).filter((item) => item.summary).length;
        state.pending = Math.max(0, state.total - state.indexed);
        if (processed % 25 === 0) {
          this.emitStatus(workspace);
          await saveIndex(filePath, index!).catch(() => undefined);
        }
      });

      state.indexed = Object.values(index.files).filter((item) => item.summary).length;
      state.pending = Math.max(0, state.total - state.indexed);
      this.emitStatus(workspace);

      await this.embedRecords(index, workspace);

      index.builtAt = Date.now();
      this.indexes.set(workspace, index);
      try {
        await saveIndex(filePath, index);
      } catch (err) {
        console.warn('[file-index] save failed:', errorMessage(err));
      }
      state.state = 'ready';
      state.pending = Math.max(0, state.total - state.indexed);
      this.emitStatus(workspace);
      return index;
    } catch (err) {
      // Keep whatever was built. The map is additive: a partial index still
      // answers searches better than none.
      this.indexes.set(workspace, index);
      state.state = 'error';
      state.error = errorMessage(err);
      this.emitStatus(workspace);
      throw err;
    }
  }

  private async embedRecords(index: FileIndexFile, workspace: string): Promise<void> {
    const settings = this.deps.settings.get();
    if (!settings.embedding.enabled) return;
    const endpoint = await this.deps.resolveEndpoint().catch(() => null);
    if (!endpoint) return;

    const modelChanged =
      !index.embedding ||
      index.embedding.provider !== endpoint.provider ||
      index.embedding.model !== endpoint.model;
    if (modelChanged) {
      for (const record of Object.values(index.files)) {
        record.embedHash = undefined;
        record.vector = undefined;
      }
      index.embedding = { provider: endpoint.provider, model: endpoint.model, dim: 0 };
    }

    const targets = Object.values(index.files).filter((record) => {
      if (!record.summary) return false;
      const hash = hashCard(record);
      return record.embedHash !== hash || !record.vector;
    });

    for (let offset = 0; offset < targets.length; offset += EMBED_BATCH) {
      if (this.disposed) return;
      const batch = targets.slice(offset, offset + EMBED_BATCH);
      try {
        const { vectors, dim } = await this.deps.embedding.embed(
          batch.map((record) => cardText(record)),
          endpoint,
        );
        batch.forEach((record, i) => {
          const vector = vectors[i];
          if (!vector) return;
          record.vector = encodeVector(vector);
          record.embedHash = hashCard(record);
        });
        index.embedding = { provider: endpoint.provider, model: endpoint.model, dim };
      } catch (err) {
        // Semantic search is optional; the cards are already saved.
        console.warn('[file-index] embedding failed:', errorMessage(err));
        return;
      }
    }
  }

  // ── query ─────────────────────────────────────────────────────────────

  async search(workspacePath: string, query: string, limit = 8): Promise<SearchHit[]> {
    const index = await this.loadedForQuery(workspacePath);
    const tokens = queryTokens(query);
    if (tokens.length === 0) return [];
    const records = Object.values(index.files);
    if (records.length === 0) return [];

    const embeddingEnabled = this.deps.settings.get().embedding.enabled;
    const queryVector =
      embeddingEnabled && index.embedding
        ? await this.deps.embedding.embedQuery(query).catch(() => null)
        : null;

    const keywordRanked = records
      .map((record) => ({ record, score: keywordScore(record, tokens, query) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 30);

    const vectorRanked = queryVector
      ? records
          .map((record) => ({ record, score: vectorScore(record, queryVector) }))
          .filter((entry) => entry.score > 0.15)
          .sort((a, b) => b.score - a.score)
          .slice(0, 30)
      : [];

    // Reciprocal rank fusion: no score-scale tuning, both recall paths count.
    const fused = new Map<string, { record: FileRecord; score: number; vector?: number }>();
    const add = (list: Array<{ record: FileRecord; score: number }>, key: 'keyword' | 'vector') => {
      list.forEach((entry, rank) => {
        const current = fused.get(entry.record.path) ?? { record: entry.record, score: 0 };
        current.score += 1 / (60 + rank);
        if (key === 'vector') current.vector = entry.score;
        fused.set(entry.record.path, current);
      });
    };
    add(keywordRanked, 'keyword');
    add(vectorRanked, 'vector');

    if (fused.size === 0) return [];
    return [...fused.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(20, limit)))
      .map((entry) => ({
        path: entry.record.path,
        summary: entry.record.summary,
        score: entry.score,
        ...(entry.vector !== undefined ? { vectorScore: entry.vector } : {}),
      }));
  }

  /** Token-budgeted directory overview with one line per file. */
  async map(
    workspacePath: string,
    options: { directory?: string; depth?: number; maxChars?: number } = {},
  ): Promise<string> {
    const index = await this.loadedForQuery(workspacePath);
    const directory = normalizeDir(options.directory);
    // Depth counts path segments below the requested directory. The default
    // is the maximum so a normal `src/main/.../file.ts` is not silently cut;
    // the character budget, not depth, is what keeps the answer small.
    const depth = Math.max(1, Math.min(6, options.depth ?? 6));
    const maxChars = Math.max(500, Math.min(12_000, options.maxChars ?? 4_000));

    const entries = Object.values(index.files)
      .filter((record) => !directory || record.path === directory || record.path.startsWith(`${directory}/`))
      .filter((record) => {
        const rest = directory
          ? record.path.slice(directory.length).replace(/^\//, '')
          : record.path;
        return depthOf(rest) <= depth;
      })
      .sort((a, b) => a.path.localeCompare(b.path));

    if (entries.length === 0) {
      return directory ? `「${directory}」下没有已索引的文件。` : '工作区还没有索引文件。';
    }

    const lines: string[] = [];
    let used = 0;
    let hidden = 0;
    let displayed = 0;
    let lastDir = '';
    for (const record of entries) {
      const dir = record.path.includes('/') ? record.path.slice(0, record.path.lastIndexOf('/')) : '';
      const block = `${dir && dir !== lastDir ? `${dir}/\n` : ''}- ${record.path} — ${record.summary}`;
      if (used + block.length > maxChars) {
        hidden = entries.length - displayed;
        break;
      }
      lines.push(block);
      used += block.length + 1;
      displayed += 1;
      lastDir = dir;
    }
    if (hidden > 0) {
      lines.push(`… 还有 ${hidden} 个文件未显示；缩小 directory 或改用 workspace_search。`);
    }
    return lines.join('\n');
  }

  // ── maintenance ───────────────────────────────────────────────────────

  async reindex(workspacePath: string): Promise<FileIndexStatus> {
    const workspace = resolve(workspacePath);
    const inflight = this.builds.get(workspace);
    if (inflight) await inflight.catch(() => undefined);
    await this.startBuild(workspace, true);
    return this.status(workspace);
  }

  async testEmbedding(input: {
    provider: string;
    model: string;
    baseUrl?: string;
  }): Promise<EmbeddingTestResult> {
    const started = Date.now();
    try {
      const endpoint = await this.deps.resolveEndpoint(input);
      if (!endpoint) {
        return { ok: false, error: '找不到该服务商或 API Key，请先在「模型」里配置。' };
      }
      const { dim } = await this.deps.embedding.embed(['测试文本'], endpoint);
      return { ok: true, model: endpoint.model, dim, latencyMs: Date.now() - started };
    } catch (err) {
      return { ok: false, error: errorMessage(err), latencyMs: Date.now() - started };
    }
  }

  getSettings(): FileIndexSettings {
    return this.deps.settings.get();
  }

  setSettings(patch: Partial<FileIndexSettings>): FileIndexSettings {
    return this.deps.settings.set(patch);
  }

  private emitStatus(workspace: string): void {
    if (!this.deps.onStatus) return;
    try {
      this.deps.onStatus(this.status(workspace));
    } catch {
      /* UI is optional */
    }
  }
}

// ── scoring helpers ──────────────────────────────────────────────────────

function queryTokens(query: string): string[] {
  const pieces = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((piece) => piece.trim())
    .filter(Boolean);
  const out = new Set<string>();
  for (const piece of pieces) {
    out.add(piece);
    // Chinese has no spaces: a two-character window is the smallest useful
    // unit, and "启明报价" must still hit a card that says "启明 … 报价".
    if (/[㐀-鿿]/.test(piece)) {
      for (let i = 0; i < piece.length - 1; i += 1) out.add(piece.slice(i, i + 2));
    }
  }
  return [...out].slice(0, 24);
}

function keywordScore(record: FileRecord, tokens: string[], rawQuery: string): number {
  const haystack = `${record.path}\n${record.summary}\n${record.keywords.join(' ')}\n${record.terms.join(' ')}`.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (!haystack.includes(token)) continue;
    score += token.length >= 2 ? 1 : 0.5;
  }
  const name = record.path.split('/').pop()?.toLowerCase() ?? '';
  const query = rawQuery.trim().toLowerCase();
  if (query && (name === query || name.includes(query))) score += 2;
  return score;
}

function vectorScore(record: FileRecord, queryVector: Float32Array): number {
  let vector = decodedVectors.get(record);
  if (!vector) {
    const decoded = decodeVector(record.vector);
    if (!decoded || decoded.length !== queryVector.length) return 0;
    decodedVectors.set(record, decoded);
    vector = decoded;
  }
  let dot = 0;
  for (let i = 0; i < vector.length; i += 1) dot += vector[i]! * queryVector[i]!;
  return dot;
}

function hashCard(record: FileRecord): string {
  return createHash('sha1').update(cardText(record)).digest('hex');
}

function normalizeDir(directory: string | undefined): string {
  return (directory ?? '').trim().replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
}

function depthOf(relPath: string): number {
  return relPath.split('/').length;
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      if (item === undefined) continue;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
