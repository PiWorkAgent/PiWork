/**
 * Rough token estimates for tool output.
 *
 * The provider reports exact token counts for LLM requests; tool results are
 * only measured in characters. The trace view still needs to answer "how much
 * did this browser call cost", so we use the usual cross-tokenizer heuristic:
 * a CJK character is roughly one token, everything else roughly four
 * characters per token. It is deliberately labelled `est` everywhere it is
 * shown — never mixed into provider-reported totals.
 */

import { contentText } from './sanitize.js';

/** CJK ideographs, kana, hangul and full-width punctuation. */
const CJK_RE = /[⺀-鿿가-힯豈-﫿＀-￯　-〿]/g;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(CJK_RE) ?? []).length;
  const rest = Math.max(0, text.length - cjk);
  return Math.ceil(cjk + rest / 4);
}

/**
 * Output statistics for a tool result's `content`.
 *
 * Text characters drive the token estimate; image blocks are counted
 * separately (a base64 payload is not tokens the model reads — image cost
 * depends on the provider) and their data is excluded from the text.
 */
export function estimateContentOutput(content: unknown): {
  textChars: number;
  tokensEst: number;
  images: number;
} {
  const text = contentText(content);
  let images = 0;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const type = (block as Record<string, unknown>).type;
      if (type === 'image' || typeof (block as Record<string, unknown>).data === 'string') images += 1;
    }
  }
  return { textChars: text.length, tokensEst: estimateTokens(text), images };
}
