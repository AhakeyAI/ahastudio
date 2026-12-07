// Toast — one transient notification item. Queueing lives in src/lib/toast.ts
// and placement in <ToastViewport>.
// Visuals adapted from Orca src/renderer/src/components/ui/sonner.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import type { HTMLAttributes, ReactNode } from 'react';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { cx } from './class-names';

export type ToastTone = 'error' | 'info' | 'success';

export interface ToastProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  kind: ToastTone;
  children: ReactNode;
  onDismiss?: () => void;
  /** Extra classes for the inner parts, so legacy selectors can keep matching. */
  textClassName?: string;
  closeClassName?: string;
}

const ICONS = { error: CircleAlert, info: Info, success: CircleCheck } as const;

export function Toast({ kind, children, onDismiss, className, textClassName, closeClassName, ...props }: ToastProps) {
  const Icon = ICONS[kind];
  return (
    <div
      data-kind={kind}
      // Errors are announced assertively; info/success politely.
      role={kind === 'error' ? 'alert' : 'status'}
      className={cx('aha-ui-toast', className)}
      {...props}
    >
      <Icon size={15} className="aha-ui-toast-icon" aria-hidden="true" />
      <span className={cx('aha-ui-toast-text', textClassName)}>{children}</span>
      {onDismiss && (
        <button
          type="button"
          className={cx('aha-ui-toast-close', closeClassName)}
          onClick={onDismiss}
          aria-label="关闭提示"
        >
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
