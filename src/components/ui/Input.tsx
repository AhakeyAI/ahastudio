// Input — single-line text field. Errors surface through aria-invalid.
// Adapted from Orca src/renderer/src/components/ui/input.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { forwardRef, type InputHTMLAttributes } from 'react';
import { cx } from './class-names';

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: 'sm' | 'md';
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, size = 'md', type = 'text', ...props },
  ref,
) {
  return <input ref={ref} type={type} data-size={size} className={cx('aha-ui-input', className)} {...props} />;
});
