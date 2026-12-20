import { useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  DownloadSourceMode,
  DownloadSourceSettings,
  DownloadSourceState,
  ProxyMode,
  ProxySettings,
  ProxyState,
  ThemeMode,
} from '@pi/types';
import { useTheme } from '@/hooks/use-theme';
import { cn } from '@/lib/utils';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { useUIStore } from '@/stores/ui-store';
import { usePluginStore } from '@/stores/plugin-store';
import { hasUsableEditorPlugin } from '@/lib/plugin-lifecycle';
import { DOWNLOAD_SOURCE_LABELS, DOWNLOAD_SOURCE_QUERY_KEY } from '@/lib/download-source';
import { downloadSourceApi, hasProxyApi, proxyApi } from '@/lib/network-client';
import {
  useI18n,
  useLanguageStore,
  LANGUAGE_OPTIONS,
  type Language,
  type MessageKey,
} from '@/i18n';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Segmented } from './segmented-control';

const THEME_OPTIONS: { value: ThemeMode; label: MessageKey }[] = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];

const PROXY_OPTIONS: { value: ProxyMode; label: MessageKey }[] = [
  { value: 'direct', label: '直接连接' },
  { value: 'system', label: '跟随系统' },
  { value: 'manual', label: '手动配置' },
];

const DOWNLOAD_SOURCE_MODES = ['github', 'gitcode', 'mirror'] as const;

/**
 * 字号 steps. Values are multipliers on the root font size (see
 * `applyFontScale`): rem-based text and spacing scale together, so controls
 * stay proportional instead of overflowing their height at a larger size.
 */
const FONT_SCALE_OPTIONS: { value: number; label: MessageKey }[] = [
  { value: 0.9, label: '小' },
  { value: 1, label: '标准' },
  { value: 1.15, label: '大' },
  { value: 1.3, label: '特大' },
];

/** One settings line: label and hint on the left, the control on the right. */
function Row({
  label,
  hint,
  children,
  footer,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  /** Full-width content below the row — for a field the right column is too narrow for. */
  footer?: ReactNode;
}) {
  return (
    <div className="py-4">
      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0">
          <div className="text-sm font-medium">{label}</div>
          {hint && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{hint}</p>}
        </div>
        <div className="flex shrink-0 items-center">{children}</div>
      </div>
      {footer}
    </div>
  );
}

/**
 * 通用 — the settings that apply to the whole app rather than to one provider
 * or one conversation.
 *
 * Appearance and language are client preferences: they live in their own
 * stores, so each applies instantly and survives with no backend round-trip.
 * The proxy is the exception — only main can reach both network stacks — so it
 * is persisted there and re-applied on every change. Model, thinking level and
 * skill selection are deliberately absent: the composer already owns those,
 * per conversation.
 */
export function GeneralSettingsPage() {
  const { t } = useI18n();
  const { theme, setTheme, fontScale, setFontScale } = useTheme();
  const language = useLanguageStore((s) => s.language);
  const setLanguage = useLanguageStore((s) => s.setLanguage);
  const compactMode = useUIStore((s) => s.compactMode);
  const setCompactMode = useUIStore((s) => s.setCompactMode);
  const installedPlugins = usePluginStore((s) => s.installed);
  const restoreDefaultPlugin = usePluginStore((s) => s.restoreDefaultPlugin);
  const [restoringPlugin, setRestoringPlugin] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // Disabled/incompatible/crashed copies do not count — files go to the
  // system app, and the row below offers the one-click restore.
  const editorPluginReady = hasUsableEditorPlugin(installedPlugins);
  const restoreEditorPlugin = async (): Promise<void> => {
    setRestoringPlugin(true);
    setRestoreError(null);
    const result = await restoreDefaultPlugin('com.pi.editor');
    setRestoringPlugin(false);
    if (!result.ok) setRestoreError(result.error ?? t('恢复默认插件失败'));
  };

  return (
    <div className="h-full overflow-y-auto overscroll-contain px-6 py-2">
      <div className="divide-y">
        <Row label={t('外观')} hint={t('整个应用的配色，立即生效。')}>
          <Segmented
            options={THEME_OPTIONS}
            value={theme}
            onChange={setTheme}
            ariaLabel={t('外观')}
          />
        </Row>

        <Row label={t('字号')} hint={t('调整界面文字大小，立即生效。')}>
          <Segmented
            options={FONT_SCALE_OPTIONS}
            value={fontScale}
            onChange={setFontScale}
            ariaLabel={t('字号')}
          />
        </Row>

        <Row label={t('语言')} hint={t('切换后立即生效，并记住选择。')}>
          <Select
            value={language}
            onValueChange={(value: string) => setLanguage(value as Language)}
          >
            <SelectTrigger className="w-[220px]" aria-label={t('语言')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LANGUAGE_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>

        <Row label={t('紧凑模式')} hint={t('收紧消息间距，一屏看更多内容。')}>
          <Switch
            checked={compactMode}
            onCheckedChange={setCompactMode}
            aria-label={t('紧凑模式')}
          />
        </Row>

        <Row
          label={t('编辑器插件')}
          hint={t('代码文件由插件编辑器打开。没有可用的编辑器插件时，文件会用系统应用打开。')}
          footer={
            !editorPluginReady ? (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{t('没有可用的编辑器插件，打开文件会用系统应用。')}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-xs"
                  disabled={restoringPlugin}
                  onClick={() => void restoreEditorPlugin()}
                >
                  {t('恢复默认编辑器插件')}
                </Button>
                {restoreError && <span className="text-destructive">{restoreError}</span>}
              </div>
            ) : undefined
          }
        >
          <span className={cn('text-xs', editorPluginReady ? 'text-muted-foreground' : 'text-destructive')}>
            {editorPluginReady ? t('已启用') : t('不可用')}
          </span>
        </Row>

        {hasProxyApi() && (
          <>
            <ProxyRow />
            <DownloadSourceRow />
          </>
        )}
      </div>

      <p className="pb-4 pt-2 text-[0.6875rem] text-muted-foreground/70">
        {t('外观、语言、字号和网络设置保存在本机。')}
      </p>
    </div>
  );
}

/**
 * 网络代理.
 *
 * Two modes are one click; 手动配置 also needs an address, so the select only
 * becomes the saved choice once that address parses — otherwise picking it
 * would bounce straight back to the previous mode. The address commits on
 * Enter or blur, not on every keystroke: a half-typed URL is not a setting.
 */
function ProxyRow() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<ProxyMode | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [ipcError, setIpcError] = useState<string | null>(null);

  const { data } = useQuery({
    queryKey: ['network-proxy'],
    queryFn: () => proxyApi.get(),
    staleTime: 0,
  });

  const saved = data?.settings;
  // A mode picked in the UI wins until main confirms it — 手动配置 may be
  // waiting for an address.
  const activeMode = mode ?? saved?.mode ?? 'system';
  const error = ipcError ?? data?.error ?? null;

  // Adopt the saved address, including the normalised form main returns
  // (`127.0.0.1:7897` comes back as `http://127.0.0.1:7897`).
  useEffect(() => {
    setDraft(saved?.url ?? '');
  }, [saved?.url]);

  const apply = async (patch: Partial<ProxySettings>): Promise<boolean> => {
    setBusy(true);
    setIpcError(null);
    try {
      const next: ProxyState = await proxyApi.set(patch);
      queryClient.setQueryData(['network-proxy'], next);
      return next.error === null;
    } catch (err) {
      setIpcError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const changeMode = (value: string) => {
    const next = value as ProxyMode;
    setMode(next);
    // Manual needs an address first; the field below appears and applies on save.
    if (next === 'manual' && !saved?.url) return;
    void apply({ mode: next }).then((ok) => {
      if (ok) setMode(null);
    });
  };

  const saveUrl = () => {
    const url = draft.trim();
    if (!url || url === saved?.url) return;
    void apply({ mode: 'manual', url }).then((ok) => {
      if (ok) setMode(null);
    });
  };

  const hint =
    activeMode === 'manual'
      ? t('所有请求都走这个代理。支持 http、https 和 socks5，改完立即生效。')
      : activeMode === 'direct'
        ? t('所有请求直接发出，不走代理。')
        : data?.systemProxy
          ? t('跟随系统：{proxy}', { proxy: data.systemProxy })
          : t('跟随系统：系统当前没有设置代理。');

  return (
    <Row
      label={t('网络代理')}
      hint={hint}
      footer={
        <>
          {error && <p className="mt-1.5 text-[0.6875rem] text-destructive">{error}</p>}
          {activeMode === 'manual' && (
            <div className="mt-2">
              <div className="flex items-center gap-2">
                <Input
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={saveUrl}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      saveUrl();
                    }
                  }}
                  placeholder="http://127.0.0.1:7897"
                  aria-label={t('代理地址')}
                  spellCheck={false}
                  autoComplete="off"
                  className="h-8 w-[280px] font-mono text-xs"
                />
                {busy && (
                  <span className="text-[0.6875rem] text-muted-foreground">{t('保存中…')}</span>
                )}
              </div>
              <p className="mt-1.5 text-[0.6875rem] text-muted-foreground/70">
                {t('填好后按回车或点别处保存；也可以写 socks5://主机:端口。')}
              </p>
            </div>
          )}
        </>
      }
    >
      <Select value={activeMode} onValueChange={changeMode} disabled={busy}>
        <SelectTrigger className="w-[220px]" aria-label={t('网络代理')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {PROXY_OPTIONS.map((opt) => (
            <SelectItem key={opt.value} value={opt.value}>
              {t(opt.label)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Row>
  );
}

function DownloadSourceRow() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<DownloadSourceMode | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [ipcError, setIpcError] = useState<string | null>(null);

  const { data } = useQuery({
    queryKey: DOWNLOAD_SOURCE_QUERY_KEY,
    queryFn: () => downloadSourceApi.get(),
    staleTime: 0,
  });

  const saved = data?.settings;
  const activeMode = mode ?? saved?.mode ?? 'github';
  const error = ipcError ?? data?.error ?? null;

  useEffect(() => {
    setDraft(saved?.mirror ?? '');
  }, [saved?.mirror]);

  const apply = async (patch: Partial<DownloadSourceSettings>): Promise<boolean> => {
    setBusy(true);
    setIpcError(null);
    try {
      const next: DownloadSourceState = await downloadSourceApi.set(patch);
      queryClient.setQueryData(DOWNLOAD_SOURCE_QUERY_KEY, next);
      if (
        next.error === null &&
        (next.settings.mode !== saved?.mode ||
          (next.settings.mode === 'mirror' && next.settings.mirror !== saved?.mirror))
      ) {
        usePluginStore.setState({ catalog: [], registryUrl: undefined });
        void usePluginStore.getState().loadCatalog();
      }
      return next.error === null;
    } catch (err) {
      setIpcError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const changeMode = (value: string) => {
    const next = value as DownloadSourceMode;
    setMode(next);
    // Mirror needs an address first; the field below appears and applies on save.
    if (next === 'mirror' && !saved?.mirror) return;
    void apply({ mode: next }).then(() => setMode(null));
  };

  const saveMirror = () => {
    const mirror = draft.trim();
    if (!mirror || mirror === saved?.mirror) return;
    void apply({ mode: 'mirror', mirror }).then((ok) => {
      if (ok) setMode(null);
    });
  };

  const hint =
    activeMode === 'gitcode'
      ? t('从 GitCode 镜像下载安装包和官方插件；失败时不会切换下载源。')
      : activeMode === 'mirror'
        ? t('通过自定义镜像下载安装包和插件；失败时不会切换下载源。')
        : t('直接从 GitHub 下载安装包和插件。');

  return (
    <Row
      label={t('下载源')}
      hint={hint}
      footer={
        <>
          {error && <p className="mt-1.5 text-[0.6875rem] text-destructive">{error}</p>}
          {activeMode === 'mirror' && (
            <div className="mt-2">
              <div className="flex items-center gap-2">
                <Input
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={saveMirror}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      saveMirror();
                    }
                  }}
                  placeholder="https://ghfast.top"
                  aria-label={t('镜像地址')}
                  spellCheck={false}
                  autoComplete="off"
                  className="h-8 w-[280px] font-mono text-xs"
                />
                {busy && (
                  <span className="text-[0.6875rem] text-muted-foreground">{t('保存中…')}</span>
                )}
              </div>
              <p className="mt-1.5 text-[0.6875rem] text-muted-foreground/70">
                {t('填写 GitHub 镜像前缀，例如 https://ghfast.top。按回车或点别处保存后生效。')}
              </p>
            </div>
          )}
        </>
      }
    >
      <Select value={activeMode} onValueChange={changeMode} disabled={busy || !saved}>
        <SelectTrigger className="w-[220px]" aria-label={t('下载源')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {DOWNLOAD_SOURCE_MODES.map((source) => (
            <SelectItem key={source} value={source}>
              {t(DOWNLOAD_SOURCE_LABELS[source])}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Row>
  );
}
