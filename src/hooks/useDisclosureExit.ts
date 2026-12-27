import { useEffect, useState } from 'react';

/** Matches `--dur-fast`, the exit step of the motion scale. */
const EXIT_MS = 100;

/**
 * Keeps closed disclosure content mounted for one short exit fade. A timer ends it rather than
 * `animationend`, which never fires while the window is hidden or animations are switched off.
 */
export function useDisclosureExit(open: boolean): { mounted: boolean; closing: boolean } {
  const [shown, setShown] = useState(open);
  useEffect(() => {
    // Never set during render: a render-phase update makes React 18's useSyncExternalStore keep a stale
    // snapshot, and the disclosure store's next "closed" is then ignored.
    if (open) {
      setShown(true);
      return;
    }
    if (!shown) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const timer = window.setTimeout(() => setShown(false), reduced ? 0 : EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open, shown]);
  return { mounted: open || shown, closing: !open && shown };
}
