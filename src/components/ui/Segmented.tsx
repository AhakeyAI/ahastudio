// Segmented — a small radio group drawn as one joined control (列表 | 看板, 7天 | 30天).

import { type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './class-names';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  'aria-label'?: string;
  disabled?: boolean;
}

export interface SegmentedProps<T extends string> {
  value: T;
  options: readonly SegmentedOption<T>[];
  onValueChange: (value: T) => void;
  'aria-label': string;
  className?: string;
  size?: 'sm' | 'md';
}

export function Segmented<T extends string>({ value, options, onValueChange, className, size = 'md', ...aria }: SegmentedProps<T>) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const enabled = options.filter((option) => !option.disabled);
    const index = enabled.findIndex((option) => option.value === value);
    const next = enabled[(index + (event.key === 'ArrowRight' ? 1 : -1) + enabled.length) % enabled.length];
    if (!next) return;
    event.preventDefault();
    onValueChange(next.value);
    event.currentTarget.querySelector<HTMLElement>(`[data-value="${CSS.escape(next.value)}"]`)?.focus();
  };
  return (
    <div className={cx('aha-ui-segmented', className)} role="radiogroup" aria-label={aria['aria-label']} data-size={size} onKeyDown={onKeyDown}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          data-value={option.value}
          aria-checked={option.value === value}
          aria-label={option['aria-label']}
          tabIndex={option.value === value ? 0 : -1}
          disabled={option.disabled}
          onClick={() => onValueChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
