/**
 * File index settings — the embedding model used for semantic search.
 *
 * Main-authoritative and read before a build starts, so it lives in its own
 * small JSON file next to the index (the SDK's settings.json is not ours to
 * grow). Credentials are NOT stored here: the provider's key stays in
 * models.json and is resolved by name at request time.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import type { FileIndexSettings } from '@pi/types';

const STORAGE_VERSION = 1;

interface StoredFile {
  version: number;
  settings: FileIndexSettings;
}

const DEFAULTS: FileIndexSettings = {
  embedding: { enabled: false, provider: '', model: '', baseUrl: '' },
};

export class FileIndexSettingsService {
  private settings: FileIndexSettings;
  private writeChain: Promise<void> = Promise.resolve();
  private writeSeq = 0;
  private readonly instanceId = Math.random().toString(36).slice(2, 10);

  constructor(private filePath: string) {
    this.settings = this.load();
  }

  get(): FileIndexSettings {
    return {
      embedding: { ...this.settings.embedding },
    };
  }

  set(patch: Partial<FileIndexSettings>): FileIndexSettings {
    const next = normalize({
      embedding: {
        ...this.settings.embedding,
        ...(patch.embedding ?? {}),
      },
    });
    this.settings = next;
    void this.persist();
    return this.get();
  }

  /** Last-chance synchronous flush for the app's `will-quit`. */
  flushSync(): void {
    try {
      const tmp = this.tempPath();
      writeFileSync(tmp, JSON.stringify(this.buildBody()), 'utf8');
      renameSync(tmp, this.filePath);
    } catch (err) {
      console.warn('[file-index] could not flush settings:', err);
    }
  }

  private load(): FileIndexSettings {
    if (existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as StoredFile;
        if (parsed?.version === STORAGE_VERSION) return normalize(parsed.settings);
      } catch (err) {
        console.warn(`[file-index] could not read ${this.filePath}:`, err);
      }
    }
    return { embedding: { ...DEFAULTS.embedding } };
  }

  private persist(): Promise<void> {
    const run = this.writeChain.then(() => this.writeNow());
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  private async writeNow(): Promise<void> {
    const tmp = this.tempPath();
    try {
      await writeFile(tmp, JSON.stringify(this.buildBody()), 'utf8');
      await rename(tmp, this.filePath);
    } catch (err) {
      console.warn('[file-index] could not persist settings:', err);
    }
  }

  private tempPath(): string {
    this.writeSeq += 1;
    return `${this.filePath}.${process.pid}.${this.instanceId}.${this.writeSeq}.tmp`;
  }

  private buildBody(): StoredFile {
    return { version: STORAGE_VERSION, settings: this.get() };
  }
}

function normalize(raw: unknown): FileIndexSettings {
  const input = (raw ?? {}) as Partial<FileIndexSettings>;
  const embedding = (input.embedding ?? {}) as Partial<FileIndexSettings['embedding']>;
  const text = (value: unknown, max: number): string =>
    typeof value === 'string' ? value.trim().slice(0, max) : '';
  return {
    embedding: {
      enabled: embedding.enabled === true,
      provider: text(embedding.provider, 120),
      model: text(embedding.model, 200),
      baseUrl: text(embedding.baseUrl, 500),
    },
  };
}
