import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * A callback whose identity never changes but always runs the latest closure, so memoized children
 * (the composer) do not re-render just because the parent did. Not for use during render.
 */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}

function shallowEqualRecord(a: object, b: object): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key]);
}

/** Keeps the previous array while its records are field-by-field equal, so rebuilt lists stay stable. */
export function useShallowStableRecords<T extends object>(next: readonly T[]): readonly T[] {
  const ref = useRef(next);
  const prev = ref.current;
  if (prev !== next && (prev.length !== next.length || prev.some((item, index) => !shallowEqualRecord(item, next[index]!)))) {
    ref.current = next;
  }
  return ref.current;
}

/** Keeps the previous array while its elements are the same references, in the same order. */
export function useShallowStableArray<T>(next: readonly T[]): readonly T[] {
  const ref = useRef(next);
  const prev = ref.current;
  if (prev !== next && (prev.length !== next.length || prev.some((item, index) => item !== next[index]))) {
    ref.current = next;
  }
  return ref.current;
}
