import type { DownloadSourceMode } from '@pi/types';
import type { MessageKey } from '@/i18n';

export const DOWNLOAD_SOURCE_QUERY_KEY = ['download-source'] as const;

export const DOWNLOAD_SOURCE_LABELS = {
  github: 'GitHub 官方',
  gitcode: 'GitCode 镜像',
  mirror: '自定义镜像',
} as const satisfies Record<DownloadSourceMode, MessageKey>;

/** Custom download relays are not repositories and need not serve web pages. */
export function downloadSourceProjectLinks(mode: DownloadSourceMode) {
  const gitcode = mode === 'gitcode';
  const repoUrl = `https://${gitcode ? 'gitcode.com' : 'github.com'}/PiWorkAgent/PiWork`;
  return {
    repoUrl,
    releasesUrl: `${repoUrl}/releases`,
    repoLabel: gitcode ? 'GitCode 仓库' : 'GitHub 仓库',
    releasesLabel: gitcode ? 'GitCode 发布说明' : 'GitHub 发布说明',
  } as const;
}
