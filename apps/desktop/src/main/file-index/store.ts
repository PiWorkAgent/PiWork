import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { FileIndexFile } from './types.js';

/** One JSON file per workspace, named by a hash of its absolute path. */
export function indexFileFor(rootDir: string, workspacePath: string): string {
  const key = createHash('sha1').update(resolve(workspacePath)).digest('hex');
  return join(rootDir, `${key}.json`);
}

export function loadIndex(filePath: string): FileIndexFile | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as FileIndexFile;
    if (parsed?.version !== 1 || !parsed.files || typeof parsed.files !== 'object') return null;
    return parsed;
  } catch (err) {
    console.warn(`[file-index] could not read ${filePath}:`, err);
    return null;
  }
}

export async function saveIndex(filePath: string, index: FileIndexFile): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(index), 'utf8');
  await rename(tmp, filePath);
}

function toBase64(vector: Float32Array): string {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64');
}

function fromBase64(encoded: string): Float32Array {
  const buffer = Buffer.from(encoded, 'base64');
  const copy = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  return new Float32Array(copy);
}

export function encodeVector(vector: Float32Array): string {
  return toBase64(vector);
}

export function decodeVector(encoded: string | undefined): Float32Array | null {
  if (!encoded) return null;
  try {
    const vector = fromBase64(encoded);
    return vector.length > 0 ? vector : null;
  } catch {
    return null;
  }
}
