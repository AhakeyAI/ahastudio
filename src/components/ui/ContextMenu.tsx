// ContextMenu — right-click action menu built on @radix-ui/react-context-menu.
// Shares the `aha-ui-menu*` classes with DropdownMenu.
// Adapted from Orca src/renderer/src/components/ui/context-menu.tsx and menu-item.ts
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { forwardRef, type ComponentPropsWithoutRef, type ElementRef, type HTMLAttributes } from 'react';
import * as ContextMenuPrimitive from '@radix-ui/react-context-menu';
import { Check, ChevronRight, Circle } from 'lucide-react';
import { cx } from './class-names';
import { BrowserHideGuard, NO_DRAG_CLASS, handleImeSafeEscape, mergeNoDragStyle } from './overlay-guard';
import type { MenuItemVariant } from './DropdownMenu';

export const ContextMenu = ContextMenuPrimitive.Root;
export const ContextMenuTrigger = ContextMenuPrimitive.Trigger;
export const ContextMenuGroup = ContextMenuPrimitive.Group;
export const ContextMenuPortal = ContextMenuPrimitive.Portal;
export const ContextMenuSub = ContextMenuPrimitive.Sub;
export const ContextMenuRadioGroup = ContextMenuPrimitive.RadioGroup;

export const ContextMenuContent = forwardRef<
  ElementRef<typeof ContextMenuPrimitive.Content>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Content>
>(function ContextMenuContent({ className, style, children, onEscapeKeyDown, ...props }, ref) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        ref={ref}
        className={cx('aha-ui-menu', NO_DRAG_CLASS, className)}
        style={mergeNoDragStyle(style)}
        onEscapeKeyDown={(event) => handleImeSafeEscape(event, onEscapeKeyDown)}
        {...props}
      >
        <BrowserHideGuard />
        {children}
      </ContextMenuPrimitive.Content>
    </ContextMenuPrimitive.Portal>
  );
});

export const ContextMenuItem = forwardRef<
  ElementRef<typeof ContextMenuPrimitive.Item>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Item> & { inset?: boolean; variant?: MenuItemVariant }
>(function ContextMenuItem({ className, inset, variant = 'default', ...props }, ref) {
  return (
    <ContextMenuPrimitive.Item
      ref={ref}
      data-inset={inset || undefined}
      data-variant={variant}
      className={cx('aha-ui-menu-item', className)}
      {...props}
    />
  );
});

export const ContextMenuCheckboxItem = forwardRef<
  ElementRef<typeof ContextMenuPrimitive.CheckboxItem>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.CheckboxItem>
>(function ContextMenuCheckboxItem({ className, children, ...props }, ref) {
  return (
    <ContextMenuPrimitive.CheckboxItem ref={ref} data-inset className={cx('aha-ui-menu-item', className)} {...props}>
      <span className="aha-ui-menu-indicator">
        <ContextMenuPrimitive.ItemIndicator>
          <Check size={14} aria-hidden="true" />
        </ContextMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.CheckboxItem>
  );
});

export const ContextMenuRadioItem = forwardRef<
  ElementRef<typeof ContextMenuPrimitive.RadioItem>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.RadioItem>
>(function ContextMenuRadioItem({ className, children, ...props }, ref) {
  return (
    <ContextMenuPrimitive.RadioItem ref={ref} data-inset className={cx('aha-ui-menu-item', className)} {...props}>
      <span className="aha-ui-menu-indicator">
        <ContextMenuPrimitive.ItemIndicator>
          <Circle size={7} fill="currentColor" aria-hidden="true" />
        </ContextMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.RadioItem>
  );
});

export const ContextMenuLabel = forwardRef<
  ElementRef<typeof ContextMenuPrimitive.Label>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Label> & { inset?: boolean }
>(function ContextMenuLabel({ className, inset, ...props }, ref) {
  return (
    <ContextMenuPrimitive.Label
      ref={ref}
      data-inset={inset || undefined}
      className={cx('aha-ui-menu-label', className)}
      {...props}
    />
  );
});

export const ContextMenuSeparator = forwardRef<
  ElementRef<typeof ContextMenuPrimitive.Separator>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Separator>
>(function ContextMenuSeparator({ className, ...props }, ref) {
  return <ContextMenuPrimitive.Separator ref={ref} className={cx('aha-ui-menu-separator', className)} {...props} />;
});

export function ContextMenuShortcut({ className, ...props }: HTMLAttributes<HTMLSpanElement>) {
  return <span className={cx('aha-ui-menu-shortcut', className)} {...props} />;
}

export const ContextMenuSubTrigger = forwardRef<
  ElementRef<typeof ContextMenuPrimitive.SubTrigger>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.SubTrigger> & { inset?: boolean }
>(function ContextMenuSubTrigger({ className, inset, children, ...props }, ref) {
  return (
    <ContextMenuPrimitive.SubTrigger
      ref={ref}
      data-inset={inset || undefined}
      className={cx('aha-ui-menu-item', 'aha-ui-menu-sub-trigger', className)}
      {...props}
    >
      {children}
      <ChevronRight size={14} className="aha-ui-menu-sub-chevron" aria-hidden="true" />
    </ContextMenuPrimitive.SubTrigger>
  );
});

export const ContextMenuSubContent = forwardRef<
  ElementRef<typeof ContextMenuPrimitive.SubContent>,
  ComponentPropsWithoutRef<typeof ContextMenuPrimitive.SubContent>
>(function ContextMenuSubContent({ className, style, onEscapeKeyDown, ...props }, ref) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.SubContent
        ref={ref}
        className={cx('aha-ui-menu', NO_DRAG_CLASS, className)}
        style={mergeNoDragStyle(style)}
        onEscapeKeyDown={(event) => handleImeSafeEscape(event, onEscapeKeyDown)}
        {...props}
      />
    </ContextMenuPrimitive.Portal>
  );
});
