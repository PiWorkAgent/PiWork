import type { PanelEntry } from '@/stores/panel-store';

/**
 * Built-in left-sidebar panels, shared by both apps so the left column is
 * defined once.
 *
 * `keepAlive: 'always'` is REQUIRED for these — their DOM state (expanded
 * folders, list scroll, virtualization) has to survive switching views, and
 * 'lru' would let them compete for the global LRU budget with right-side
 * plugin panels and get evicted.
 */
export const HOST_LEFT_PANELS: PanelEntry[] = [
  {
    id: 'host:sessions',
    title: '会话',
    description: '按工作区列出的历史会话，点开继续之前的对话',
    icon: 'sessions',
    source: 'host',
    keepAlive: 'always',
    region: 'left',
    order: 0,
  },
  {
    id: 'host:files',
    title: '文件',
    description: '工作区文件树，点击文件预览或编辑',
    icon: 'files',
    source: 'host',
    keepAlive: 'always',
    region: 'left',
    order: 1,
  },
];
