/**
 * Plugin marketplace / distribution contract.
 *
 * The official catalog is a static JSON index (see the final design):
 * a list of plugin entries with version + zip download URL + sha256,
 * served from a CDN, git repo or local file path for development.
 */

/** One entry of the static registry index. */
export interface MarketEntry {
  id: string;
  name: string;
  description?: string;
  version: string;
  author?: string;
  /** Zip download URL (http(s):// or absolute file path for local dev). */
  url: string;
  /**
   * Documentation URLs, declared by the index instead of derived from `url`.
   *
   * Absolute, or relative to the index they came from (the same rule as `url`).
   * The plugin center fetches these before falling back to deriving the
   * GitHub location from `url` — the derived path only exists for GitHub
   * releases, and it reaches a different host (`raw.githubusercontent.com`)
   * than the index and the zip do.
   *
   * A missing language falls back to the other one. The publisher emits these
   * for the version being offered, so the document describes that version.
   */
  readme?: { zh?: string; en?: string };
  /**
   * Hex sha256 of the zip. Required: installation aborts on mismatch, and an
   * index without it would install unverified bytes while looking like it had
   * checked them.
   */
  sha256: string;
  size?: number;
  permissions?: string[];
  /**
   * The plugin protocol version the packaged manifest declares, mirrored here
   * so the plugin center can show "needs a newer app / plugin too old" BEFORE
   * the download, not as a surprise after installing. The authoritative check
   * still happens in stageInstall against the manifest inside the zip — a
   * catalog that lies about this field does not get the plugin installed.
   */
  apiVersion?: number;
  /**
   * True for plugins maintained by this project. The registry sets it; a
   * plugin's own release index has no opinion (undefined). Used when deciding
   * what goes into the installer's offline snapshot — community plugins stay
   * online-only.
   */
  official?: boolean;
  /** Free-form registry categories, for browsing/filtering in the plugin center. */
  categories?: string[];
}

/** Shape of the static index document. */
export interface MarketIndex {
  version: number;
  updated?: string;
  plugins: MarketEntry[];
}

/**
 * Order two plugin versions the way the plugin center decides "can update".
 *
 * Returns 0 when either side is not a full `major.minor.patch`: an
 * unrecognisable version must never read as an update, because acting on that
 * comparison would offer a download for nothing. A pre-release (`1.0.0-dev.2`,
 * the market's stamped development builds) sorts below its final release.
 */
export function comparePluginVersions(a: string, b: string): number {
  const pa = parsePluginVersion(a);
  const pb = parsePluginVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] < pb.nums[i] ? -1 : 1;
  }
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

function parsePluginVersion(raw: string): { nums: [number, number, number]; pre: string | null } | null {
  const m = /^[\s=v]*(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw.trim());
  if (!m) return null;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null };
}

/** Human-readable permission metadata shown in the consent dialog. */
export interface PermissionMeta {
  key: string;
  label: string;
  description: string;
}

export const PERMISSION_META: PermissionMeta[] = [
  { key: 'storage', label: '本地存储', description: '插件私有数据目录读写(plugins-data/<id>)' },
  { key: 'notify', label: '桌面通知', description: '发送系统通知' },
  { key: 'messages', label: '会话消息', description: '往会话里发送插件消息（默认不进入 AI 上下文）' },
  { key: 'clipboard', label: '剪贴板', description: '读写系统剪贴板' },
  { key: 'browser', label: '浏览器控制', description: '驱动宿主浏览器自动化能力' },
  { key: 'network', label: '网络访问', description: '出站网络请求(按域名限定)' },
  {
    key: 'workspace.files',
    label: '工作区文件',
    description: '读写当前工作区内的文件（不能越出工作区根目录）',
  },
  {
    key: 'workspace.changes',
    label: '改动记录',
    description: '读取本次会话的 agent 改动与 git 改动，并可保留或撤销 agent 的修改',
  },
  {
    key: 'workspace.git',
    label: 'Git 提交与同步',
    description: '在当前工作区暂存全部改动并提交、切换或新建分支，推送或拉取当前分支（不会强制推送，拉取只做快进）',
  },
  { key: 'ai', label: '调用模型', description: '用你在设置里配置的默认模型生成文本（会消耗模型额度）' },
  { key: 'secrets', label: '凭据保管箱', description: '读取指定命名空间的凭据(系统钥匙串加密)' },
];

export function describePermission(permission: string): PermissionMeta {
  const base = permission.split(':')[0];
  return (
    PERMISSION_META.find((p) => p.key === base) ?? {
      key: permission,
      label: permission,
      description: '插件声明的自定义权限',
    }
  );
}

/**
 * One plugin's documentation, as the plugin center's details view needs it.
 *
 * Installed plugins read it from their own root (README.md / README.en.md /
 * PLUGIN.md). A market entry that is not installed reads the same file from
 * the GitHub repository at the release tag its `url` points at, so the
 * document describes the version on offer, not `main`.
 */
export interface PluginReadmeResult {
  ok: boolean;
  /** Markdown source of the document. */
  markdown?: string;
  /** Which file the content came from, e.g. README.md. */
  file?: string;
  /** Browser URL for "open on GitHub", when the source is known. */
  url?: string;
  error?: string;
}

/** Install progress phases reported to the renderer. */
export type InstallPhase = 'downloading' | 'verifying' | 'installing' | 'activating';

export interface InstallResult {
  ok: boolean;
  error?: string;
  pluginId?: string;
  /** The user cancelled the download; surface it neutrally, not as a failure. */
  canceled?: boolean;
}

/** Download progress for one plugin install. `total` is 0 when the server
 *  sent no Content-Length. */
export interface InstallProgress {
  received: number;
  total: number;
}

/**
 * What a local plugin package says about itself, read from the package the
 * user picked.
 *
 * A local import has no catalog entry, so the manifest inside the package is
 * the only description there is: this is what the consent dialog shows, and
 * the permissions listed here are exactly the ones the host will grant.
 */
export interface LocalPackageInfo {
  id: string;
  name: string;
  description?: string;
  version: string;
  permissions: string[];
  /** Protocol version the package declares (see `MarketEntry.apiVersion`). */
  apiVersion?: number;
  /** Package size on disk, for display. */
  size?: number;
  /**
   * Version currently installed for this id, or null on a first install.
   * The install replaces it (and keeps it for rollback, as an update does).
   */
  installedVersion?: string | null;
}
