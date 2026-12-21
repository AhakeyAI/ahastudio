// Collapse — a disclosure body that eases open and closed (`.aha-collapse`: a grid row
// animating 0fr <-> 1fr). Closed content is unmounted once the exit has played.

import { useEffect, useState, type HTMLAttributes } from 'react';
import { cx } from './class-names';

const EXIT_MS = 220;

export interface CollapseProps extends HTMLAttributes<HTMLDivElement> {
  open: boolean;
}

export function Collapse({ open, className, children, ...props }: CollapseProps) {
  const [mounted, setMounted] = useState(open);
  // Lags `open` by a frame on the way in, so the closed row is committed before it grows.
  const [expanded, setExpanded] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      let inner = 0;
      const outer = requestAnimationFrame(() => {
        inner = requestAnimationFrame(() => setExpanded(true));
      });
      return () => {
        cancelAnimationFrame(outer);
        cancelAnimationFrame(inner);
      };
    }
    setExpanded(false);
    const timer = setTimeout(() => setMounted(false), EXIT_MS);
    return () => clearTimeout(timer);
  }, [open]);

  if (!mounted && !open) return null;
  return (
    <div className={cx('aha-collapse', className)} data-open={open && expanded ? 'true' : undefined} {...props}>
      <div>{children}</div>
    </div>
  );
}
