// Tooltip — hover/focus label for icon-only controls, built on @radix-ui/react-tooltip.
// Mount one <TooltipProvider> at the app root.
// Adapted from Orca src/renderer/src/components/ui/tooltip.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from 'react';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { cx } from './class-names';
import { NO_DRAG_CLASS, handleImeSafeEscape, mergeNoDragStyle } from './overlay-guard';

export function TooltipProvider({
  delayDuration = 600,
  skipDelayDuration = 0,
  disableHoverableContent = true,
  ...props
}: ComponentPropsWithoutRef<typeof TooltipPrimitive.Provider>) {
  // Labels must not stay open through pointer hover and cover the controls they describe.
  return (
    <TooltipPrimitive.Provider
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
      disableHoverableContent={disableHoverableContent}
      {...props}
    />
  );
}

export const Tooltip = TooltipPrimitive.Root;
export const TooltipTrigger = TooltipPrimitive.Trigger;

// Tooltips do not hide the native browser view: they are small, frequent, and
// hiding the view on every hover would make it flicker.
export const TooltipContent = forwardRef<
  ElementRef<typeof TooltipPrimitive.Content>,
  ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(function TooltipContent({ className, style, side = 'top', sideOffset = 4, onEscapeKeyDown, ...props }, ref) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        ref={ref}
        side={side}
        sideOffset={sideOffset}
        className={cx('aha-ui-tooltip', NO_DRAG_CLASS, className)}
        style={mergeNoDragStyle(style)}
        onEscapeKeyDown={(event) => handleImeSafeEscape(event, onEscapeKeyDown)}
        {...props}
      />
    </TooltipPrimitive.Portal>
  );
});
