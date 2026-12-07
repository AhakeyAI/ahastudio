// Popover — non-modal floating surface built on @radix-ui/react-popover.
// Adapted from Orca src/renderer/src/components/ui/popover.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { cx } from './class-names';
import { BrowserHideGuard, NO_DRAG_CLASS, handleImeSafeEscape, mergeNoDragStyle } from './overlay-guard';

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverAnchor = PopoverPrimitive.Anchor;
export const PopoverClose = PopoverPrimitive.Close;

export interface PopoverContentProps extends ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> {
  /** Edge-to-edge content that brings its own padding (lists, pickers). */
  flush?: boolean;
}

export const PopoverContent = forwardRef<ElementRef<typeof PopoverPrimitive.Content>, PopoverContentProps>(
  function PopoverContent(
    { className, style, children, align = 'center', sideOffset = 4, flush = false, onEscapeKeyDown, ...props },
    ref,
  ) {
    return (
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          ref={ref}
          align={align}
          sideOffset={sideOffset}
          data-flush={flush || undefined}
          className={cx('aha-ui-popover', NO_DRAG_CLASS, className)}
          style={mergeNoDragStyle(style)}
          onEscapeKeyDown={(event) => handleImeSafeEscape(event, onEscapeKeyDown)}
          {...props}
        >
          <BrowserHideGuard />
          {children}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    );
  },
);
