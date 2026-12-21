import { useRef, useEffect } from 'react';
import { Folder } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n';
import {
  getVisibleMentionItems,
  parseMentionQuery,
  type MentionItem,
  type MentionTarget,
} from './mention-items';

export type { MentionItem, MentionTarget } from './mention-items';
export { getVisibleMentionItems } from './mention-items';

interface MentionMenuProps {
  items: MentionItem[];
  query: string;
  highlightedIndex: number;
  onSelect: (item: MentionItem) => void;
  loading?: boolean;
  error?: boolean;
}

const typeIcons: Record<MentionTarget, string> = {
  workspace: 'W',
  session: 'S',
  file: 'F',
  folder: 'D',
  code: 'C',
};

const typeLabels: Record<MentionTarget, MessageKey> = {
  workspace: '工作区',
  session: '会话',
  file: '文件',
  folder: '文件夹',
  code: '代码',
};

export function MentionMenu({
  items,
  query,
  highlightedIndex,
  onSelect,
  loading = false,
  error = false,
}: MentionMenuProps) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const { dir, browsing } = parseMentionQuery(query);

  // Automatically scroll the highlighted item into view
  useEffect(() => {
    if (!containerRef.current) return;
    const el = containerRef.current.querySelector(`[data-index="${highlightedIndex}"]`) as HTMLElement | null;
    el?.scrollIntoView({ block: 'nearest' });
  }, [highlightedIndex]);

  const filtered = getVisibleMentionItems(items, query);

  // Outside folder browsing an empty menu is hidden entirely (no matches is
  // not a state worth showing). While browsing, keep the header up so the
  // user can see which folder they are in and why it is empty.
  if (filtered.length === 0 && !browsing) return null;

  const grouped = filtered.reduce(
    (acc, item) => {
      if (!acc[item.type]) acc[item.type] = [];
      acc[item.type].push(item);
      return acc;
    },
    {} as Record<string, MentionItem[]>,
  );

  let idx = 0;

  return (
    <div className="absolute bottom-full left-0 mb-2 w-80 rounded-lg border bg-popover shadow-md z-50">
      {browsing && (
        <div className="flex items-center gap-1.5 border-b px-2 py-1.5 text-[0.6875rem] text-muted-foreground">
          <Folder className="h-3 w-3 shrink-0" />
          <span className="truncate font-medium">
            {dir ? `@${dir}` : t('工作区根目录')}
          </span>
        </div>
      )}
      <div ref={containerRef} className="max-h-72 overflow-y-auto p-1">
        {filtered.length === 0 ? (
          <div className="px-2 py-3 text-xs text-muted-foreground">
            {loading ? t('加载中…') : error ? t('无法读取该文件夹') : t('没有匹配的条目')}
          </div>
        ) : (
          Object.entries(grouped).map(([type, groupItems]) => (
            <div key={type}>
              <div className="px-2 py-1.5 text-[0.625rem] font-semibold uppercase text-muted-foreground">
                {typeLabels[type as MentionTarget] ? t(typeLabels[type as MentionTarget]) : type}
              </div>
              {groupItems.map((item) => {
                const currentIdx = idx++;
                const shown =
                  item.path !== undefined
                    ? `${item.path}${item.type === 'folder' ? '/' : ''}`
                    : item.label;
                return (
                  <div
                    key={item.id}
                    data-index={currentIdx}
                    className={cn(
                      'flex items-center gap-2 rounded-sm px-2 py-1.5 text-sm cursor-pointer',
                      currentIdx === highlightedIndex && 'bg-accent text-accent-foreground',
                    )}
                    onMouseDown={(e) => { e.preventDefault(); onSelect(item); }}
                  >
                    <span className="flex h-5 w-5 items-center justify-center rounded bg-muted text-[0.625rem] font-bold text-muted-foreground shrink-0">
                      {typeIcons[item.type as MentionTarget] || '?'}
                    </span>
                    <span className="font-medium truncate">@{shown}</span>
                    {item.description && (
                      <span className="ml-auto text-xs text-muted-foreground shrink-0">
                        {item.description}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
