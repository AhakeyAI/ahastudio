// Switch — on/off toggle for settings that apply immediately.
// Adapted from Orca src/renderer/src/components/ui/switch.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { forwardRef, useState, type ButtonHTMLAttributes, type MouseEvent } from 'react';
import { cx } from './class-names';

export interface SwitchProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'value' | 'defaultValue' | 'type'> {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  size?: 'sm' | 'md';
}

export const Switch = forwardRef<HTMLButtonElement, SwitchProps>(function Switch(
  { className, checked, defaultChecked = false, onCheckedChange, onClick, size = 'md', disabled, ...props },
  ref,
) {
  const [uncontrolled, setUncontrolled] = useState(defaultChecked);
  const isControlled = checked !== undefined;
  const on = isControlled ? checked : uncontrolled;

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || disabled) return;
    const next = !on;
    if (!isControlled) setUncontrolled(next);
    onCheckedChange?.(next);
  };

  return (
    <button
      ref={ref}
      type="button"
      role="switch"
      aria-checked={on}
      data-state={on ? 'checked' : 'unchecked'}
      data-size={size}
      disabled={disabled}
      className={cx('aha-ui-switch', className)}
      onClick={handleClick}
      {...props}
    >
      <span className="aha-ui-switch-thumb" aria-hidden="true" />
    </button>
  );
});
