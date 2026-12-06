/** On-disk shapes for one workspace's file map. */

export interface FileRecord {
  /** Workspace-relative path with POSIX separators. */
  path: string;
  size: number;
  mtime: number;
  /** One-line "what this file is". */
  summary: string;
  /** Words a user might search for. */
  keywords: string[];
  /** Key names/symbols inside the file. */
  terms: string[];
  /** sha1 of the text the vector was computed from; absent = no vector. */
  embedHash?: string;
  /** Float32Array as base64; always L2-normalized. */
  vector?: string;
}

export interface IndexEmbedding {
  provider: string;
  model: string;
  dim: number;
}

export interface FileIndexFile {
  version: 1;
  /** Absolute workspace path. */
  workspace: string;
  builtAt: number;
  embedding: IndexEmbedding | null;
  files: Record<string, FileRecord>;
}

/** Text fed to the embedding model for one file. */
export function cardText(record: FileRecord): string {
  return [record.path, record.summary, ...record.keywords, ...record.terms].join('\n');
}

/** The map record a file gets when it cannot be summarized (binary, media). */
export function fileNameCard(path: string): {
  summary: string;
  keywords: string[];
  terms: string[];
} {
  const name = path.split('/').pop() ?? path;
  const stem = name.replace(/\.[^.]+$/, '');
  const ext = (name.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase();
  const words = stem
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0)
    .slice(0, 6);
  return {
    summary: `${name}${ext ? `（${ext} 文件）` : ''}`,
    keywords: [...new Set([stem, name, ext, ...words].filter(Boolean))].slice(0, 8),
    terms: [],
  };
}
