// Button — the one button primitive. Variants and sizes are plain CSS in ui.css
// keyed off data-variant / data-size.
// Adapted from Orca src/renderer/src/components/ui/button.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { cx } from './class-names';

/**
 * `default` is the single affirmative action in a flow; `destructive` is for
 * delete / discard only and never for Cancel or Stop (use `secondary`/`outline`).
 * `ghost-inset` draws its focus ring inside, for buttons at a clipped edge.
 */
export type ButtonVariant = 'default' | 'secondary' | 'outline' | 'ghost' | 'ghost-inset' | 'destructive';
export type ButtonSize = 'sm' | 'md' | 'icon';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant = 'default', size = 'md', type = 'button', ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      data-variant={variant}
      data-size={size}
      className={cx('aha-ui-btn', className)}
      {...props}
    />
  );
});
