import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  XCircle,
} from 'lucide-react';
import type { ObservabilityTraceDetail } from '@pi/types';
import { cn } from '@/lib/utils';
import { observabilityApi } from './api';
import { fmtMs } from './format';

/**
 * Trace-level assessment strip shown at the top of the trajectory view:
 * deterministic chain self-check + AI answer evaluation + human feedback.
 */
export function TraceAssessment({
  detail,
  sessionMode,
}: {
  detail: ObservabilityTraceDetail;
  /** Session-wide merged view: self-check is aggregated; evaluation is per run. */
  sessionMode: boolean;
}) {
  const trace = detail.trace;
  const traceId = trace.traceId;
  const integrity = trace.integrity;
  const evaluation = trace.evaluation;
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [evaluating, setEvaluating] = useState(false);
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState(evaluation?.human?.note ?? '');
  const [noteSaved, setNoteSaved] = useState(false);

  useEffect(() => {
    setIssuesOpen(false);
    setAiOpen(false);
    setError(null);
    setNoteDraft(evaluation?.human?.note ?? '');
    setNoteSaved(false);
    // Reset only when switching traces; evaluation updates for the same trace
    // should not clobber an in-progress note edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [traceId]);

  useEffect(() => {
    if (!noteDraft && evaluation?.human?.note) setNoteDraft(evaluation.human.note);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [evaluation?.human?.note]);

  const hasTextContent = (value: unknown): boolean => {
    if (typeof value === 'string') return value.trim().length > 0;
    if (Array.isArray(value)) {
      return value.some((block) => {
        if (typeof block === 'string') return block.trim().length > 0;
        if (!block || typeof block !== 'object') return false;
        const record = block as Record<string, unknown>;
        return (
          (typeof record.text === 'string' && record.text.trim().length > 0) ||
          (typeof record.thinking === 'string' && record.thinking.trim().length > 0)
        );
      });
    }
    return value !== null && value !== undefined;
  };
  const meta = trace.metadata ?? {};
  const inputOmitted = meta.inputOmitted === true;
  const imageCount = typeof meta.imageCount === 'number' ? meta.imageCount : 0;
  const hasSnapshotInput =
    !inputOmitted &&
    (detail.contextSnapshots ?? []).some(
      (snap) =>
        Array.isArray(snap.messages) &&
        snap.messages.some((message) => {
          if (!message || typeof message !== 'object') return false;
          const record = message as Record<string, unknown>;
          if (record.role !== 'user') return false;
          if (hasTextContent(record.content)) return true;
          return (
            Array.isArray(record.content) &&
            record.content.some((block) => {
              if (!block || typeof block !== 'object') return false;
              const type = String((block as Record<string, unknown>).type ?? '');
              return Boolean(type) && type !== 'text' && type !== 'thinking';
            })
          );
        }),
    );
  const hasInput = !inputOmitted && (hasTextContent(trace.input) || imageCount > 0 || hasSnapshotInput);
  const hasOutput = hasTextContent(trace.output);
  const hasPayload = hasInput || hasOutput;
  const isRunning = trace.status === 'running';
  const ai = evaluation?.ai;
  const human = evaluation?.human;

  const runEvaluation = async () => {
    if (sessionMode || evaluating) return;
    setEvaluating(true);
    setError(null);
    try {
      await observabilityApi.evaluateTrace(traceId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setEvaluating(false);
    }
  };

  const setRating = async (rating: 'up' | 'down') => {
    if (sessionMode || feedbackBusy) return;
    const next = human?.rating === rating ? null : rating;
    setFeedbackBusy(true);
    setError(null);
    try {
      await observabilityApi.setTraceFeedback(traceId, { rating: next });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFeedbackBusy(false);
    }
  };

  const saveNote = async () => {
    if (sessionMode || feedbackBusy) return;
    setFeedbackBusy(true);
    setError(null);
    try {
      await observabilityApi.setTraceFeedback(traceId, { note: noteDraft });
      setNoteSaved(true);
      setTimeout(() => setNoteSaved(false), 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFeedbackBusy(false);
    }
  };

  const integrityLabel = !integrity
    ? trace.status === 'running'
      ? '链路自检：运行结束后执行'
      : '链路自检：尚未执行'
    : integrity.ok
      ? '链路自检通过'
      : integrity.errorCount > 0
        ? `链路自检：${integrity.errorCount} 错误${integrity.warningCount ? ` / ${integrity.warningCount} 警告` : ''}`
        : `链路自检：${integrity.warningCount} 项警告`;
  const integrityClass = !integrity
    ? 'bg-muted text-muted-foreground'
    : integrity.ok
      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
      : integrity.errorCount > 0
        ? 'bg-red-500/15 text-red-600 dark:text-red-400'
        : 'bg-amber-500/15 text-amber-700 dark:text-amber-400';
  const issueGroups = (() => {
    const map = new Map<string, { issue: NonNullable<typeof integrity>['issues'][number]; count: number }>();
    for (const issue of integrity?.issues ?? []) {
      const key = `${issue.severity}|${issue.code}|${issue.message}`;
      const existing = map.get(key);
      if (existing) existing.count += 1;
      else map.set(key, { issue, count: 1 });
    }
    return [...map.values()];
  })();
  const issueLines = issueGroups.map(
    ({ issue, count }) =>
      `[${issue.severity}]${count > 1 ? ` ×${count}` : ''} ${issue.message}`,
  );

  const aiScore = ai?.status === 'completed' ? ai.overallScore : undefined;
  const scoreClass =
    aiScore === undefined
      ? 'bg-muted text-muted-foreground'
      : aiScore >= 4
        ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
        : aiScore >= 3
          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
          : 'bg-red-500/15 text-red-600 dark:text-red-400';

  return (
    <div className="border-b border-border bg-muted/20 text-[10px]" data-trace-assessment="">
      <div className="flex flex-wrap items-center gap-1.5 px-2 py-1">
        <button
          type="button"
          className={cn(
            'inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium',
            integrityClass,
            (integrity?.issues.length ?? 0) === 0 && 'cursor-default',
          )}
          title={issueLines.length ? issueLines.join('\n') : integrityLabel}
          onClick={() => {
            if ((integrity?.issues.length ?? 0) > 0) setIssuesOpen((value) => !value);
          }}
        >
          {integrity?.ok ? (
            <ShieldCheck className="h-3 w-3" />
          ) : integrity && integrity.errorCount > 0 ? (
            <ShieldAlert className="h-3 w-3" />
          ) : (
            <AlertTriangle className="h-3 w-3" />
          )}
          {integrityLabel}
          {(integrity?.issues.length ?? 0) > 0 &&
            (issuesOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />)}
        </button>

        {sessionMode ? (
          <span className="text-muted-foreground">
            AI 评估 / 人工反馈请切换到单条 Trace 使用
          </span>
        ) : (
          <>
            <span className="text-muted-foreground">·</span>
            {ai ? (
              <button
                type="button"
                className={cn('inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium', scoreClass)}
                title={ai.summary}
                onClick={() => setAiOpen((value) => !value)}
              >
                <Sparkles className="h-3 w-3" />
                AI 评估 {aiScore !== undefined ? `${aiScore.toFixed(1)}/5` : '失败'}
                {aiOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
              </button>
            ) : null}
            <button
              type="button"
              disabled={evaluating || isRunning || !hasPayload}
              title={
                isRunning
                  ? '运行尚未结束，结束后可进行 AI 评估'
                  : !hasPayload
                    ? '未保存 Prompt 或回答内容，无法评估（请在设置中开启保存 Prompt / Message 载荷）'
                    : ai
                      ? '重新调用当前配置的模型评估这次回答'
                      : '调用当前配置的模型评估这次回答质量'
              }
              onClick={() => void runEvaluation()}
              className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
            >
              {evaluating ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Sparkles className="h-3 w-3" />
              )}
              {evaluating ? '评估中…' : ai ? '重新评估' : 'AI 评估'}
            </button>

            <span className="text-muted-foreground">· 人工</span>
            <button
              type="button"
              title={human?.rating === 'up' ? '取消“有帮助”评价' : '人工评价：有帮助'}
              aria-pressed={human?.rating === 'up'}
              disabled={feedbackBusy}
              onClick={() => void setRating('up')}
              className={cn(
                'rounded border p-1 disabled:opacity-50',
                human?.rating === 'up'
                  ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                  : 'border-border text-muted-foreground hover:bg-accent',
              )}
            >
              <ThumbsUp className="h-3 w-3" />
            </button>
            <button
              type="button"
              title={human?.rating === 'down' ? '取消“没帮助”评价' : '人工评价：没帮助'}
              aria-pressed={human?.rating === 'down'}
              disabled={feedbackBusy}
              onClick={() => void setRating('down')}
              className={cn(
                'rounded border p-1 disabled:opacity-50',
                human?.rating === 'down'
                  ? 'border-red-500/60 bg-red-500/15 text-red-600 dark:text-red-400'
                  : 'border-border text-muted-foreground hover:bg-accent',
              )}
            >
              <ThumbsDown className="h-3 w-3" />
            </button>
            <input
              value={noteDraft}
              onChange={(event) => setNoteDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void saveNote();
                }
              }}
              placeholder="人工备注…"
              title="人工评估备注（回车或点保存）"
              className="h-5 w-36 rounded border border-border bg-background px-1.5 text-[10px] outline-none focus:border-primary"
            />
            <button
              type="button"
              disabled={feedbackBusy || noteDraft.trim() === (human?.note ?? '').trim()}
              onClick={() => void saveNote()}
              title="保存人工备注"
              className="rounded border border-border px-1.5 py-0.5 text-[10px] hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
            >
              {noteSaved ? '已保存' : '保存备注'}
            </button>
          </>
        )}
      </div>

      {error && (
        <div className="px-2 pb-1 text-[10px] text-red-600 dark:text-red-400">{error}</div>
      )}

      {issuesOpen && integrity && integrity.issues.length > 0 && (
        <div className="space-y-0.5 border-t border-border px-2 py-1">
          {issueGroups.map(({ issue, count }, index) => (
            <div
              key={`${issue.code}-${index}`}
              className={cn(
                'flex items-start gap-1',
                issue.severity === 'error'
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-amber-700 dark:text-amber-400',
              )}
            >
              {issue.severity === 'error' ? (
                <XCircle className="mt-0.5 h-3 w-3 shrink-0" />
              ) : (
                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
              )}
              <span className="font-mono text-[9px] text-muted-foreground">
                {issue.code}
                {count > 1 ? ` ×${count}` : ''}
              </span>
              <span className="min-w-0 break-words">{issue.message}</span>
            </div>
          ))}
        </div>
      )}

      {aiOpen && ai && !sessionMode && (
        <div className="space-y-1.5 border-t border-border px-2 py-1.5">
          <div className="text-[11px] text-foreground/90">{ai.summary}</div>
          {(ai.dimensions?.length ?? 0) > 0 && (
            <div className="grid grid-cols-2 gap-1">
              {(ai.dimensions ?? []).map((dim) => (
                <div key={dim.id} className="rounded border border-border bg-background/60 px-2 py-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{dim.label}</span>
                    <span className="font-mono">{dim.score.toFixed(1)}/5</span>
                  </div>
                  {dim.reason && (
                    <div className="mt-0.5 text-[9px] text-muted-foreground">{dim.reason}</div>
                  )}
                </div>
              ))}
            </div>
          )}
          {ai.issues && ai.issues.length > 0 && (
            <div className="space-y-0.5">
              <div className="text-[10px] font-medium">发现的问题</div>
              {ai.issues.map((issue, index) => (
                <div key={index} className="text-[10px] text-amber-700 dark:text-amber-400">
                  · {issue}
                </div>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 text-[9px] text-muted-foreground">
            {ai.model && <span>评审模型：{ai.model}</span>}
            {typeof ai.durationMs === 'number' && <span>耗时 {fmtMs(ai.durationMs)}</span>}
            <span>prompt v{ai.promptVersion}</span>
            <span>{new Date(ai.createdAt).toLocaleString()}</span>
          </div>
        </div>
      )}
    </div>
  );
}
