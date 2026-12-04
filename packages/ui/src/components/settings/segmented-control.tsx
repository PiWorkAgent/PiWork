import { useI18n, type MessageKey } from '@/i18n';
import { cn } from '@/lib/utils';

/**
 * Segmented control — a few mutually exclusive options in one bordered strip.
 * Used by the settings pages whose choices are all visible at once (theme,
 * text size, update method), where a Select would hide the alternatives.
 */
export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: { value: T; label: MessageKey }[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
}) {
  const { t } = useI18n();
  return (
    <div className="flex rounded-md border p-0.5">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          aria-pressed={value === opt.value}
          aria-label={ariaLabel}
          onClick={() => onChange(opt.value)}
          className={cn(
            'rounded px-2.5 py-1 text-xs transition-colors',
            'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
            value === opt.value
              ? 'bg-accent font-medium text-accent-foreground'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {t(opt.label)}
        </button>
      ))}
    </div>
  );
}
