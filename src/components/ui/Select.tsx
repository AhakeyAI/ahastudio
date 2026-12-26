// Select — single-choice dropdown that replaces the native <select>; built on the DropdownMenu radio group.

import { Children, Fragment, isValidElement, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { cx } from './class-names';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from './DropdownMenu';

export interface SelectOption {
  value: string;
  label: ReactNode;
  disabled?: boolean;
}

export interface SelectProps {
  value: string;
  options: readonly SelectOption[];
  onValueChange: (value: string) => void;
  'aria-label'?: string;
  id?: string;
  className?: string;
  disabled?: boolean;
  placeholder?: string;
  size?: 'sm' | 'md';
  align?: 'start' | 'end';
}

export function Select({ value, options, onValueChange, className, disabled, placeholder, size = 'md', align = 'start', id, ...aria }: SelectProps) {
  const selected = options.find((option) => option.value === value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button type="button" id={id} className={cx('aha-ui-select', className)} data-size={size} aria-label={aria['aria-label']}>
          <span className="aha-ui-select-value" data-placeholder={selected ? undefined : ''}>{selected ? selected.label : placeholder ?? ''}</span>
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="aha-ui-select-menu">
        <DropdownMenuRadioGroup value={value} onValueChange={onValueChange}>
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function textOf(node: ReactNode): string {
  return Children.toArray(node).map((child) => (typeof child === 'string' || typeof child === 'number' ? String(child) : isValidElement(child) ? textOf((child.props as { children?: ReactNode }).children) : '')).join('');
}

function collectOptions(children: ReactNode, out: SelectOption[] = []): SelectOption[] {
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    const props = child.props as { value?: string | number; disabled?: boolean; children?: ReactNode };
    if (child.type === Fragment) collectOptions(props.children, out);
    else if (child.type === 'option') out.push({ value: String(props.value ?? textOf(props.children)), label: props.children, disabled: props.disabled });
  });
  return out;
}

export interface SelectBoxProps {
  value: string | number;
  onChange: (event: { target: { value: string } }) => void;
  children: ReactNode;
  'aria-label'?: string;
  id?: string;
  className?: string;
  disabled?: boolean;
  title?: string;
  autoFocus?: boolean;
  size?: 'sm' | 'md';
}

/** Same call shape as a native <select> with <option> children, drawn with the app's own menu. */
export function SelectBox({ value, onChange, children, title: _title, autoFocus: _autoFocus, ...rest }: SelectBoxProps) {
  return <Select {...rest} value={String(value)} options={collectOptions(children)} onValueChange={(next) => onChange({ target: { value: next } })} />;
}
