// Card — raised content group (elevation tier 2: --shadow-xs).
// Adapted from Orca src/renderer/src/components/ui/card.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { forwardRef, type HTMLAttributes } from 'react';
import { cx } from './class-names';

export const Card = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(function Card(
  { className, ...props },
  ref,
) {
  return <div ref={ref} className={cx('aha-ui-card', className)} {...props} />;
});

export function CardHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('aha-ui-card-header', className)} {...props} />;
}

export function CardTitle({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('aha-ui-card-title', className)} {...props} />;
}

export function CardDescription({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('aha-ui-card-description', className)} {...props} />;
}

export function CardContent({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('aha-ui-card-content', className)} {...props} />;
}

export function CardFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('aha-ui-card-footer', className)} {...props} />;
}
