// Tabs — accessible tablist with roving tabindex (WAI-ARIA Tabs pattern).
// Arrow keys move between tabs, Home/End jump to the ends; in `automatic`
// mode focus also selects, in `manual` mode Enter/Space selects.
// Visuals adapted from Orca src/renderer/src/components/ui/tabs.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type KeyboardEvent,
} from 'react';
import { cx } from './class-names';

type Orientation = 'horizontal' | 'vertical';

interface TabsContextValue {
  baseId: string;
  value: string | undefined;
  select: (value: string) => void;
  orientation: Orientation;
  activationMode: 'automatic' | 'manual';
  triggers: readonly string[];
  registerTrigger: (value: string) => () => void;
}

const TabsContext = createContext<TabsContextValue | null>(null);

function useTabsContext(part: string): TabsContextValue {
  const ctx = useContext(TabsContext);
  if (!ctx) throw new Error(`<${part}> must be rendered inside <Tabs>`);
  return ctx;
}

function idSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, (ch) => `_${ch.charCodeAt(0).toString(16)}`);
}

export function tabTriggerId(baseId: string, value: string): string {
  return `${baseId}-tab-${idSegment(value)}`;
}

export function tabPanelId(baseId: string, value: string): string {
  return `${baseId}-panel-${idSegment(value)}`;
}

export interface TabsProps extends Omit<HTMLAttributes<HTMLDivElement>, 'defaultValue' | 'onChange'> {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  orientation?: Orientation;
  activationMode?: 'automatic' | 'manual';
}

export function Tabs({
  value: controlled,
  defaultValue,
  onValueChange,
  orientation = 'horizontal',
  activationMode = 'automatic',
  className,
  children,
  ...props
}: TabsProps) {
  const baseId = useId();
  const [uncontrolled, setUncontrolled] = useState(defaultValue);
  const value = controlled !== undefined ? controlled : uncontrolled;
  const select = useCallback(
    (next: string) => {
      if (controlled === undefined) setUncontrolled(next);
      if (next !== value) onValueChange?.(next);
    },
    [controlled, onValueChange, value],
  );
  const [triggers, setTriggers] = useState<readonly string[]>([]);
  const registerTrigger = useCallback((trigger: string) => {
    setTriggers((list) => [...list, trigger]);
    return () => setTriggers((list) => list.filter((item) => item !== trigger));
  }, []);
  return (
    <TabsContext.Provider value={{ baseId, value, select, orientation, activationMode, triggers, registerTrigger }}>
      <div data-orientation={orientation} className={cx('aha-ui-tabs', className)} {...props}>
        {children}
      </div>
    </TabsContext.Provider>
  );
}

export interface TabsListProps extends HTMLAttributes<HTMLDivElement> {
  /** `underline` for page-level tabs, `pill` for a segmented control. */
  variant?: 'underline' | 'pill';
}

export function TabsList({ className, variant = 'underline', onKeyDown, children, ...props }: TabsListProps) {
  const { orientation, activationMode, select, value, triggers } = useTabsContext('TabsList');
  const listRef = useRef<HTMLDivElement>(null);

  // The sliding indicator follows the active tab's box. It is written straight to the DOM so a
  // resize never re-renders the tabs, and the first placement is not animated.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    let frame = 0;
    const measure = () => {
      const active = list.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
      if (!active || active.offsetWidth === 0) {
        list.removeAttribute('data-indicator');
        return;
      }
      list.style.setProperty('--tab-x', `${active.offsetLeft}px`);
      list.style.setProperty('--tab-y', `${active.offsetTop}px`);
      list.style.setProperty('--tab-w', `${active.offsetWidth}px`);
      list.style.setProperty('--tab-h', `${active.offsetHeight}px`);
      if (list.hasAttribute('data-indicator')) return;
      list.setAttribute('data-indicator', 'placed');
      frame = requestAnimationFrame(() => {
        if (list.hasAttribute('data-indicator')) list.setAttribute('data-indicator', 'ready');
      });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return () => cancelAnimationFrame(frame);
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    for (const tab of list.querySelectorAll('[role="tab"]')) observer.observe(tab);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [value, triggers]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    const prevKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
    const nextKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
    if (![prevKey, nextKey, 'Home', 'End'].includes(event.key)) return;
    const tabs = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])'),
    );
    if (tabs.length === 0) return;
    const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
    let index: number;
    if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = tabs.length - 1;
    else if (event.key === nextKey) index = current < 0 ? 0 : (current + 1) % tabs.length;
    else index = current < 0 ? tabs.length - 1 : (current - 1 + tabs.length) % tabs.length;
    event.preventDefault();
    const target = tabs[index];
    target.focus();
    const nextValue = target.dataset.value;
    if (activationMode === 'automatic' && nextValue !== undefined) select(nextValue);
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-orientation={orientation}
      data-variant={variant}
      className={cx('aha-ui-tabs-list', className)}
      onKeyDown={handleKeyDown}
      {...props}
    >
      {children}
      <span className="aha-ui-tabs-indicator" aria-hidden="true" />
    </div>
  );
}

export interface TabsTriggerProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'value'> {
  value: string;
}

export const TabsTrigger = forwardRef<HTMLButtonElement, TabsTriggerProps>(function TabsTrigger(
  { value, className, onClick, ...props },
  ref,
) {
  const { baseId, value: selectedValue, select, triggers, registerTrigger } = useTabsContext('TabsTrigger');
  useEffect(() => registerTrigger(value), [registerTrigger, value]);
  const selected = selectedValue === value;
  // Keep the tablist reachable by Tab even when the value matches no trigger.
  const focusable = selected || ((selectedValue === undefined || !triggers.includes(selectedValue)) && triggers[0] === value);
  return (
    <button
      ref={ref}
      type="button"
      role="tab"
      id={tabTriggerId(baseId, value)}
      aria-controls={tabPanelId(baseId, value)}
      aria-selected={selected}
      tabIndex={focusable ? 0 : -1}
      data-state={selected ? 'active' : 'inactive'}
      data-value={value}
      className={cx('aha-ui-tabs-trigger', className)}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) select(value);
      }}
      {...props}
    />
  );
});

export interface TabsContentProps extends HTMLAttributes<HTMLDivElement> {
  value: string;
  /** Keep the panel mounted (hidden) while inactive, e.g. to preserve scroll or terminal state. */
  forceMount?: boolean;
}

export function TabsContent({ value, forceMount = false, className, ...props }: TabsContentProps) {
  const { baseId, value: selectedValue } = useTabsContext('TabsContent');
  const selected = selectedValue === value;
  if (!selected && !forceMount) return null;
  return (
    <div
      role="tabpanel"
      id={tabPanelId(baseId, value)}
      aria-labelledby={tabTriggerId(baseId, value)}
      tabIndex={0}
      hidden={!selected}
      data-state={selected ? 'active' : 'inactive'}
      className={cx('aha-ui-tabs-content', className)}
      {...props}
    />
  );
}
