import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import {
  TIMELINE_ANCHOR_OFFSET,
  TIMELINE_END_THRESHOLD,
  anchoredTurnMinHeight,
  distanceFromEnd,
  modeAfterScroll,
  resolveDisclosureRevealScrollDelta,
  type TimelineScrollMode,
} from '../lib/timeline-scroll-anchoring';

/** A toggle only explains a resize that lands right after it. */
const DISCLOSURE_WINDOW_MS = 400;

export interface TimelineScroll {
  scrollerRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
  following: boolean;
  /** Turn that keeps a viewport-sized minimum height so its prompt can rest at the top. */
  anchoredTurnKey: string | null;
  anchoredMinHeight: number;
  scrollToEnd: () => void;
  scrollElementToTop: (el: HTMLElement) => void;
  onScroll: () => void;
  onClickCapture: (event: MouseEvent<HTMLElement>) => void;
}

/**
 * Keeps the timeline pinned to its end while the reader follows along, releases it when they
 * scroll up or open a row, and rests each new turn's prompt at the top of the viewport.
 */
export function useTimelineScroll(opts: {
  /** Key of the newest turn; null until the timeline has loaded. */
  lastTurnKey: string | null;
  /** Height of the composer floating over the bottom of the scroller. */
  composerInset: number;
  /** True while the tab is retained offscreen (`display: none`) so scroll resets are ignored. */
  hidden?: boolean;
  /** Stable identifier of the conversation shown; changing it resets scroll state to the end. */
  sessionKey?: string | null;
}): TimelineScroll {
  const hidden = Boolean(opts.hidden);
  const sessionKey = opts.sessionKey ?? null;
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const modeRef = useRef<TimelineScrollMode>('following-end');
  const lastScrollTopRef = useRef(0);
  const disclosureRef = useRef<{ row: Element; at: number } | null>(null);
  const insetRef = useRef(opts.composerInset);
  insetRef.current = opts.composerInset;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  // Suppresses synthetic scroll events (e.g. Chromium resetting scrollTop to 0 when display:none clears).
  const restoringRevealRef = useRef(false);
  const revealFrameRef = useRef<number | null>(null);
  const [following, setFollowing] = useState(true);
  const [anchoredTurnKey, setAnchoredTurnKey] = useState<string | null>(null);
  const [anchoredMinHeight, setAnchoredMinHeight] = useState(0);

  const setMode = useCallback((mode: TimelineScrollMode) => {
    modeRef.current = mode;
    setFollowing(mode === 'following-end');
  }, []);

  const pinToEnd = useCallback((): boolean => {
    const scroller = scrollerRef.current;
    if (!scroller || hiddenRef.current || scroller.clientHeight === 0) return false;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (scroller.scrollTop !== maxTop) {
      scroller.scrollTop = maxTop;
    }
    lastScrollTopRef.current = maxTop;
    return true;
  }, []);

  const scheduleRevealPin = useCallback(() => {
    if (revealFrameRef.current !== null) {
      cancelAnimationFrame(revealFrameRef.current);
      revealFrameRef.current = null;
    }
    restoringRevealRef.current = true;
    pinToEnd();
    if (typeof requestAnimationFrame !== 'function') {
      restoringRevealRef.current = false;
      return;
    }
    revealFrameRef.current = requestAnimationFrame(() => {
      revealFrameRef.current = null;
      if (!hiddenRef.current && modeRef.current === 'following-end') {
        pinToEnd();
      } else if (scrollerRef.current && scrollerRef.current.clientHeight > 0) {
        lastScrollTopRef.current = scrollerRef.current.scrollTop;
      }
      restoringRevealRef.current = false;
    });
  }, [pinToEnd]);

  useEffect(() => () => {
    if (revealFrameRef.current !== null) {
      cancelAnimationFrame(revealFrameRef.current);
      revealFrameRef.current = null;
    }
    restoringRevealRef.current = false;
  }, []);

  const scrollToEnd = useCallback(() => {
    setMode('following-end');
    pinToEnd();
  }, [pinToEnd, setMode]);

  const scrollElementToTop = useCallback(
    (el: HTMLElement) => {
      const scroller = scrollerRef.current;
      if (!scroller) {
        el.scrollIntoView({ block: 'start', behavior: 'smooth' });
        return;
      }
      // Cancel any pending disclosure adjustment and release stick-to-bottom before scrolling up.
      disclosureRef.current = null;
      restoringRevealRef.current = false;
      const targetTop = Math.max(
        0,
        scroller.scrollTop + (el.getBoundingClientRect().top - scroller.getBoundingClientRect().top) - TIMELINE_ANCHOR_OFFSET,
      );
      const reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const nextMode: TimelineScrollMode =
        distanceFromEnd({ scrollTop: targetTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight }) <=
        TIMELINE_END_THRESHOLD
          ? 'following-end'
          : 'free-scrolling';
      setMode(nextMode);
      lastScrollTopRef.current = targetTop;
      if (typeof scroller.scrollTo === 'function') {
        scroller.scrollTo({ top: targetTop, behavior: reducedMotion ? 'auto' : 'smooth' });
      } else {
        scroller.scrollTop = targetTop;
      }
    },
    [setMode],
  );

  const onScroll = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || hiddenRef.current || restoringRevealRef.current || !scroller.clientHeight) return;
    const next = modeAfterScroll(modeRef.current, lastScrollTopRef.current, scroller);
    lastScrollTopRef.current = scroller.scrollTop;
    if (next !== modeRef.current) setMode(next);
  }, [setMode]);

  // Rows toggle with a plain aria-expanded button, so one delegated listener sees every disclosure.
  const onClickCapture = useCallback((event: MouseEvent<HTMLElement>) => {
    const toggle = (event.target as Element).closest?.('[aria-expanded]');
    if (!toggle) return;
    const scope = toggle.hasAttribute('data-asv-disclosure-scope-trigger')
      ? toggle.closest('[data-asv-disclosure-scope]')
      : null;
    disclosureRef.current = {
      row: scope ?? toggle.closest('[data-asv-row]') ?? toggle,
      at: performance.now(),
    };
  }, []);

  const measureAnchor = useCallback(() => {
    const scroller = scrollerRef.current;
    // 0 means the retained tab is hidden (display:none), not a real viewport.
    if (!scroller || scroller.clientHeight === 0) return;
    setAnchoredMinHeight(anchoredTurnMinHeight({ viewportHeight: scroller.clientHeight, composerInset: insetRef.current }));
  }, []);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    if (!scroller || !content || typeof ResizeObserver === 'undefined') return;
    const handleResize = (entries: ResizeObserverEntry[]) => {
      // Hiding a retained tab reports 0 sizes; pinning or measuring then would lose the mode,
      // anchor height and last scrollTop that the reveal relies on.
      if (hiddenRef.current || scroller.clientHeight === 0) return;
      let scrollerResized = false;
      for (const entry of entries) {
        if (entry.target === scroller) {
          scrollerResized = true;
          break;
        }
      }
      if (scrollerResized) {
        measureAnchor();
      }
      const disclosure = disclosureRef.current;
      disclosureRef.current = null;
      if (disclosure && performance.now() - disclosure.at <= DISCLOSURE_WINDOW_MS && disclosure.row.isConnected) {
        // The reader opened or closed a row: show it instead of yanking the view back to the end.
        const row = disclosure.row.getBoundingClientRect();
        const viewport = scroller.getBoundingClientRect();
        const delta = resolveDisclosureRevealScrollDelta({
          rowTop: row.top,
          rowBottom: row.bottom,
          viewportTop: viewport.top,
          viewportBottom: viewport.bottom,
          composerOverlayHeight: insetRef.current,
          anchorOffset: TIMELINE_ANCHOR_OFFSET,
        });
        if (delta > 0) scroller.scrollTop += delta;
        lastScrollTopRef.current = scroller.scrollTop;
        setMode(distanceFromEnd(scroller) <= TIMELINE_END_THRESHOLD ? 'following-end' : 'free-scrolling');
        return;
      }
      if (modeRef.current === 'following-end') pinToEnd();
    };
    const observer = new ResizeObserver(handleResize);
    observer.observe(scroller);
    // Border box, so a change of the composer inset (bottom padding) is reported as well.
    observer.observe(content, { box: 'border-box' });
    return () => observer.disconnect();
  }, [hidden, measureAnchor, pinToEnd, setMode]);

  useEffect(measureAnchor, [measureAnchor, opts.composerInset]);

  const seenTurnKeyRef = useRef<string | null>(null);
  const seenSessionKeyRef = useRef<string | null>(sessionKey);
  const wasHiddenRef = useRef(hidden);

  // Reset scroll state when the view switches to a different conversation in place.
  useLayoutEffect(() => {
    if (seenSessionKeyRef.current === sessionKey) return;
    seenSessionKeyRef.current = sessionKey;
    seenTurnKeyRef.current = null;
    disclosureRef.current = null;
    lastScrollTopRef.current = 0;
    setAnchoredTurnKey(null);
    setMode('following-end');
    if (!hidden && opts.lastTurnKey !== null) {
      seenTurnKeyRef.current = opts.lastTurnKey;
      scheduleRevealPin();
    }
  }, [sessionKey, hidden, opts.lastTurnKey, setMode, scheduleRevealPin]);

  // When a retained tab is revealed from display:none, Chromium resets scrollTop to 0 and
  // following tabs rebuild their transcript; re-pin to the end without letting a synthetic
  // scroll event flip mode to free-scrolling.
  useLayoutEffect(() => {
    const wasHidden = wasHiddenRef.current;
    wasHiddenRef.current = hidden;
    if (hidden) return;
    if (!wasHidden) return;
    measureAnchor();
    if (modeRef.current === 'following-end') {
      scheduleRevealPin();
    } else if (scrollerRef.current && scrollerRef.current.clientHeight > 0) {
      lastScrollTopRef.current = scrollerRef.current.scrollTop;
    }
  }, [hidden, measureAnchor, scheduleRevealPin]);

  useLayoutEffect(() => {
    if (opts.lastTurnKey === null) {
      seenTurnKeyRef.current = null;
      return;
    }
    // Defer initial pinning until the tab is actually visible so clientHeight > 0.
    if (hidden) return;
    const previous = seenTurnKeyRef.current;
    seenTurnKeyRef.current = opts.lastTurnKey;
    if (previous === opts.lastTurnKey) return;
    if (previous === null) {
      // First visible load opens at the end of the existing history.
      scheduleRevealPin();
      return;
    }
    setAnchoredTurnKey(modeRef.current === 'following-end' ? opts.lastTurnKey : null);
  }, [opts.lastTurnKey, hidden, scheduleRevealPin]);

  return { scrollerRef, contentRef, following, anchoredTurnKey, anchoredMinHeight, scrollToEnd, scrollElementToTop, onScroll, onClickCapture };
}
