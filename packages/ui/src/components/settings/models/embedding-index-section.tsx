import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { FileIndexSettings, ProviderEntry } from '@pi/types';
import { AlertCircle, CheckCircle2, Database, Loader2, RefreshCw } from 'lucide-react';
import { useSDK } from '@/hooks/use-sdk';
import { useI18n, type MessageKey } from '@/i18n';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

/**
 * 嵌入模型 — the cloud model that turns file cards into vectors.
 *
 * Desktop only (the index lives in the main process); the parent page decides
 * whether to render it. Credentials are not entered here: the provider is
 * picked from the models already configured in 模型, and its key is read by
 * name at call time.
 */
export function EmbeddingIndexSection({
  providers,
}: {
  providers: Record<string, ProviderEntry>;
}) {
  const sdk = useSDK();
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const { data: settings } = useQuery({
    queryKey: ['fileIndexSettings'],
    queryFn: () => sdk.fileIndex.getSettings(),
  });
  const { data: status } = useQuery({
    queryKey: ['fileIndexStatus'],
    queryFn: () => sdk.fileIndex.status(),
    refetchInterval: 2_500,
  });

  const [draft, setDraft] = useState<FileIndexSettings | null>(null);
  const [remoteModels, setRemoteModels] = useState<string[] | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (settings && !draft) setDraft(settings);
  }, [settings, draft]);

  const embedding = draft?.embedding;
  const providerNames = useMemo(() => Object.keys(providers).sort(), [providers]);
  const providerEntry = embedding ? providers[embedding.provider] : undefined;

  const patch = useCallback((next: Partial<NonNullable<typeof embedding>>) => {
    setDraft((current) => {
      if (!current) return current;
      return { embedding: { ...current.embedding, ...next } };
    });
    setTestResult(null);
  }, []);

  const save = useCallback(async () => {
    if (!draft) return;
    setError(null);
    try {
      await sdk.fileIndex.setSettings(draft);
      queryClient.invalidateQueries({ queryKey: ['fileIndexSettings'] });
      queryClient.invalidateQueries({ queryKey: ['fileIndexStatus'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('保存失败'));
    }
  }, [draft, sdk, queryClient, t]);

  const loadRemoteModels = useCallback(async () => {
    if (!embedding || !providerEntry) return;
    setRemoteLoading(true);
    setRemoteModels(null);
    try {
      const result = await sdk.config.listRemoteModels({
        baseUrl: embedding.baseUrl.trim() || providerEntry.baseUrl,
        api: providerEntry.api,
        apiKey: providerEntry.apiKey,
      });
      setRemoteModels(result.ok ? (result.models ?? []).map((model) => model.id) : []);
    } catch {
      setRemoteModels([]);
    } finally {
      setRemoteLoading(false);
    }
  }, [embedding, providerEntry, sdk]);

  const testConnection = useCallback(async () => {
    if (!embedding) return;
    setTesting(true);
    setTestResult(null);
    try {
      const result = await sdk.fileIndex.testEmbedding({
        provider: embedding.provider,
        model: embedding.model,
        baseUrl: embedding.baseUrl.trim() || undefined,
      });
      setTestResult(
        result.ok
          ? {
              ok: true,
              text: t('连接正常 · {dim} 维 · {ms}ms', {
                dim: result.dim ?? 0,
                ms: result.latencyMs ?? 0,
              }),
            }
          : { ok: false, text: result.error ?? t('连接失败') },
      );
    } catch (err) {
      setTestResult({ ok: false, text: err instanceof Error ? err.message : t('连接失败') });
    } finally {
      setTesting(false);
    }
  }, [embedding, sdk, t]);

  const rebuild = useCallback(async () => {
    setRebuilding(true);
    setError(null);
    try {
      await sdk.fileIndex.reindex();
      queryClient.invalidateQueries({ queryKey: ['fileIndexStatus'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('重建失败'));
    } finally {
      setRebuilding(false);
    }
  }, [sdk, queryClient, t]);

  if (!embedding) {
    return (
      <div className="rounded-lg border px-4 py-6 text-center text-xs text-muted-foreground">
        {t('正在读取文件索引设置…')}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Database className="h-4 w-4" />
            {t('嵌入模型')}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {t('文件地图用这个模型把文件摘要变成向量，让「价格表」也能找到「报价」。不启用时只按关键词搜索。')}
          </p>
        </div>
        <Switch
          checked={embedding.enabled}
          onCheckedChange={(checked) => patch({ enabled: checked })}
          aria-label={t('启用向量检索')}
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <Label className="text-xs">{t('服务商')}</Label>
          <Select
            value={embedding.provider}
            onValueChange={(value) => {
              patch({ provider: value, model: '' });
              setRemoteModels(null);
            }}
          >
            <SelectTrigger className="mt-1">
              <SelectValue placeholder={t('选择已配置的服务商')} />
            </SelectTrigger>
            <SelectContent>
              {providerNames.map((name) => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {providerNames.length === 0 && (
            <p className="mt-1 text-[0.625rem] text-muted-foreground">
              {t('还没有自定义服务商。先在上方「自定义服务商」里添加 TokenHub（Base URL 填 https://tokenhub.tencentmaas.com/v1）。')}
            </p>
          )}
        </div>

        <div>
          <div className="flex items-center justify-between">
            <Label className="text-xs">{t('模型')}</Label>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[0.625rem]"
              disabled={!providerEntry || remoteLoading}
              onClick={() => void loadRemoteModels()}
            >
              {remoteLoading ? (
                <Loader2 className="mr-1 h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="mr-1 h-3 w-3" />
              )}
              {t('拉取')}
            </Button>
          </div>
          <Input
            className="mt-1 font-mono text-xs"
            placeholder="kinfra-text-embedding-0.6b"
            value={embedding.model}
            onChange={(event) => patch({ model: event.target.value })}
            list="file-index-embedding-models"
          />
          <datalist id="file-index-embedding-models">
            {(remoteModels ?? []).map((id) => (
              <option key={id} value={id} />
            ))}
          </datalist>
          {remoteModels && remoteModels.length === 0 && (
            <p className="mt-1 text-[0.625rem] text-muted-foreground">
              {t('没有拉到模型列表，可以直接输入模型 ID。')}
            </p>
          )}
        </div>
      </div>

      <div>
        <Label className="text-xs">{t('Base URL（可选）')}</Label>
        <Input
          className="mt-1 font-mono text-xs"
          placeholder={providerEntry?.baseUrl || 'https://tokenhub.tencentmaas.com/v1'}
          value={embedding.baseUrl}
          onChange={(event) => patch({ baseUrl: event.target.value })}
        />
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void save()}>
          {t('保存')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={testing || !embedding.provider || !embedding.model}
          onClick={() => void testConnection()}
        >
          {testing && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
          {t('测试连接')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={rebuilding}
          onClick={() => void rebuild()}
        >
          {rebuilding && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
          {t('重建索引')}
        </Button>
        {testResult && (
          <span
            className={
              testResult.ok
                ? 'flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400'
                : 'flex items-center gap-1 text-xs text-destructive'
            }
          >
            {testResult.ok ? (
              <CheckCircle2 className="h-3.5 w-3.5" />
            ) : (
              <AlertCircle className="h-3.5 w-3.5" />
            )}
            {testResult.text}
          </span>
        )}
      </div>

      <div className="rounded-md border bg-muted/20 px-3 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{t('索引状态')}</span>
          <Badge variant="outline" className="text-[0.625rem]">
            {statusLabel(status?.state, t)}
          </Badge>
          {status?.embeddingModel && (
            <span className="font-mono text-[0.625rem] text-muted-foreground">
              {status.embeddingModel}
            </span>
          )}
        </div>
        <div className="mt-1 text-muted-foreground">
          {status && status.workspace
            ? t('已索引 {indexed}/{total} 个文件 · 向量 {vectorReady} 个', {
                indexed: status.indexed,
                total: status.total,
                vectorReady: status.vectorReady,
              })
            : t('打开一个工作区后开始建立索引。')}
        </div>
        {status?.error && <div className="mt-1 break-words text-destructive">{status.error}</div>}
      </div>

      <p className="text-[0.625rem] leading-relaxed text-muted-foreground/80">
        {t('文件摘要和关键词会发送到所选服务商；关闭后文件内容不会离开本机，检索也只用关键词。')}
      </p>
    </div>
  );
}

function statusLabel(state: string | undefined, t: (key: MessageKey) => string): string {
  switch (state) {
    case 'indexing':
      return t('建立中');
    case 'ready':
      return t('就绪');
    case 'error':
      return t('出错');
    default:
      return t('未开始');
  }
}
