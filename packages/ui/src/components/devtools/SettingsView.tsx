import { useEffect, useState } from 'react';
import type { ObservabilitySettings } from '@pi/types';
import { observabilityApi } from './api';

function ToggleRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-3 rounded-md border border-border bg-card px-2 py-1.5">
      <span>
        <span className="block text-[11px] font-medium">{label}</span>
        <span className="block text-[10px] text-muted-foreground">{description}</span>
      </span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 h-3.5 w-3.5 accent-primary"
      />
    </label>
  );
}

export function SettingsView({ onCleared }: { onCleared: () => void }) {
  const [settings, setSettings] = useState<ObservabilitySettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    void observabilityApi
      .getSettings()
      .then(setSettings)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  const update = async (patch: Partial<ObservabilitySettings>) => {
    if (!settings) return;
    setSettings({ ...settings, ...patch });
    try {
      const next = await observabilityApi.updateSettings(patch);
      setSettings(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!settings) {
    return (
      <div className="flex h-full items-center justify-center text-[11px] text-muted-foreground">
        {error ?? '正在加载设置…'}
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 space-y-2 overflow-auto p-2 text-[11px]">
      <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 text-[10px] text-amber-700 dark:text-amber-400">
        所有数据仅保存在本机 Electron 主进程管理的目录中（本地文件），不会上传。Prompt / Tool Payload 的保存可以单独关闭。
      </div>
      {error && <div className="text-[11px] text-red-600 dark:text-red-400">{error}</div>}

      <ToggleRow
        label="启用采集"
        description="关闭后不再记录新的 Trace；已保存的历史数据保留。"
        checked={settings.enabled}
        onChange={(value) => void update({ enabled: value })}
      />
      <ToggleRow
        label="保存 Prompt / Message 载荷"
        description="关闭后上下文快照以及原始 HTTP 请求/响应正文只保留数量/状态，不保存消息、系统提示词和响应正文。"
        checked={settings.savePromptPayloads}
        onChange={(value) => void update({ savePromptPayloads: value })}
      />
      <ToggleRow
        label="保存工具输入 / 输出"
        description="关闭后工具调用只记录名称、耗时与状态，不保存参数和结果。"
        checked={settings.saveToolPayloads}
        onChange={(value) => void update({ saveToolPayloads: value })}
      />
      <ToggleRow
        label="敏感信息脱敏"
        description="对常见的 API Key、Bearer Token、Authorization 等字段和文本模式做脱敏（含原始 HTTP header 与正文）。"
        checked={settings.redactSecrets}
        onChange={(value) => void update({ redactSecrets: value })}
      />

      <div className="grid grid-cols-2 gap-2">
        <label className="rounded-md border border-border bg-card px-2 py-1.5">
          <span className="block text-[11px] font-medium">保留天数</span>
          <span className="block text-[10px] text-muted-foreground">0 表示永久保留</span>
          <input
            type="number"
            min={0}
            max={3650}
            value={settings.retentionDays}
            onChange={(event) => void update({ retentionDays: Number(event.target.value) || 0 })}
            className="mt-1 h-6 w-full rounded border border-border bg-background px-1.5 text-[11px] outline-none focus:border-primary"
          />
        </label>
        <label className="rounded-md border border-border bg-card px-2 py-1.5">
          <span className="block text-[11px] font-medium">最多保留 Trace 数</span>
          <span className="block text-[10px] text-muted-foreground">超出后淘汰最旧的已完成记录</span>
          <input
            type="number"
            min={1}
            max={10000}
            value={settings.maxTraces}
            onChange={(event) => void update({ maxTraces: Number(event.target.value) || 1 })}
            className="mt-1 h-6 w-full rounded border border-border bg-background px-1.5 text-[11px] outline-none focus:border-primary"
          />
        </label>
      </div>

      <div className="rounded-md border border-red-500/30 bg-card px-2 py-1.5">
        <div className="text-[11px] font-medium">清理历史数据</div>
        <div className="mb-1.5 text-[10px] text-muted-foreground">
          删除本机全部已记录的 Trace、Span、事件与上下文快照。
        </div>
        {!confirmClear ? (
          <button
            type="button"
            title="删除本机全部已记录的 Trace、Span、事件与上下文快照"
            className="rounded border border-red-500/40 px-2 py-0.5 text-[10px] text-red-600 hover:bg-red-500/10 dark:text-red-400"
            onClick={() => setConfirmClear(true)}
          >
            清理全部监控数据…
          </button>
        ) : (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              title="确认删除全部监控数据"
              disabled={clearing}
              className="rounded bg-red-600 px-2 py-0.5 text-[10px] text-white hover:bg-red-700 disabled:opacity-50"
              onClick={async () => {
                setClearing(true);
                try {
                  await observabilityApi.clearTraceData();
                  setConfirmClear(false);
                  onCleared();
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                } finally {
                  setClearing(false);
                }
              }}
            >
              {clearing ? '正在清理…' : '确认清理'}
            </button>
            <button
              type="button"
              title="取消清理，保留现有数据"
              className="rounded border border-border px-2 py-0.5 text-[10px] hover:bg-accent"
              onClick={() => setConfirmClear(false)}
            >
              取消
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
