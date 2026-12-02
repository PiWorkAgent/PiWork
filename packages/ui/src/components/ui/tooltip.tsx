import * as React from 'react';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { cn } from '@/lib/utils';

const TooltipProvider = TooltipPrimitive.Provider;
const TooltipTrigger = TooltipPrimitive.Trigger;

/**
 * Window event the host fires when the renderer can no longer see the pointer:
 * it moved onto a native pane (a WebContentsView stacked above the DOM — those
 * swallow hover, so no `pointerleave` ever reaches the trigger) or the window
 * lost focus. Without this, a title-bar tooltip stays open after the pointer
 * leaves the DOM layer, hovering over the page it is supposed to describe.
 */
export const TOOLTIP_DISMISS_EVENT = 'pi:tooltip-dismiss';

/**
 * Radix has no imperative close, so every tooltip is controlled here and the
 * dismiss event (plus window blur) resets it. Props stay compatible with
 * `TooltipPrimitive.Root`: a caller passing `open` keeps control.
 */
function Tooltip({
  open: openProp,
  onOpenChange,
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Root>) {
  const controlled = openProp !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
  const open = controlled ? openProp : uncontrolledOpen;

  React.useEffect(() => {
    if (controlled) return;
    const dismiss = () => setUncontrolledOpen(false);
    window.addEventListener(TOOLTIP_DISMISS_EVENT, dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      window.removeEventListener(TOOLTIP_DISMISS_EVENT, dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [controlled]);

  return (
    <TooltipPrimitive.Root
      {...props}
      open={open}
      onOpenChange={(next) => {
        onOpenChange?.(next);
        if (!controlled) setUncontrolledOpen(next);
      }}
    >
      {children}
    </TooltipPrimitive.Root>
  );
}

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => (
  <TooltipPrimitive.Content
    ref={ref}
    sideOffset={sideOffset}
    className={cn(
      'z-50 overflow-hidden rounded-md border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2',
      className,
    )}
    {...props}
  />
));
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
