import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import './compact-select.css';

export interface CompactSelectOption {
  value: string;
  label: string;
  title?: string;
}

export interface CompactSelectProps {
  value: string;
  options: readonly CompactSelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  className?: string;
  title?: string;
  disabled?: boolean;
  /** Lock the popup width to the trigger width (ideal for full-width Run selectors with long titles). */
  matchTriggerWidth?: boolean;
  /** Cap the popup width when not matching the trigger width. */
  maxMenuWidth?: number;
}

const VIEWPORT_GAP = 8;
const MENU_GAP = 4;
const MENU_MAX_HEIGHT = 240;

/** Lightweight single-line dropdown replacing raw Windows <select> without heavy popover chrome. */
export function CompactSelect({
  value,
  options,
  onChange,
  ariaLabel,
  className = '',
  title,
  disabled = false,
  matchTriggerWidth = false,
  maxMenuWidth = 240,
}: CompactSelectProps) {
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selected = options.find((opt) => opt.value === value) ?? options[0];
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  const positionMenu = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const spaceBelow = vh - rect.bottom - VIEWPORT_GAP;
    const spaceAbove = rect.top - VIEWPORT_GAP;
    const openUp = spaceBelow < Math.min(MENU_MAX_HEIGHT, 160) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(96, Math.min(MENU_MAX_HEIGHT, (openUp ? spaceAbove : spaceBelow) - MENU_GAP));

    const style: CSSProperties = { maxHeight };
    if (matchTriggerWidth) {
      const width = Math.min(Math.max(rect.width, 160), vw - VIEWPORT_GAP * 2);
      const left = Math.max(VIEWPORT_GAP, Math.min(rect.left, vw - width - VIEWPORT_GAP));
      style.width = width;
      style.left = left;
    } else {
      const minWidth = Math.min(Math.max(rect.width, 104), vw - VIEWPORT_GAP * 2);
      const maxWidth = Math.min(maxMenuWidth, vw - VIEWPORT_GAP * 2);
      const rightEdge = rect.left + maxWidth;
      if (rightEdge > vw - VIEWPORT_GAP && rect.right - minWidth >= VIEWPORT_GAP) {
        style.right = Math.max(VIEWPORT_GAP, vw - rect.right);
      } else {
        style.left = Math.max(VIEWPORT_GAP, Math.min(rect.left, vw - minWidth - VIEWPORT_GAP));
      }
      style.minWidth = minWidth;
      style.maxWidth = maxWidth;
    }

    if (openUp) {
      style.bottom = vh - rect.top + MENU_GAP;
    } else {
      style.top = rect.bottom + MENU_GAP;
    }
    setMenuStyle(style);
  }, [matchTriggerWidth, maxMenuWidth]);

  useLayoutEffect(() => {
    if (!open) return;
    positionMenu();
  }, [open, positionMenu, options.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        triggerRef.current?.focus();
      }
    };
    const onScroll = (event: Event) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) return;
      close();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open, close]);

  const handleSelect = (nextValue: string) => {
    setOpen(false);
    if (nextValue !== value) onChange(nextValue);
    triggerRef.current?.focus();
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="option"]');
    if (!items || items.length === 0) return;
    const index = [...items].indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const nextIndex = index < 0 ? 0 : (index + step + items.length) % items.length;
      items[nextIndex]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const portalRoot = typeof document !== 'undefined'
    ? (triggerRef.current?.closest('.local-terminal-workspace') ?? document.body)
    : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`compact-select-trigger ${className}${open ? ' is-open' : ''}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={title ?? selected?.title ?? selected?.label}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="compact-select-label">{selected?.label ?? value}</span>
        <ChevronDown size={12} className="compact-select-caret" aria-hidden="true" />
      </button>
      {open && portalRoot && createPortal(
        <div
          ref={menuRef}
          className="compact-select-menu"
          data-compact-select-menu="true"
          role="listbox"
          aria-label={ariaLabel}
          style={menuStyle}
          onMouseDown={(event) => event.stopPropagation()}
          onKeyDown={handleMenuKeyDown}
        >
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                title={opt.title ?? opt.label}
                className={`compact-select-option${isSelected ? ' is-selected' : ''}`}
                onClick={() => handleSelect(opt.value)}
              >
                <span className="compact-select-option-label">{opt.label}</span>
                {isSelected && <Check size={12} className="compact-select-check" aria-hidden="true" />}
              </button>
            );
          })}
        </div>,
        portalRoot,
      )}
    </>
  );
}
