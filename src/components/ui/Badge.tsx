// Badge — compact inline label. Status tones are for state only.
// Adapted from Orca src/renderer/src/components/ui/badge.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import type { HTMLAttributes } from 'react';
import { cx } from './class-names';

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  /** Hairline border, no fill. */
  outline?: boolean;
}

export function Badge({ className, tone = 'neutral', outline = false, ...props }: BadgeProps) {
  return (
    <span
      data-tone={tone}
      data-outline={outline || undefined}
      className={cx('aha-ui-badge', className)}
      {...props}
    />
  );
}
