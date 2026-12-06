/**
 * Turn one file's preview text into a searchable card.
 *
 * The model call is best-effort: an unavailable model, a malformed reply or a
 * timeout must still leave a card behind, because a file missing from the map
 * is invisible to the agent entirely. The fallback is extractive (file name +
 * first line), never an error.
 */

import type { TextModelClient } from '../ai/text-model-client.js';
import { fileNameCard } from './types.js';

export interface FileCard {
  summary: string;
  keywords: string[];
  terms: string[];
}

const MAX_PREVIEW_CHARS = 6_000;

export async function summarizeFile(
  aiClient: TextModelClient,
  relPath: string,
  text: string,
  allowModel = true,
): Promise<FileCard> {
  const preview = text.trim().slice(0, MAX_PREVIEW_CHARS);
  if (!preview) return fileNameCard(relPath);
  if (!allowModel) return extractiveCard(relPath, preview);

  const prompt = [
    '你是文件索引助手。根据文件路径和内容片段，用 JSON 概括这个文件。',
    '只输出一个 JSON 对象，不要 Markdown 代码块，不要解释：',
    '{"summary":"一句话（40字以内）说明这个文件是做什么的","keywords":["3到8个用户可能用来找它的中英文词"],"terms":["文件里的关键名称、函数名、表头或章节标题，最多8个"]}',
    '不要以“该文件”“这个文件”开头；不确定用途时描述文件类型和主题。',
    '摘要里尽量带上能区分文件的日期、客户、项目名或关键数字；不要只复述文件名或表名。',
    '',
    `路径：${relPath}`,
    '内容片段：',
    preview,
  ].join('\n');

  try {
    const out = await aiClient.complete({
      prompt,
      system: '你只输出一个 JSON 对象，不输出任何其他文字。',
      maxTokens: 320,
      temperature: 0.1,
      timeoutMs: 25_000,
    });
    const card = parseCard(out.text);
    if (card) return card;
  } catch {
    // Fall through to the extractive card.
  }
  return extractiveCard(relPath, preview);
}

function parseCard(raw: string): FileCard | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  const summary = typeof record.summary === 'string' ? record.summary.trim().slice(0, 200) : '';
  if (!summary) return null;
  return {
    summary,
    keywords: stringList(record.keywords, 8),
    terms: stringList(record.terms, 8),
  };
}

function stringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim().slice(0, 80);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

/** Name + first meaningful line. Cheap, deterministic, good enough to find it. */
function extractiveCard(relPath: string, preview: string): FileCard {
  const base = fileNameCard(relPath);
  const firstLine = preview
    .split('\n')
    .map((line) => line.replace(/^[#/*\s-]+/, '').trim())
    .find((line) => line.length >= 4 && line.length <= 160);
  return {
    summary: firstLine ? firstLine.slice(0, 120) : base.summary,
    keywords: [...new Set([...base.keywords, ...firstRun(preview)])].slice(0, 8),
    terms: [],
  };
}

/** A few salient tokens from the preview, so grep-style words still match. */
function firstRun(preview: string): string[] {
  const words = preview
    .replace(/[^\p{L}\p{N}_\-\s]+/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 3);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const word of words) {
    if (seen.has(word)) continue;
    seen.add(word);
    out.push(word);
    if (out.length >= 4) break;
  }
  return out;
}
