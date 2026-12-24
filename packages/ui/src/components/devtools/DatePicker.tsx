import { useMemo, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const MONTHS = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];
const CELL_COUNT = 42;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function toIsoDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function todayIso(): string {
  return toIsoDate(new Date());
}

/** Parse a YYYY-MM-DD string as a local calendar date (no UTC shift). */
function parseIsoDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(year, month, day);
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) {
    return null;
  }
  return date;
}

type CalendarView = 'days' | 'months' | 'years';

/**
 * Compact themed date picker for the developer tools toolbar. Matches the
 * plugin's 10px/24px control scale instead of the browser's native date input,
 * with a month/date calendar, month/year jump views and a clear action.
 */
export function DatePicker({
  value,
  onChange,
  placeholder,
  title,
  rangeStart,
  rangeEnd,
  name,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  title?: string;
  /** Optional opposite bound, used to tint the days inside the active range. */
  rangeStart?: string;
  rangeEnd?: string;
  name?: string;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<CalendarView>('days');
  const [cursor, setCursor] = useState(() => {
    const parsed = parseIsoDate(value);
    const base = parsed ?? new Date();
    return { year: base.getFullYear(), month: base.getMonth() };
  });

  const today = todayIso();
  const selectedDate = parseIsoDate(value);

  const handleOpenChange = (next: boolean) => {
    if (next) {
      const base = selectedDate ?? new Date();
      setCursor({ year: base.getFullYear(), month: base.getMonth() });
      setView('days');
    }
    setOpen(next);
  };

  const cells = useMemo(() => {
    const firstWeekday = (new Date(cursor.year, cursor.month, 1).getDay() + 6) % 7;
    return Array.from({ length: CELL_COUNT }, (_, index) => {
      const date = new Date(cursor.year, cursor.month, 1 - firstWeekday + index);
      return {
        iso: toIsoDate(date),
        day: date.getDate(),
        inMonth: date.getMonth() === cursor.month,
      };
    });
  }, [cursor]);

  const decadeStart = Math.floor(cursor.year / 10) * 10;

  const shift = (amount: number) => {
    if (view === 'days') {
      setCursor((prev) => {
        const next = new Date(prev.year, prev.month + amount, 1);
        return { year: next.getFullYear(), month: next.getMonth() };
      });
    } else if (view === 'months') {
      setCursor((prev) => ({ ...prev, year: prev.year + amount }));
    } else {
      setCursor((prev) => ({ ...prev, year: prev.year + amount * 10 }));
    }
  };

  const select = (next: string) => {
    onChange(next);
    setOpen(false);
  };

  const pickDate = (iso: string) => select(iso);

  const headerLabel =
    view === 'days'
      ? `${cursor.year}年${cursor.month + 1}月`
      : view === 'months'
        ? `${cursor.year}年`
        : `${decadeStart}–${decadeStart + 11}`;
  const navTitle =
    view === 'days'
      ? { prev: '上个月', next: '下个月' }
      : view === 'months'
        ? { prev: '上一年', next: '下一年' }
        : { prev: '上一个十年', next: '下一个十年' };

  const inRange = (iso: string): boolean => {
    if (!rangeStart || !rangeEnd || rangeStart > rangeEnd) return false;
    return iso > rangeStart && iso < rangeEnd;
  };

  return (
    <div
      data-date-picker={name}
      className="inline-flex h-6 items-center rounded border border-border bg-background transition-colors focus-within:border-primary hover:border-muted-foreground/40"
    >
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            title={title ?? placeholder}
            className="inline-flex h-full items-center gap-1 rounded px-1.5 text-[10px] outline-none"
          >
            <CalendarDays className="h-3 w-3 shrink-0 text-muted-foreground" />
            <span
              className={cn(
                'whitespace-nowrap tabular-nums',
                !value && 'text-muted-foreground',
              )}
            >
              {value || placeholder}
            </span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className="w-[228px] p-2 text-[11px]"
          data-date-picker-popover=""
        >
          <div className="flex items-center justify-between gap-1">
            <button
              type="button"
              title={navTitle.prev}
              aria-label={navTitle.prev}
              onClick={() => shift(-1)}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title={view === 'days' ? '切换月份 / 年份' : view === 'months' ? '切换年份' : undefined}
              disabled={view === 'years'}
              onClick={() => setView(view === 'days' ? 'months' : 'years')}
              className="h-6 rounded px-2 text-[11px] font-medium tabular-nums hover:bg-accent disabled:cursor-default disabled:hover:bg-transparent"
            >
              {headerLabel}
            </button>
            <button
              type="button"
              title={navTitle.next}
              aria-label={navTitle.next}
              onClick={() => shift(1)}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {view === 'days' && (
            <>
              <div className="mt-1.5 grid grid-cols-7 gap-0.5 text-center text-[9px] font-medium text-muted-foreground">
                {WEEKDAYS.map((weekday) => (
                  <div key={weekday} className="flex h-5 items-center justify-center">
                    {weekday}
                  </div>
                ))}
              </div>
              <div className="mt-0.5 grid grid-cols-7 gap-0.5 text-center">
                {cells.map((cell) => {
                  const selected = cell.iso === value;
                  const isToday = cell.iso === today;
                  return (
                    <button
                      key={cell.iso}
                      type="button"
                      data-date-picker-day={cell.iso}
                      aria-label={cell.iso}
                      aria-pressed={selected}
                      onClick={() => pickDate(cell.iso)}
                      className={cn(
                        'h-6 w-full rounded text-[10px] tabular-nums transition-colors',
                        !cell.inMonth && 'text-muted-foreground/45',
                        !selected && 'hover:bg-accent',
                        inRange(cell.iso) && !selected && 'bg-accent/70 text-accent-foreground',
                        isToday && !selected && 'font-semibold text-primary ring-1 ring-inset ring-primary/35',
                        selected && 'bg-primary font-medium text-primary-foreground hover:bg-primary/90',
                      )}
                    >
                      {cell.day}
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {view === 'months' && (
            <div className="mt-2 grid grid-cols-3 gap-1">
              {MONTHS.map((monthLabel, month) => {
                const selected =
                  selectedDate !== null &&
                  selectedDate.getFullYear() === cursor.year &&
                  selectedDate.getMonth() === month;
                const isCurrent =
                  !selected &&
                  Number(today.slice(0, 4)) === cursor.year &&
                  Number(today.slice(5, 7)) - 1 === month;
                return (
                  <button
                    key={monthLabel}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setCursor((prev) => ({ ...prev, month }));
                      setView('days');
                    }}
                    className={cn(
                      'h-7 rounded text-[10px] transition-colors',
                      !selected && 'hover:bg-accent',
                      isCurrent && 'font-semibold text-primary ring-1 ring-inset ring-primary/35',
                      selected && 'bg-primary font-medium text-primary-foreground hover:bg-primary/90',
                    )}
                  >
                    {monthLabel}
                  </button>
                );
              })}
            </div>
          )}

          {view === 'years' && (
            <div className="mt-2 grid grid-cols-3 gap-1">
              {Array.from({ length: 12 }, (_, index) => decadeStart + index).map((year) => {
                const selected = selectedDate !== null && selectedDate.getFullYear() === year;
                const isCurrent = !selected && Number(today.slice(0, 4)) === year;
                return (
                  <button
                    key={year}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setCursor((prev) => ({ ...prev, year }));
                      setView('months');
                    }}
                    className={cn(
                      'h-7 rounded text-[10px] tabular-nums transition-colors',
                      !selected && 'hover:bg-accent',
                      isCurrent && 'font-semibold text-primary ring-1 ring-inset ring-primary/35',
                      selected && 'bg-primary font-medium text-primary-foreground hover:bg-primary/90',
                    )}
                  >
                    {year}
                  </button>
                );
              })}
            </div>
          )}

          <div className="mt-1.5 flex items-center justify-between border-t border-border pt-1.5 text-[10px]">
            <button
              type="button"
              title="选择今天"
              onClick={() => select(today)}
              className="rounded px-1.5 py-0.5 font-medium text-primary hover:bg-accent"
            >
              今天
            </button>
            <button
              type="button"
              title="清除日期"
              disabled={!value}
              onClick={() => select('')}
              className="rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
            >
              清除
            </button>
          </div>
        </PopoverContent>
      </Popover>
      {value && (
        <button
          type="button"
          title="清除日期"
          aria-label={`清除${placeholder}`}
          onClick={() => onChange('')}
          className="mr-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-2.5 w-2.5" />
        </button>
      )}
    </div>
  );
}
