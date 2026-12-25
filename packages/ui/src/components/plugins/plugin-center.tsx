import { useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
import { Loader2, RefreshCw, Trash2, CircleAlert, Settings2, ChevronDown, Puzzle, Undo2, Search, Info, ExternalLink, PanelRight, PackagePlus, MoreHorizontal, Power } from 'lucide-react';
import type { InstallProgress, LocalPackageInfo, MarketEntry, PluginInfo, PluginSettingInfo } from '@pi/types';
import { describePermission, comparePluginVersions, MIN_SUPPORTED_API_VERSION, PLUGIN_PROTOCOL_VERSION } from '@pi/types';
import { pluginReadmeKey, usePluginStore } from '@/stores/plugin-store';
import { instanceIdOfTab, panelIdOfTab, pluginPanelId, usePanelStore } from '@/stores/panel-store';
import { useUIStore } from '@/stores/ui-store';
import { clearFreeze, freezeSlots } from '@/stores/overlay-freeze-store';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { useI18n, type MessageKey } from '@/i18n';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { formatBytes } from '@/lib/format';
import { electronApi } from '@/lib/electron-ipc';
import { droppedFilePaths, isOsFileDrag } from '@/lib/os-drop';

const SOURCE_LABEL: Record<string, MessageKey> = { dev: '开发', user: '已安装' };
const STATE_LABEL: Record<string, MessageKey> = {
  active: '运行中', activating: '启动中', registered: '已注册', disabled: '已禁用',
  incompatible: '不兼容', error: '错误', crashed: '已崩溃',
};

function formatSize(bytes?: number): string {
  if (!bytes) return '';
  return bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Search matches name, id and description; Chinese substrings work as-is. */
function matchesQuery(text: string | undefined, q: string): boolean {
  return (text ?? '').toLowerCase().includes(q);
}

/** Which card the details dialog describes. */
type DetailsTarget =
  | { kind: 'installed'; plugin: PluginInfo }
  | { kind: 'market'; entry: MarketEntry };

/** The plugin's user-facing panel: the first one not hidden from the rail. */
function defaultPanelOf(plugin: PluginInfo) {
  return plugin.panels.find((panel) => !panel.hidden);
}

/** A disabled/incompatible plugin has no running UI to open. */
function canOpenPlugin(plugin: PluginInfo): boolean {
  return (
    defaultPanelOf(plugin) !== undefined &&
    plugin.state !== 'disabled' &&
    plugin.state !== 'incompatible'
  );
}

/** Open the plugin's default panel in the column it declares. */
function openPluginPanel(plugin: PluginInfo): void {
  const panel = defaultPanelOf(plugin);
  if (!panel) return;
  const region = panel.region ?? 'right';
  usePanelStore.getState().openPanel(pluginPanelId(plugin.id, panel.id));
  if (region === 'left') useUIStore.getState().setSidebarOpen(true);
  else useUIStore.getState().setRightPanelOpen(true);
}

/**
 * Native views the details dialog is about to paint over. Host panels (the
 * plugin center itself) are DOM and need no freeze; every open plugin tab is
 * captured, because a split column or another tab's kept-alive view can still
 * be on screen under a window-spanning dialog.
 */
function openNativeSlotIds(): string[] {
  const state = usePanelStore.getState();
  const byId = new Map(state.panels.map((panel) => [panel.id, panel]));
  const ids: string[] = [];
  for (const region of ['right', 'left'] as const) {
    for (const key of state.openPanelIds[region]) {
      const entry = byId.get(panelIdOfTab(key));
      if (!entry?.pluginId || !entry.panelId) continue;
      const instanceId = instanceIdOfTab(key);
      ids.push(
        instanceId
          ? `${entry.pluginId}:${entry.panelId}:${instanceId}`
          : `${entry.pluginId}:${entry.panelId}`,
      );
    }
  }
  return ids;
}

/** ── Auto-generated settings form (contributes.settings) ── */
function PluginSettingsSection({ pluginId, settings }: { pluginId: string; settings: PluginSettingInfo[] }) {
  const { t } = useI18n();
  const loadPluginSettings = usePluginStore((s) => s.loadPluginSettings);
  const setPluginSetting = usePluginStore((s) => s.setPluginSetting);
  const [values, setValues] = useState<Record<string, unknown> | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open || values) return;
    loadPluginSettings(pluginId).then(setValues);
  }, [open, values, pluginId, loadPluginSettings]);

  const update = (key: string, value: unknown) => {
    setValues((v) => ({ ...(v ?? {}), [key]: value }));
    setPluginSetting(pluginId, key, value);
  };

  return (
    <div className="mt-2 rounded-md border border-dashed p-2" data-plugin-settings={pluginId}>
      <button
        type="button"
        className="flex w-full items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
        onClick={() => setOpen((o) => !o)}
      >
        <Settings2 className="h-3 w-3" />
        {t('插件设置({count})', { count: settings.length })}
        <ChevronDown className={cn('ml-auto h-3 w-3 transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="mt-2 flex flex-col gap-2.5">
          {!values && <div className="text-xs text-muted-foreground">{t('加载中…')}</div>}
          {values && settings.map((setting) => (
            <div key={setting.key} className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium">{setting.label ?? setting.key}</div>
                {setting.description ? <div className="text-[0.625rem] text-muted-foreground">{setting.description}</div> : null}
              </div>
              {setting.type === 'boolean' ? (
                <Switch
                  checked={values[setting.key] === true}
                  onCheckedChange={(checked) => update(setting.key, checked)}
                  aria-label={setting.label ?? setting.key}
                  data-setting-key={setting.key}
                />
              ) : setting.type === 'enum' && setting.options?.length ? (
                <select
                  className="h-7 rounded-md border bg-background px-2 text-xs"
                  value={String(values[setting.key] ?? '')}
                  onChange={(e) => update(setting.key, e.target.value)}
                  data-setting-key={setting.key}
                >
                  {setting.options.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                </select>
              ) : (
                <Input
                  className="h-7 w-44 text-xs"
                  type={setting.type === 'number' ? 'number' : 'text'}
                  value={String(values[setting.key] ?? '')}
                  onChange={(e) => update(setting.key, setting.type === 'number' ? Number(e.target.value) : e.target.value)}
                  data-setting-key={setting.key}
                />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** ── Plugin brand icon (plugin-provided stencil, Puzzle fallback) ── */
function PluginBrandIcon({ iconUrl, name }: { iconUrl?: string; name: string }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
    if (!iconUrl) return;
    const probe = new Image();
    probe.onerror = () => setBroken(true);
    probe.src = iconUrl;
    return () => { probe.onerror = null; };
  }, [iconUrl]);
  return (
    <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border bg-muted/40">
      {iconUrl && !broken ? (
        <span
          role="img"
          aria-label={name}
          className="bg-current text-muted-foreground"
          style={{
            width: 20,
            height: 20,
            WebkitMaskImage: `url(${iconUrl})`,
            maskImage: `url(${iconUrl})`,
            WebkitMaskSize: 'contain',
            maskSize: 'contain',
            WebkitMaskRepeat: 'no-repeat',
            maskRepeat: 'no-repeat',
            WebkitMaskPosition: 'center',
            maskPosition: 'center',
          }}
        />
      ) : (
        <Puzzle className="h-5 w-5 text-muted-foreground/50" />
      )}
    </span>
  );
}

/** ── Installed plugin row ── */
function InstalledItem({ plugin, onOpenDetails }: { plugin: PluginInfo; onOpenDetails: () => void }) {
  const { t, language } = useI18n();
  const setPluginEnabled = usePluginStore((s) => s.setPluginEnabled);
  const uninstallPlugin = usePluginStore((s) => s.uninstallPlugin);
  const installPlugin = usePluginStore((s) => s.installPlugin);
  const rollbackPlugin = usePluginStore((s) => s.rollbackPlugin);
  const catalog = usePluginStore((s) => s.catalog);
  const installPhases = usePluginStore((s) => s.installPhases);
  const installProgress = usePluginStore((s) => s.installProgress);
  const cancelInstall = usePluginStore((s) => s.cancelInstall);
  const marketErrors = usePluginStore((s) => s.marketErrors);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [keepData, setKeepData] = useState(true);
  const [busy, setBusy] = useState(false);

  // Only a plugin that actually lives in the user's plugin root can be
  // replaced, rolled back, or uninstalled there — a dev copy's directory is
  // the checkout's source tree, and removing it is never what "uninstall"
  // means. The trash button is ALWAYS visible (VS Code never hides the
  // affordance either); for a dev plugin the dialog explains instead of
  // deleting, and the backend refuses the call regardless.
  const manageable = plugin.source === 'user';
  const marketEntry = catalog.find((e) => e.id === plugin.id);
  const inMarket = marketEntry !== undefined;
  const broken = plugin.state === 'error' || plugin.state === 'crashed';
  // Update availability lives here on the installed row — installed plugins
  // are excluded from the market section below, so this badge is the only
  // place version drift shows. Dev copies are excluded from the comparison:
  // their version tracks the checkout, not the market. Semver, not string
  // inequality: a catalog older than the installed copy is a downgrade, not
  // an update.
  const updatable =
    manageable &&
    marketEntry != null &&
    comparePluginVersions(marketEntry.version, plugin.version) > 0;

  const sourceLabel = (source: string) =>
    SOURCE_LABEL[source] ? t(SOURCE_LABEL[source]) : source;
  const stateLabel = (state: string) => (STATE_LABEL[state] ? t(STATE_LABEL[state]) : state);

  // One status treatment instead of four badge variants: a dot and a short
  // label, red only when something is actually wrong.
  const status = (() => {
    if (plugin.state === 'active') {
      return { label: stateLabel(plugin.state), dot: 'bg-emerald-500', tone: 'text-muted-foreground' };
    }
    if (plugin.state === 'error' || plugin.state === 'crashed' || plugin.state === 'incompatible') {
      return { label: stateLabel(plugin.state), dot: 'bg-destructive', tone: 'text-destructive' };
    }
    if (plugin.state === 'disabled') {
      return { label: stateLabel(plugin.state), dot: 'bg-muted-foreground/40', tone: 'text-muted-foreground' };
    }
    return { label: stateLabel(plugin.state), dot: 'bg-amber-500', tone: 'text-muted-foreground' };
  })();

  return (
    <div
      data-installed-plugin={plugin.id}
      className="rounded-lg border border-border/70 px-3 py-2.5 transition-colors hover:bg-accent/30"
    >
      <div className="flex items-start gap-3">
      <PluginBrandIcon iconUrl={plugin.iconUrl} name={plugin.name} />
      <div className="min-w-0 flex-1">
        {/* Badges are divs, so this is a role=button region rather than a
            <button>: nesting block-level badges in a button is invalid HTML. */}
        <div
          role="button"
          tabIndex={0}
          onClick={onOpenDetails}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onOpenDetails();
            }
          }}
          data-plugin-details={plugin.id}
          className="cursor-pointer rounded-sm text-left focus:outline-hidden focus:ring-1 focus:ring-ring"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-medium leading-5">{plugin.name}</span>
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">v{plugin.version}</span>
            {/* The protocol the INSTALLED copy targets, same as the catalog row:
                it is what decides "update the plugin" vs "update the app", and
                it must be readable before an update is attempted. */}
            {plugin.apiVersion !== undefined ? (
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {t('协议 {version}', { version: plugin.apiVersion })}
              </span>
            ) : null}
            <span className={cn('inline-flex shrink-0 items-center gap-1.5 text-[11px]', status.tone)}>
              <span className={cn('h-1.5 w-1.5 rounded-full', status.dot)} />
              {status.label}
            </span>
            {plugin.source === 'dev' ? (
              <span className="shrink-0 text-[11px] text-muted-foreground/70">{t('开发')}</span>
            ) : null}
          </div>
          <p className="mt-0.5 truncate text-xs leading-5 text-muted-foreground">
            {plugin.description || t('暂无描述')}
          </p>
        </div>
        {plugin.shadowed?.length ? (
          // Discovery loads one copy per id and drops the rest without a word.
          // A dev root beating the user's installed copy is the normal state of
          // plugin authoring, so this is a fact to state, not an error.
          <div
            className="mt-1 flex items-start gap-1 text-[0.6875rem] leading-4 text-muted-foreground"
            data-shadowed-copy={plugin.id}
            title={plugin.shadowed.map((s) => `${s.rootPath} (v${s.version})`).join('\n')}
          >
            <Info className="mt-0.5 h-3 w-3 shrink-0" />
            <span>
              {plugin.shadowed
                .map((s) =>
                  t('{source}副本 v{version}', {
                    source: sourceLabel(s.source),
                    version: s.version,
                  }),
                )
                .join(language === 'en' ? ', ' : '、')}
              {' '}
              {t('未加载（被当前副本遮蔽）')}
            </span>
          </div>
        ) : null}
        {plugin.source === 'dev' ? (
          <div className="mt-1 text-[0.6875rem] leading-4 text-muted-foreground">
            {t('当前加载的是仓库开发副本，插件中心不能替换或卸载它。测试客户的安装/更新路径请用')}
            <span className="font-mono"> pnpm dev:desktop</span>
            {language === 'en' ? '.' : '。'}
          </div>
        ) : null}
        {plugin.error ? (
          <div className="mt-1 flex items-center gap-1 text-xs text-destructive">
            <CircleAlert className="h-3 w-3" />{plugin.error}
          </div>
        ) : null}
        {/* An install/update/rollback failure on an INSTALLED plugin has no
            catalog row to land on — without this it looks like the button did
            nothing (e.g. an update refused for under-reported permissions). */}
        {marketErrors[plugin.id] ? (
          <div className="mt-1 flex items-center gap-1 text-xs text-destructive" data-market-error>
            <CircleAlert className="h-3 w-3" />{marketErrors[plugin.id]}
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {/* Update goes through the market row's InstallButton so the
            permission-consent dialog applies to updates too — a new version
            may declare new permissions. */}
        {updatable && marketEntry ? (
          <InstallButton
            entry={marketEntry}
            phase={installPhases[plugin.id]}
            progress={installProgress[plugin.id]}
            installed
            updatable
            onInstall={() => installPlugin(plugin.id)}
            onCancel={() => void cancelInstall(plugin.id)}
          />
        ) : null}
        {canOpenPlugin(plugin) ? (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={() => openPluginPanel(plugin)}
            data-plugin-open={plugin.id}
          >
            <PanelRight className="mr-1 h-3 w-3" />{t('打开')}
          </Button>
        ) : null}
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={t('更多操作')}>
                  <MoreHorizontal className="h-4 w-4 text-muted-foreground" />
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side="left">{t('更多操作')}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem onClick={onOpenDetails}>
              <Info className="mr-2 h-3.5 w-3.5" />{t('详情')}
            </DropdownMenuItem>
            {broken && inMarket ? (
              <DropdownMenuItem
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  void installPlugin(plugin.id).finally(() => setBusy(false));
                }}
              >
                <RefreshCw className="mr-2 h-3.5 w-3.5" />{t('重装')}
              </DropdownMenuItem>
            ) : null}
            {plugin.previousVersion ? (
              <DropdownMenuItem
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  void rollbackPlugin(plugin.id).finally(() => setBusy(false));
                }}
              >
                <Undo2 className="mr-2 h-3.5 w-3.5" />
                {t('回到 v{version}', { version: plugin.previousVersion })}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              disabled={busy || plugin.state === 'incompatible'}
              onClick={() => {
                setBusy(true);
                setPluginEnabled(plugin.id, plugin.state === 'disabled').finally(() => setBusy(false));
              }}
            >
              <Power className="mr-2 h-3.5 w-3.5" />
              {plugin.state === 'disabled' ? t('启用') : t('停用')}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onClick={() => setConfirmOpen(true)}
            >
              <Trash2 className="mr-2 h-3.5 w-3.5" />{t('卸载')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      </div>

      {/* Uninstall dialog — two variants.
        * user copy: confirm, with data retention opt-out.
        * dev copy: never deletes. The dialog explains where the plugin really
        * lives and what removal would actually mean — the affordance stays
        * visible (hiding it just made "how do I uninstall" undiscoverable),
        * but the repo source tree is not what a dialog gets to rm. */}
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="max-w-sm">
          {manageable ? (
            <>
              <DialogHeader>
                <DialogTitle>{t('卸载「{name}」?', { name: plugin.name })}</DialogTitle>
                <DialogDescription>
                  {t('将删除插件代码目录。插件数据默认保留,重装后可恢复。')}
                </DialogDescription>
              </DialogHeader>
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={keepData} onCheckedChange={setKeepData} aria-label={t('保留插件数据')} />
                {t('保留插件数据(plugins-data/{id})', { id: plugin.id })}
              </label>
              <DialogFooter>
                <Button variant="ghost" size="sm" onClick={() => setConfirmOpen(false)}>{t('取消')}</Button>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={async () => {
                    setConfirmOpen(false);
                    setBusy(true);
                    await uninstallPlugin(plugin.id, keepData);
                    setBusy(false);
                  }}
                >
                  {t('卸载')}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>{t('「{name}」是开发副本', { name: plugin.name })}</DialogTitle>
                <DialogDescription>
                  {t('它直接运行自插件源码目录(checkout),不是安装副本,因此没有"卸载"可言。要移除:把 PI_DEV_PLUGINS 指向别的 checkout;只想停用的话,用这一行右侧菜单里的「停用」就够了。')}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="secondary" size="sm" onClick={() => setConfirmOpen(false)}>{t('知道了')}</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * Catalog row. Only ever rendered for entries that are NOT installed — the
 * market section excludes installed ids, so the「已安装/可更新」badges this
 * row used to carry live on the installed row instead, and each plugin
 * appears in exactly one section. While an install runs the phase spinner
 * takes the button's place; on success the row migrates to the installed
 * section above.
 */
function CatalogItem({ entry, onOpenDetails }: { entry: MarketEntry; onOpenDetails: () => void }) {
  const { t } = useI18n();
  const installPhases = usePluginStore((s) => s.installPhases);
  const installProgress = usePluginStore((s) => s.installProgress);
  const cancelInstall = usePluginStore((s) => s.cancelInstall);
  const marketErrors = usePluginStore((s) => s.marketErrors);
  const installPlugin = usePluginStore((s) => s.installPlugin);

  const phase = installPhases[entry.id];
  const progress = installProgress[entry.id];
  const error = marketErrors[entry.id];

  // Catalog-level apiVersion pre-check (stageInstall enforces the same range
  // against the manifest inside the zip and stays authoritative — the index
  // could lie). Saying why beats offering a button that only fails after the
  // download. Old indexes without apiVersion are simply not checked here.
  const outOfRange =
    entry.apiVersion !== undefined &&
    (entry.apiVersion < MIN_SUPPORTED_API_VERSION || entry.apiVersion > PLUGIN_PROTOCOL_VERSION);
  const rangeNote =
    entry.apiVersion === undefined
      ? null
      : entry.apiVersion < MIN_SUPPORTED_API_VERSION
        ? t('插件协议过旧({version},本机支持 {min}–{max}),请找作者更新', {
            version: entry.apiVersion,
            min: MIN_SUPPORTED_API_VERSION,
            max: PLUGIN_PROTOCOL_VERSION,
          })
        : t('插件比客户端新({version},本机支持 {min}–{max}),请升级客户端', {
            version: entry.apiVersion,
            min: MIN_SUPPORTED_API_VERSION,
            max: PLUGIN_PROTOCOL_VERSION,
          });

  return (
    <div
      data-catalog-plugin={entry.id}
      className="rounded-lg border border-border/70 px-3 py-2.5 transition-colors hover:bg-accent/30"
    >
      <div className="flex items-start gap-3">
      {/* The catalog has no icon URL; an initial keeps the row rhythm without
          repeating the same fallback glyph down the whole list. */}
      <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border bg-muted/40 text-xs font-medium text-muted-foreground">
        {entry.name.trim().slice(0, 1) || <Puzzle className="h-5 w-5 text-muted-foreground/50" />}
      </span>
      <div className="min-w-0 flex-1">
        {/* Badges are divs: role=button region, not a <button>. */}
        <div
          role="button"
          tabIndex={0}
          onClick={onOpenDetails}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onOpenDetails();
            }
          }}
          data-plugin-details={entry.id}
          className="cursor-pointer rounded-sm text-left focus:outline-hidden focus:ring-1 focus:ring-ring"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-medium leading-5">{entry.name}</span>
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">v{entry.version}</span>
            {outOfRange ? <Badge variant="destructive" className="shrink-0 text-[10px]">{rangeNote}</Badge> : null}
          </div>
          <p className="mt-0.5 line-clamp-2 text-xs leading-5 text-muted-foreground">
            {entry.description || t('暂无描述')}
          </p>
          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground/80">
            {entry.apiVersion !== undefined ? <span>{t('协议 {version}', { version: entry.apiVersion })}</span> : null}
            {entry.apiVersion !== undefined && entry.size ? <span>·</span> : null}
            {entry.size ? <span>{formatSize(entry.size)}</span> : null}
          </div>
        </div>
        {error ? (
          <div className="mt-1 flex items-center gap-1 text-xs text-destructive">
            <CircleAlert className="h-3 w-3 shrink-0" />{error}
          </div>
        ) : null}
      </div>
      {outOfRange ? null : (
        <InstallButton
          entry={entry}
          phase={phase}
          progress={progress}
          installed={false}
          updatable={false}
          onInstall={() => installPlugin(entry.id)}
          onCancel={() => void cancelInstall(entry.id)}
        />
      )}
      </div>
    </div>
  );
}

/**
 * Consent for a local .zip.
 *
 * A package the user picked has no market entry, so everything shown here —
 * name, version, permissions — was read out of the package's own manifest.
 * The warning says so plainly: nothing verified where the file came from, and
 * the permissions below are exactly what the host will enforce after install.
 */
function LocalInstallDialog({
  info,
  onCancel,
  onInstall,
}: {
  info: LocalPackageInfo;
  onCancel: () => void;
  /** Resolves to an error message, or null once installed. */
  onInstall: () => Promise<string | null>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onCancel(); }}>
      <DialogContent className="max-w-sm" data-plugin-import-dialog={info.id}>
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2 pr-6">
            <span className="truncate">{t('安装本地插件「{name}」', { name: info.name })}</span>
            <span className="shrink-0 text-xs font-normal text-muted-foreground">v{info.version}</span>
          </DialogTitle>
          <DialogDescription className="text-xs">
            {info.installedVersion
              ? t('v{version} 将被替换(旧版本保留,可回滚)', { version: info.installedVersion })
              : t('{id} · 首次安装', { id: info.id })}
          </DialogDescription>
        </DialogHeader>

        <div className="flex max-h-[55vh] flex-col gap-2 overflow-y-auto py-1">
          {info.description ? (
            <p className="text-xs text-muted-foreground">{info.description}</p>
          ) : null}
          {info.permissions.length > 0 ? (
            info.permissions.map((permission) => {
              const meta = describePermission(permission);
              return (
                <div key={permission} className="flex items-start gap-2 rounded-md border p-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium">
                      {meta.label}
                      <span className="ml-1.5 text-[0.625rem] font-normal text-muted-foreground">{permission}</span>
                    </div>
                    <div className="text-xs text-muted-foreground">{meta.description}</div>
                  </div>
                </div>
              );
            })
          ) : (
            <div className="text-xs text-muted-foreground">{t('该插件未声明任何权限。')}</div>
          )}
          <div className="flex items-start gap-1.5 rounded-md border border-dashed p-2 text-[0.6875rem] leading-4 text-muted-foreground">
            <CircleAlert className="mt-0.5 h-3 w-3 shrink-0" />
            <span>{t('本地安装不经过市场校验,请只安装来源可信的插件包。')}</span>
          </div>
          {error ? (
            <div className="flex items-start gap-1 text-xs text-destructive">
              <CircleAlert className="mt-0.5 h-3 w-3 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onCancel}>{t('取消')}</Button>
          <Button
            size="sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              const failure = await onInstall();
              // On success the parent drops this item from the queue and the
              // dialog unmounts; only a failure keeps it on screen.
              if (failure) {
                setBusy(false);
                setError(failure);
              }
            }}
          >
            {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
            {t('确认安装')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function InstallButton({
  entry, phase, progress, installed, updatable, onInstall, onCancel,
}: {
  entry: MarketEntry;
  phase?: string;
  progress?: InstallProgress;
  installed: boolean;
  updatable: boolean;
  onInstall: () => void;
  onCancel?: () => void;
}) {
  const { t } = useI18n();
  const [consentOpen, setConsentOpen] = useState(false);

  if (phase) {
    // A slow link otherwise showed an indefinite "下载中" with no evidence of
    // progress and no way out.
    const percent =
      progress && progress.total > 0
        ? Math.min(100, Math.max(0, Math.floor((progress.received / progress.total) * 100)))
        : null;
    return (
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        <span>
          {phase === 'downloading'
            ? percent != null
              ? t('下载中 {percent}%', { percent })
              : progress && progress.received > 0
                ? t('下载中 {size}', { size: formatBytes(progress.received) })
                : t('下载中')
            : phase === 'verifying'
              ? t('校验中')
              : phase === 'installing'
                ? t('安装中')
                : t('启动中')}
        </span>
        {phase === 'downloading' && onCancel ? (
          <button
            type="button"
            onClick={onCancel}
            className="ml-0.5 underline underline-offset-2 hover:text-foreground"
          >
            {t('取消')}
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <>
      <Button
        size="sm"
        variant={installed ? (updatable ? 'default' : 'secondary') : 'default'}
        onClick={() => setConsentOpen(true)}
        data-install-trigger={entry.id}
      >
        {installed ? (updatable ? t('更新') : t('重装')) : t('安装')}
      </Button>

      {/* Permission consent dialog */}
      <Dialog open={consentOpen} onOpenChange={setConsentOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('安装「{name}」', { name: entry.name })}</DialogTitle>
            <DialogDescription>
              {t('该插件声明以下权限,安装后即可使用:')}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 py-1">
            {(entry.permissions?.length ? entry.permissions : []).map((p) => {
              const meta = describePermission(p);
              return (
                <div key={p} className="flex items-start gap-2 rounded-md border p-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium">{meta.label}<span className="ml-1.5 text-[0.625rem] font-normal text-muted-foreground">{p}</span></div>
                    <div className="text-xs text-muted-foreground">{meta.description}</div>
                  </div>
                </div>
              );
            })}
            {!entry.permissions?.length && <div className="text-xs text-muted-foreground">{t('该插件未声明任何权限。')}</div>}
          </div>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setConsentOpen(false)}>{t('取消')}</Button>
            <Button
              size="sm"
              onClick={() => {
                setConsentOpen(false);
                onInstall();
              }}
            >
              {t('确认安装')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A local package the user picked, waiting for consent. */
interface PendingImport {
  path: string;
  info: LocalPackageInfo;
}

/**
 * Plugin center — two sections over one join of installed × market:
 * 「已安装」 first (enable / disable / uninstall / update), then「市场可用」
 * — every catalog entry NOT installed, installable with permission consent.
 * The search box filters both sections in place; it is a filter over what
 * is on screen, not a mode flip, so installing never yanks the list out
 * from under you. An empty query shows everything, which is what a fresh
 * install needs: zero installed plugins opens straight onto a browsable
 * market instead of an empty list behind a search box.
 *
 * A third source sits above both sections: a local .zip (dropped here or
 * picked from disk), installed through the same staging → validate → atomic
 * replace pipeline, with consent built from the package's own manifest — a
 * machine that cannot reach the market can still install what it already has.
 */
export function PluginCenter() {
  const { t } = useI18n();
  const installed = usePluginStore((s) => s.installed);
  const catalog = usePluginStore((s) => s.catalog);
  const catalogLoading = usePluginStore((s) => s.catalogLoading);
  const catalogError = usePluginStore((s) => s.catalogError);
  const registryUrl = usePluginStore((s) => s.registryUrl);
  const loadCatalog = usePluginStore((s) => s.loadCatalog);
  const installPhases = usePluginStore((s) => s.installPhases);
  const inspectLocalPlugin = usePluginStore((s) => s.inspectLocalPlugin);
  const installFromFile = usePluginStore((s) => s.installFromFile);
  const [query, setQuery] = useState('');
  const [details, setDetails] = useState<DetailsTarget | null>(null);
  const [pendingImports, setPendingImports] = useState<PendingImport[]>([]);
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const [dropActive, setDropActive] = useState(false);
  const dropDepth = useRef(0);
  const frozenRef = useRef(false);

  useEffect(() => {
    loadCatalog();
  }, [loadCatalog]);

  /**
   * Freeze BEFORE a window-spanning dialog paints. A dialog over a live native
   * pane is covered by it (CLAUDE.md); the frozen bitmap is what the pane shows
   * instead. Freezing afterwards would flash the real view. The column stays
   * frozen while ANY such dialog is open (details or an import consent) and
   * thaws when the last one closes — the effect below reads exactly that.
   */
  const ensureFrozen = async () => {
    if (frozenRef.current) return;
    await freezeSlots(openNativeSlotIds());
    frozenRef.current = true;
  };

  const showDetails = async (target: DetailsTarget) => {
    await ensureFrozen();
    setDetails(target);
  };

  const closeDetails = () => setDetails(null);

  const dialogsOpen = details !== null || pendingImports.length > 0;
  useEffect(() => {
    if (dialogsOpen || !frozenRef.current) return;
    frozenRef.current = false;
    clearFreeze();
  }, [dialogsOpen]);

  // Switching away with a dialog open must not leave the column frozen.
  useEffect(
    () => () => {
      if (frozenRef.current) clearFreeze();
    },
    [],
  );

  /**
   * Inspect every dropped/picked path, then open consent for the ones that are
   * actually plugin packages. A bad file is reported in place instead of
   * being silently skipped — "I dropped it and nothing happened" is the
   * failure mode this list exists to prevent.
   */
  const handleImportPaths = async (paths: string[]) => {
    if (paths.length === 0) return;
    const accepted: PendingImport[] = [];
    const errors: string[] = [];
    for (const source of [...new Set(paths)]) {
      const result = await inspectLocalPlugin(source);
      if (result.ok && result.info) {
        accepted.push({ path: source, info: result.info });
      } else {
        errors.push(
          t('无法读取「{name}」:{error}', {
            name: source.split(/[\\/]/).pop() || source,
            error: result.error ?? t('未知错误'),
          }),
        );
      }
    }
    setImportErrors([...new Set(errors)]);
    if (accepted.length === 0) return;
    // The consent dialog spans the window; freeze first so nothing flashes.
    setDetails(null);
    await ensureFrozen();
    setPendingImports((current) => [...current, ...accepted]);
  };

  const pickPackage = async () => {
    const api = electronApi();
    if (!api) return;
    try {
      const result = (await api.invoke('pi:dialog:openFile', {
        filters: [{ name: t('插件包 (.zip)'), extensions: ['zip'] }],
        properties: ['openFile', 'multiSelections'],
      })) as { canceled?: boolean; filePaths?: string[] } | undefined;
      if (!result || result.canceled) return;
      await handleImportPaths(result.filePaths ?? []);
    } catch (err) {
      setImportErrors([err instanceof Error ? err.message : String(err)]);
    }
  };

  // OS file drops land on the panel body (this is a DOM host panel, not a
  // native view). Every handler stops propagation: the panel host's own drop
  // target would otherwise open the zip as a preview instead of importing it.
  const onDragEnter = (event: ReactDragEvent<HTMLElement>) => {
    if (!isOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dropDepth.current += 1;
    setDropActive(true);
  };
  const onDragOver = (event: ReactDragEvent<HTMLElement>) => {
    if (!isOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (event: ReactDragEvent<HTMLElement>) => {
    if (!isOsFileDrag(event.dataTransfer)) return;
    event.stopPropagation();
    dropDepth.current = Math.max(0, dropDepth.current - 1);
    if (dropDepth.current === 0) setDropActive(false);
  };
  const onDrop = (event: ReactDragEvent<HTMLElement>) => {
    if (!isOsFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dropDepth.current = 0;
    setDropActive(false);
    void handleImportPaths(droppedFilePaths(event.dataTransfer));
  };

  const q = query.trim().toLowerCase();
  const searching = q.length > 0;

  const sortedInstalled = useMemo(
    () => [...installed].sort((a, b) => a.name.localeCompare(b.name)),
    [installed],
  );

  const visibleInstalled = useMemo(
    () =>
      searching
        ? sortedInstalled.filter((p) => [p.name, p.id, p.description].some((text) => matchesQuery(text, q)))
        : sortedInstalled,
    [searching, sortedInstalled, q],
  );

  // Market order is the catalog's array order — the registry writes it
  // (official first), and for an official index that order IS the
  // recommendation ranking.
  const visibleMarket = useMemo(() => {
    const installedIds = new Set(installed.map((p) => p.id));
    return catalog.filter(
      (e) =>
        !installedIds.has(e.id) &&
        (!searching || [e.name, e.id, e.description].some((text) => matchesQuery(text, q))),
    );
  }, [catalog, installed, searching, q]);

  return (
    <div
      className={cn(
        'relative h-full overflow-auto p-3',
        dropActive && 'ring-2 ring-inset ring-primary/40',
      )}
      data-panel-kind="plugin-center"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* Sticky, so the feedback stays visible wherever the list is scrolled. */}
      {dropActive ? (
        <div className="sticky top-0 z-20 -mx-3 -mt-3 mb-2 bg-primary/10 px-3 py-2 text-center text-xs font-medium text-primary backdrop-blur">
          {t('松开以安装插件包')}
        </div>
      ) : null}

      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('插件中心')}</h3>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => loadCatalog(true)} aria-label={t('刷新市场')}>
              <RefreshCw className={cn('h-3.5 w-3.5', catalogLoading && 'animate-spin')} />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t('刷新市场')}</TooltipContent>
        </Tooltip>
      </div>

      {/* Which index the install/update buttons read. A stale local market is
          exactly how "更新" silently does nothing useful. */}
      {registryUrl ? (
        <div className="-mt-1 mb-2 truncate text-[0.625rem] text-muted-foreground" title={registryUrl} data-market-registry>
          {t('市场: {url}', { url: registryUrl })}
        </div>
      ) : null}

      <div className="mb-3 flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('搜索插件…')}
            className="h-8 pl-7 text-xs"
            aria-label={t('搜索插件')}
            data-market-search
          />
        </div>
        {/* Local import: a plugin repo's release zip is the same artifact the
            market installs, so a file the user already has needs no market.
            The whole panel is the drop target, so this stays a plain button. */}
        <Button
          variant="outline"
          size="sm"
          className={cn(
            'h-8 shrink-0 gap-1.5 px-2.5 text-xs',
            dropActive && 'border-primary bg-primary/10 text-primary',
          )}
          onClick={() => void pickPackage()}
          data-plugin-import
          title={t('也可以把插件 .zip 直接拖进来')}
        >
          <PackagePlus className="h-3.5 w-3.5" />
          {t('本地安装')}
        </Button>
      </div>

      {importErrors.length > 0 ? (
        <div className="mb-2 rounded-lg border border-destructive/40 p-2" data-plugin-import-errors>
          {importErrors.map((message) => (
            <div key={message} className="flex items-start gap-1 text-[0.6875rem] leading-4 text-destructive">
              <CircleAlert className="mt-0.5 h-3 w-3 shrink-0" />
              <span className="min-w-0 break-words">{message}</span>
            </div>
          ))}
          <button
            type="button"
            className="mt-1 text-[0.6875rem] text-muted-foreground underline underline-offset-2 hover:text-foreground"
            onClick={() => setImportErrors([])}
          >
            {t('知道了')}
          </button>
        </div>
      ) : null}

      {visibleInstalled.length > 0 && (
        <section className="mb-3">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t('已安装({count})', { count: visibleInstalled.length })}
          </h3>
          <div className="flex flex-col gap-1.5">
            {visibleInstalled.map((plugin) => (
              <InstalledItem
                key={plugin.id}
                plugin={plugin}
                onOpenDetails={() => void showDetails({ kind: 'installed', plugin })}
              />
            ))}
          </div>
        </section>
      )}

      {/* The market section carries its own failure/loading states — a catalog
          error must not take the installed list down with it. */}
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {searching
            ? t('市场结果({count})', { count: visibleMarket.length })
            : t('市场可用({count})', { count: visibleMarket.length })}
        </h3>
        {catalogError ? (
          <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
            {t('市场加载失败:{error}', { error: catalogError })}
          </div>
        ) : catalogLoading ? (
          <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
            {t('市场加载中…')}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {visibleMarket.map((entry) => (
              <CatalogItem
                key={entry.id}
                entry={entry}
                onOpenDetails={() => void showDetails({ kind: 'market', entry })}
              />
            ))}
            {!searching && visibleMarket.length === 0 && (
              <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
                {catalog.length > 0 ? t('市场里的插件均已安装') : t('市场目录为空')}
              </div>
            )}
            {searching && visibleInstalled.length === 0 && visibleMarket.length === 0 && (
              <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
                {t('没有匹配「{query}」的插件', { query: query.trim() })}
              </div>
            )}
          </div>
        )}
      </section>

      {Object.keys(installPhases).length > 0 && (
        <div className="mt-3 text-center text-[0.625rem] text-muted-foreground">
          {t('安装进行中:{names}', { names: Object.keys(installPhases).join(', ') })}
        </div>
      )}

      {pendingImports[0] ? (
        <LocalInstallDialog
          info={pendingImports[0].info}
          onCancel={() => setPendingImports((current) => current.slice(1))}
          onInstall={async () => {
            const item = pendingImports[0];
            if (!item) return null;
            const result = await installFromFile(item.path, item.info.id);
            if (!result.ok) return result.error ?? t('安装失败');
            setPendingImports((current) => current.slice(1));
            return null;
          }}
        />
      ) : null}

      {details ? <PluginDetailsDialog target={details} onClose={closeDetails} /> : null}
    </div>
  );
}

/**
 * The card, expanded: what the plugin is (README), what it may do
 * (permissions), what it contributes (panels/tools/commands), and — for an
 * installed copy — a button that opens its default panel.
 */
function PluginDetailsDialog({
  target,
  onClose,
}: {
  target: DetailsTarget;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const plugin = target.kind === 'installed' ? target.plugin : undefined;
  const entry = target.kind === 'market' ? target.entry : undefined;
  const id = plugin?.id ?? entry?.id ?? '';
  const name = plugin?.name ?? entry?.name ?? '';
  const version = plugin?.version ?? entry?.version ?? '';
  const description = plugin?.description ?? entry?.description ?? '';
  const permissions = plugin?.permissions ?? entry?.permissions ?? [];
  const panel = plugin ? defaultPanelOf(plugin) : undefined;
  const mutedPlugins = usePluginStore((s) => s.mutedPlugins);
  const setPluginMuted = usePluginStore((s) => s.setPluginMuted);
  const setPluginEnabled = usePluginStore((s) => s.setPluginEnabled);
  const sourceText = (source: string) => {
    const key = SOURCE_LABEL[source];
    return key ? t(key) : source;
  };
  const stateText = (state: string) => {
    const key = STATE_LABEL[state];
    return key ? t(key) : state;
  };
  const meta = entry
    ? [
        entry.size ? formatSize(entry.size) : '',
        entry.apiVersion !== undefined ? t('协议 {version}', { version: entry.apiVersion }) : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : plugin
      ? `${sourceText(plugin.source)} · ${stateText(plugin.state)}`
      : '';

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-2xl" data-plugin-dialog={id}>
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2 pr-6">
            <span className="truncate">{name}</span>
            <span className="shrink-0 text-xs font-normal text-muted-foreground">v{version}</span>
          </DialogTitle>
          <DialogDescription className="text-xs">{meta}</DialogDescription>
        </DialogHeader>

        <div className="max-h-[70vh] space-y-4 overflow-y-auto pr-1">
          <p className="text-sm text-muted-foreground">{description || t('暂无描述')}</p>

          {permissions.length > 0 ? (
            <section>
              <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t('权限')}
              </h4>
              <div className="flex flex-col gap-1.5">
                {permissions.map((permission) => {
                  const info = describePermission(permission);
                  return (
                    <div key={permission} className="rounded-md border p-2">
                      <div className="text-xs font-medium">
                        {info.label}
                        <span className="ml-1.5 text-[0.625rem] font-normal text-muted-foreground">
                          {permission}
                        </span>
                      </div>
                      <div className="text-xs text-muted-foreground">{info.description}</div>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {plugin ? (
            <div
              className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
              data-plugin-contributions={id}
            >
              <span>{t('面板 {count}', { count: plugin.panels.length })}</span>
              <span>{t('工具 {count}', { count: plugin.tools.length })}</span>
              <span>{t('命令 {count}', { count: plugin.commands.length })}</span>
              {plugin.settings?.length ? (
                <span>{t('设置 {count}', { count: plugin.settings.length })}</span>
              ) : null}
            </div>
          ) : null}

          {plugin?.error ? <div className="text-xs text-destructive">{plugin.error}</div> : null}

          {/* Runtime switches that used to sit in the list row: they describe
              the plugin's behaviour, so they belong with its details. */}
          {plugin ? (
            <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
              <div className="text-xs">{t('启用插件')}</div>
              <Switch
                checked={plugin.state !== 'disabled'}
                disabled={plugin.state === 'incompatible'}
                onCheckedChange={(checked) => void setPluginEnabled(plugin.id, checked)}
                aria-label={t('启用/禁用 {name}', { name: plugin.name })}
              />
            </div>
          ) : null}
          {plugin && plugin.permissions.includes('messages') ? (
            <div
              className="flex items-center justify-between gap-3 rounded-md border px-3 py-2"
              data-plugin-messages-mute={plugin.id}
            >
              <div className="text-xs">{t('在会话里显示插件消息')}</div>
              <Switch
                checked={!mutedPlugins.includes(plugin.id)}
                onCheckedChange={(checked) => void setPluginMuted(plugin.id, !checked)}
                aria-label={t('在会话里显示插件消息')}
                data-plugin-messages-mute-switch={plugin.id}
              />
            </div>
          ) : null}
          {plugin?.settings?.length ? (
            <PluginSettingsSection pluginId={plugin.id} settings={plugin.settings} />
          ) : null}

          <section>
            <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t('文档')}
            </h4>
            <div className="rounded-md border p-3" data-plugin-readme={id}>
              <ReadmeBody kind={target.kind} id={id} version={version} language={language} />
            </div>
          </section>
        </div>

        <DialogFooter>
          {plugin ? (
            panel ? (
              canOpenPlugin(plugin) ? (
                <Button
                  size="sm"
                  onClick={() => {
                    onClose();
                    openPluginPanel(plugin);
                  }}
                  data-plugin-open={id}
                >
                  <PanelRight className="mr-1 h-3.5 w-3.5" />{t('打开插件')}
                </Button>
              ) : (
                <span className="self-center text-xs text-muted-foreground">
                  {t('插件未启用，先启用后再打开')}
                </span>
              )
            ) : (
              <span className="self-center text-xs text-muted-foreground">
                {t('该插件没有可打开的界面')}
              </span>
            )
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * README for whichever copy the dialog is about: an installed plugin reads
 * its own root, a market entry reads its GitHub release tag. Both go through
 * the store so reopening the dialog does not refetch.
 */
function ReadmeBody({
  kind,
  id,
  version,
  language,
}: {
  kind: DetailsTarget['kind'];
  id: string;
  version: string;
  language: 'zh' | 'en';
}) {
  const { t } = useI18n();
  const key = pluginReadmeKey(kind, id, version, language);
  const state = usePluginStore((s) => s.readmes[key]);
  const loadReadme = usePluginStore((s) => s.loadReadme);

  useEffect(() => {
    void loadReadme(kind, id, version, language);
  }, [loadReadme, kind, id, version, language]);

  if (!state || state.loading) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {t('文档加载中…')}
      </div>
    );
  }

  const result = state.result;
  if (!result?.ok) {
    return (
      <div className="space-y-1.5 text-xs text-muted-foreground">
        <div>{t('文档加载失败：{error}', { error: result?.error || t('未知错误') })}</div>
        {result?.url ? (
          <a
            href={result.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-primary underline underline-offset-2"
          >
            <ExternalLink className="h-3 w-3" />
            {t('在 GitHub 打开')}
          </a>
        ) : null}
      </div>
    );
  }

  return <MarkdownContent content={result.markdown ?? ''} />;
}
