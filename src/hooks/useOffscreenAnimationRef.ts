import { useCallback, useEffect, useRef } from 'react';
import { observeOffscreenAnimation } from '../lib/offscreen-animation-pause';

/**
 * Ref callback that pauses CSS animations while the element is outside the viewport.
 * React 18 ref callbacks have no cleanup return; changing `enabled` swaps callback identity
 * so React detaches the previous observer and attaches a new one when needed.
 */
export function useOffscreenAnimationRef<T extends Element = HTMLElement>(enabled: boolean) {
  const stopRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    stopRef.current?.();
    stopRef.current = null;
  }, []);

  return useCallback(
    (el: T | null) => {
      stopRef.current?.();
      stopRef.current = el && enabled ? observeOffscreenAnimation(el) : null;
    },
    [enabled],
  );
}
