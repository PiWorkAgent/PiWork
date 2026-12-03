import { useState } from 'react';
import { ImageOff, Maximize2, X, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { useI18n } from '@/i18n';
import type { ImageBlock } from '@pi/types';

interface ImageBlockDisplayProps {
  block: ImageBlock;
  isStreaming?: boolean;
  /** Compact thumbnail (user attachments) instead of a full inline image. */
  compact?: boolean;
}

export function ImageBlockDisplay({ block, isStreaming, compact }: ImageBlockDisplayProps) {
  const { t } = useI18n();
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [hasError, setHasError] = useState(false);
  const dataUrl = block.data
    ? `data:${block.mimeType};base64,${block.data}`
    : block.content.startsWith('data:')
      ? block.content
      : null;

  if (isStreaming && !dataUrl) {
    return (
      <div className="my-2 overflow-hidden rounded-lg border bg-muted/30">
        <div className="flex items-center gap-2 px-3 py-4">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          <span className="text-xs text-muted-foreground">{t('图片加载中…')}</span>
        </div>
      </div>
    );
  }

  if (!dataUrl || hasError) {
    return (
      <div className="my-2 flex items-center gap-2 rounded-lg border bg-muted/30 px-3 py-4">
        <ImageOff className="h-4 w-4 text-muted-foreground" />
        <span className="text-xs text-muted-foreground">{t('图片不可用')}</span>
      </div>
    );
  }

  const lightbox = (
    <Dialog open={lightboxOpen} onOpenChange={setLightboxOpen}>
      <DialogContent className="max-w-[90vw] max-h-[90vh] p-0 bg-background/95 border-none">
        <div className="relative flex items-center justify-center p-2">
          <button
            onClick={() => setLightboxOpen(false)}
            className="absolute top-2 right-2 z-10 rounded-full bg-background/60 p-1.5 hover:bg-background/80"
            aria-label={t('关闭')}
          >
            <X className="h-4 w-4" />
          </button>
          <img
            src={dataUrl}
            alt={block.content || t('附件图片')}
            className="max-w-full max-h-[85vh] object-contain rounded-md"
          />
        </div>
      </DialogContent>
    </Dialog>
  );

  // Attachments (user-sent images) stay a compact tile — the picture is one
  // click away in the lightbox, the conversation stays readable otherwise.
  if (compact) {
    return (
      <>
        <button
          type="button"
          onClick={() => setLightboxOpen(true)}
          className="my-1 flex max-w-full items-center gap-2 rounded-lg border bg-muted/30 p-1 pr-2.5 text-left hover:bg-muted/50"
          title={t('查看原图')}
        >
          <img
            src={dataUrl}
            alt={block.content || t('附件图片')}
            onError={() => setHasError(true)}
            className="max-h-14 max-w-[10rem] rounded-md object-contain"
          />
          <span className="max-w-[10rem] truncate text-xs text-muted-foreground">
            {block.content || t('附件图片')}
          </span>
        </button>
        {lightbox}
      </>
    );
  }

  return (
    <>
      <div className="my-2 overflow-hidden rounded-lg border bg-muted/30">
        <div className="group relative">
          <img
            src={dataUrl}
            alt={block.content || t('附件图片')}
            onError={() => setHasError(true)}
            className={cn(
              'max-w-full h-auto max-h-80 object-contain cursor-pointer',
              isStreaming && 'opacity-70',
            )}
            style={{
              aspectRatio: block.width && block.height
                ? `${block.width} / ${block.height}`
                : undefined,
            }}
            onClick={() => !isStreaming && setLightboxOpen(true)}
          />
          {!isStreaming && (
            <div className="absolute top-2 right-2 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
              <button
                onClick={() => setLightboxOpen(true)}
                className="rounded-md bg-background/80 p-1.5 hover:bg-background"
                aria-label={t('查看原图')}
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>

      {lightbox}
    </>
  );
}
