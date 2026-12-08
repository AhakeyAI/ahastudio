// Ported from Orca (https://github.com/stablyai/orca), MIT License,
// Copyright (c) 2026 Lovecast Inc. — src/renderer/src/components/ui/LoadingSpinner.tsx and
// src/renderer/src/components/agent/status/AgentWorkingSpinner.tsx (Tailwind classes replaced by ui.css).

import { useCallback, useRef, type CSSProperties, type ReactNode } from 'react';
import { Hourglass, LoaderCircle } from 'lucide-react';
import { observeOffscreenAnimation } from '../../lib/offscreen-animation-pause';
import { cx } from './class-names';
import { handleSpinnerAnimationStart } from './shared-animation-clock';

/** Ref that registers the node with the shared offscreen observer while mounted (React 18 ref callbacks have no cleanup). */
function useOffscreenAnimationRef(enabled: boolean) {
  const stop = useRef<(() => void) | null>(null);
  return useCallback((el: HTMLSpanElement | null) => {
    stop.current?.();
    stop.current = el && enabled ? observeOffscreenAnimation(el) : null;
  }, [enabled]);
}

// Rotate this span, not the svg inside: Chromium can't composite an SVG transform animation, so a
// spinning svg forces a renderer frame every refresh.
export function SpinnerFrame({
  className,
  spinning = true,
  children,
}: {
  className?: string;
  /** False keeps the icon still (a refresh button at rest) without remounting it. */
  spinning?: boolean;
  children: ReactNode;
}) {
  const ref = useOffscreenAnimationRef(spinning);
  return (
    <span
      ref={ref}
      onAnimationStart={spinning ? handleSpinnerAnimationStart : undefined}
      aria-hidden="true"
      data-aha-spinner={spinning ? '' : undefined}
      className={cx('aha-spinner-frame', spinning && 'is-rotating', className)}
    >
      {children}
    </span>
  );
}

// Reduced motion shows an hourglass rather than a stuck spinner.
export function LoadingSpinner({ size = 12, className, label }: { size?: number; className?: string; label?: string }) {
  return (
    <span className={cx('aha-loading-spinner', className)} {...(label ? { role: 'status', 'aria-label': label } : { 'aria-hidden': true })}>
      <SpinnerFrame className="aha-loading-spinner-motion">
        <LoaderCircle size={size} />
      </SpinnerFrame>
      <Hourglass size={size} aria-hidden="true" className="aha-loading-spinner-still" />
    </span>
  );
}

// CSS compositor rotation avoids JS input-thread work; under reduced motion the ring stays still and
// closed so it reads as intentional.
export function AgentWorkingSpinner({ size = 12, className }: { size?: number; className?: string }) {
  const ref = useOffscreenAnimationRef(true);
  return (
    <span
      ref={ref}
      onAnimationStart={handleSpinnerAnimationStart}
      aria-hidden="true"
      data-aha-spinner=""
      className={cx('aha-working-spinner', className)}
      style={{ '--aha-spinner-size': `${size}px` } as CSSProperties}
    />
  );
}
