/**
 * AI answer evaluation ("回答评估"): builds a compact evidence prompt from a
 * stored Trace and parses the judge model's strict-JSON response.
 *
 * This evaluates the quality of the answer, separately from deterministic
 * chain integrity checks (integrity.ts).
 */

import type {
  ObservabilityEvaluationScore,
  ObservabilityTraceDetail,
} from '@pi/types';
import { contentText, previewText } from './sanitize.js';

export const EVALUATION_PROMPT_VERSION = '1';

export const EVALUATION_SYSTEM_PROMPT = `你是严格、客观的 AI 回答评审员。你会收到一次 Agent 运行的精简证据：用户请求、最终回答、运行统计、工具调用摘要、模型请求摘要和链路自检结果。

请只根据给出的证据评估这次回答的质量，不要编造证据之外的信息。如果运行失败、被取消、被截断或没有给出最终回答，应在评分和 summary 中如实反映。

评分维度（每项 0-5 分，可以是小数）：
- task_completion：任务完成度——是否回应并完成了用户的请求
- correctness：正确性——内容是否可信、是否有明显错误或编造
- tool_use：工具使用合理性——工具选择、调用和结果利用是否合理（未用工具时可按情况给分）
- clarity：表达与结论——回答是否清晰、结论是否明确

只输出一个 JSON 对象，不要输出 Markdown 代码块或额外文字。格式：
{
  "overallScore": 0-5 的数字,
  "summary": "一两句中文总结",
  "dimensions": [
    {"id": "task_completion", "label": "任务完成度", "score": 0-5, "reason": "简短理由"},
    {"id": "correctness", "label": "正确性", "score": 0-5, "reason": "简短理由"},
    {"id": "tool_use", "label": "工具使用合理性", "score": 0-5, "reason": "简短理由"},
    {"id": "clarity", "label": "表达与结论", "score": 0-5, "reason": "简短理由"}
  ],
  "issues": ["可选：发现的具体问题，最多几条"]
}`;

const KNOWN_LABELS: Record<string, string> = {
  task_completion: '任务完成度',
  correctness: '正确性',
  tool_use: '工具使用合理性',
  clarity: '表达与结论',
};

function inputText(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input === null || input === undefined) return '';
  try {
    return contentText(input) || JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output === null || output === undefined) return '';
  try {
    const text = contentText(output);
    return text || JSON.stringify(output);
  } catch {
    return String(output);
  }
}

/** Summarize non-text content blocks (images / files) present in a user message. */
function nonTextPartSummary(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  let images = 0;
  let files = 0;
  let others = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const type = String((block as Record<string, unknown>).type ?? '');
    if (!type || type === 'text' || type === 'thinking') continue;
    if (type === 'image') images += 1;
    else if (type === 'file' || type === 'document') files += 1;
    else others += 1;
  }
  const parts: string[] = [];
  if (images > 0) parts.push(`${images} 张图片`);
  if (files > 0) parts.push(`${files} 个文件`);
  if (others > 0) parts.push(`${others} 个附件`);
  return parts.length > 0 ? parts.join('、') : undefined;
}

export function extractTraceInputText(detail: ObservabilityTraceDetail): string {
  const direct = inputText(detail.trace.input).trim();
  if (direct) return direct;
  // Payload saving is disabled: never synthesize a prompt from snapshot metadata.
  if (detail.trace.metadata?.inputOmitted === true) return '';
  // Image-only / attachment-only prompts have an empty trace.input. Recover a
  // description of the request from the latest context snapshot's user message
  // so those runs can still be evaluated instead of failing as "not saved".
  const snapshots = [...(detail.contextSnapshots ?? [])].sort(
    (a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0),
  );
  for (const snap of snapshots) {
    const messages = Array.isArray(snap.messages) ? snap.messages : [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (!message || typeof message !== 'object') continue;
      const record = message as Record<string, unknown>;
      if (record.role !== 'user') continue;
      const text = contentText(record.content).trim();
      const attachments = nonTextPartSummary(record.content);
      if (text && attachments) return `${text}\n（另附：${attachments}）`;
      if (text) return text;
      if (attachments) return `（用户发送了 ${attachments}，没有文字说明）`;
      break;
    }
  }
  const imageCount = Number(detail.trace.metadata?.imageCount ?? 0);
  if (Number.isFinite(imageCount) && imageCount > 0) {
    return `（用户发送了 ${imageCount} 张图片，没有文字说明）`;
  }
  return '';
}

export function extractTraceOutputText(detail: ObservabilityTraceDetail): string {
  return outputText(detail.trace.output);
}

export function buildEvaluationPrompt(detail: ObservabilityTraceDetail): string {
  const trace = detail.trace;
  const input = extractTraceInputText(detail);
  const output = extractTraceOutputText(detail);
  const lines: string[] = [];
  lines.push('## 运行概览');
  lines.push(
    JSON.stringify(
      {
        status: trace.status,
        durationMs: trace.duration,
        model: trace.model,
        provider: trace.provider,
        llmCalls: trace.llmCalls,
        toolCalls: trace.toolCalls,
        errorCount: trace.errorCount,
        inputTokens: trace.totalInputTokens,
        outputTokens: trace.totalOutputTokens,
        cacheReadTokens: trace.totalCacheReadTokens,
        cost: trace.totalCost,
        costSource: trace.costSource ?? 'unavailable',
      },
      null,
      2,
    ),
  );

  lines.push('\n## 用户请求');
  lines.push(input.slice(0, 4_000) || '（用户请求为空或未保存）');

  lines.push('\n## 最终回答');
  lines.push(output.slice(0, 6_000) || '（没有最终回答，或内容未保存）');

  const integrity = trace.integrity;
  lines.push('\n## 链路自检');
  if (!integrity) {
    lines.push('未执行');
  } else if (integrity.issues.length === 0) {
    lines.push('通过（无错误/警告）');
  } else {
    for (const issue of integrity.issues.slice(0, 12)) {
      lines.push(`- [${issue.severity}] ${issue.code}: ${issue.message}`);
    }
  }

  const llmSpans = detail.spans.filter((span) => span.type === 'llm');
  lines.push('\n## 模型请求摘要');
  if (llmSpans.length === 0) lines.push('（无）');
  for (const span of llmSpans.slice(0, 10)) {
    const meta = span.metadata ?? {};
    const usage = meta.usage as Record<string, unknown> | undefined;
    lines.push(
      `- turn ${String(meta.turnIndex ?? '?')}: status=${span.status}, stop=${String(meta.stopReason ?? '—')}, duration=${Math.round(span.duration ?? 0)}ms, ttft=${meta.ttftMs != null ? `${Math.round(Number(meta.ttftMs))}ms` : '—'}, tokens=${usage?.totalTokens ?? '—'}${span.error ? `, error=${span.error.message}` : ''}`,
    );
  }

  lines.push('\n## 工具调用摘要');
  if (detail.toolExecutions.length === 0) lines.push('（无）');
  for (const tool of detail.toolExecutions.slice(0, 20)) {
    lines.push(
      `- ${tool.toolName}: status=${tool.status}, duration=${Math.round(tool.duration ?? 0)}ms${tool.error ? `, error=${tool.error.message}` : ''}${tool.input !== undefined ? `, input=${previewText(tool.input, 160)}` : ''}${tool.output !== undefined ? `, output=${previewText(tool.output, 200)}` : ''}`,
    );
  }

  lines.push('\n请按系统提示输出 JSON 评估结果。');
  return lines.join('\n').slice(0, 18_000);
}

function clampScore(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(5, Math.round(value * 10) / 10));
}

export interface ParsedEvaluation {
  overallScore: number;
  summary: string;
  dimensions: ObservabilityEvaluationScore[];
  issues?: string[];
}

export function parseEvaluationResponse(text: string): ParsedEvaluation {
  let cleaned = String(text ?? '').trim();
  // Strip markdown code fences some models add despite instructions.
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error('模型没有返回 JSON 格式的评估结果');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch (error) {
    throw new Error(`模型返回的评估 JSON 无法解析：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('模型返回的评估结果不是对象');
  }
  const obj = parsed as Record<string, unknown>;
  const dimensions: ObservabilityEvaluationScore[] = [];
  if (Array.isArray(obj.dimensions)) {
    for (const raw of obj.dimensions.slice(0, 8)) {
      if (!raw || typeof raw !== 'object') continue;
      const dim = raw as Record<string, unknown>;
      const id = typeof dim.id === 'string' && dim.id ? dim.id : `dimension_${dimensions.length + 1}`;
      const score = clampScore(dim.score);
      if (score === undefined) continue;
      const label =
        (typeof dim.label === 'string' && dim.label) || KNOWN_LABELS[id] || id;
      dimensions.push({
        id,
        label,
        score,
        ...(typeof dim.reason === 'string' && dim.reason ? { reason: dim.reason.slice(0, 1_000) } : {}),
      });
    }
  }
  let overallScore = clampScore(obj.overallScore);
  if (overallScore === undefined && dimensions.length > 0) {
    overallScore =
      Math.round(
        (dimensions.reduce((sum, dim) => sum + dim.score, 0) / dimensions.length) * 10,
      ) / 10;
  }
  if (overallScore === undefined) {
    throw new Error('模型返回的评估结果缺少有效分数');
  }
  const summary =
    typeof obj.summary === 'string' && obj.summary.trim()
      ? obj.summary.trim().slice(0, 2_000)
      : '（模型未提供总结）';
  const issues = Array.isArray(obj.issues)
    ? obj.issues
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 10)
        .map((item) => item.trim().slice(0, 500))
    : undefined;
  return {
    overallScore,
    summary,
    dimensions,
    ...(issues && issues.length > 0 ? { issues } : {}),
  };
}
