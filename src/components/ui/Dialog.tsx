// Dialog — modal surface built on @radix-ui/react-dialog.
// Adapted from Orca src/renderer/src/components/ui/dialog.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { forwardRef, type ComponentPropsWithoutRef, type ElementRef, type HTMLAttributes } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { cx } from './class-names';
import { BrowserHideGuard, NO_DRAG_CLASS, handleImeSafeEscape, mergeNoDragStyle } from './overlay-guard';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;
export const DialogPortal = DialogPrimitive.Portal;

export const DialogOverlay = forwardRef<
  ElementRef<typeof DialogPrimitive.Overlay>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(function DialogOverlay({ className, style, ...props }, ref) {
  return (
    <DialogPrimitive.Overlay
      ref={ref}
      className={cx('aha-ui-dialog-overlay', NO_DRAG_CLASS, className)}
      style={mergeNoDragStyle(style)}
      {...props}
    />
  );
});

export type DialogSize = 'sm' | 'md' | 'lg';

export interface DialogContentProps extends ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  size?: DialogSize;
  /** Top-right X button. Defaults on. */
  showCloseButton?: boolean;
  /** Work is running: Escape and outside presses cannot close the dialog. */
  busy?: boolean;
  overlayClassName?: string;
}

export const DialogContent = forwardRef<ElementRef<typeof DialogPrimitive.Content>, DialogContentProps>(
  function DialogContent(
    {
      className,
      style,
      children,
      size = 'md',
      showCloseButton = true,
      busy = false,
      overlayClassName,
      onEscapeKeyDown,
      onPointerDownOutside,
      onInteractOutside,
      ...props
    },
    ref,
  ) {
    return (
      <DialogPrimitive.Portal>
        <DialogOverlay className={overlayClassName} />
        <DialogPrimitive.Content
          ref={ref}
          data-size={size}
          aria-busy={busy || undefined}
          className={cx('aha-ui-dialog', NO_DRAG_CLASS, className)}
          style={mergeNoDragStyle(style)}
          onEscapeKeyDown={(event) => {
            if (busy) {
              event.preventDefault();
              return;
            }
            handleImeSafeEscape(event, onEscapeKeyDown);
          }}
          onPointerDownOutside={(event) => {
            if (busy) event.preventDefault();
            onPointerDownOutside?.(event);
          }}
          onInteractOutside={(event) => {
            if (busy) event.preventDefault();
            onInteractOutside?.(event);
          }}
          {...props}
        >
          <BrowserHideGuard />
          {children}
          {showCloseButton && !busy && (
            <DialogPrimitive.Close className="aha-ui-dialog-close" aria-label="关闭">
              <X size={16} aria-hidden="true" />
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    );
  },
);

export function DialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('aha-ui-dialog-header', className)} {...props} />;
}

export function DialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('aha-ui-dialog-footer', className)} {...props} />;
}

export const DialogTitle = forwardRef<
  ElementRef<typeof DialogPrimitive.Title>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(function DialogTitle({ className, ...props }, ref) {
  return <DialogPrimitive.Title ref={ref} className={cx('aha-ui-dialog-title', className)} {...props} />;
});

export const DialogDescription = forwardRef<
  ElementRef<typeof DialogPrimitive.Description>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(function DialogDescription({ className, ...props }, ref) {
  return (
    <DialogPrimitive.Description ref={ref} className={cx('aha-ui-dialog-description', className)} {...props} />
  );
});
