// TitleTooltips — shows every remaining native `title` as the app tooltip, so the OS tooltip never appears.

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const SHOW_DELAY_MS = 500;
const GAP = 6;

interface Tip { text: string; x: number; y: number; above: boolean }

function claimTitle(start: Element | null): HTMLElement | null {
  if (start?.closest(".room-shell, #chat")) return null;
  for (let node = start; node instanceof Element; node = node.parentElement) {
    if (!(node instanceof HTMLElement) && !(node instanceof SVGElement)) continue;
    const el = node as HTMLElement;
    const title = el.getAttribute('title');
    if (title) {
      // The text moves to data-tip; the accessible name is kept when the element had none.
      el.setAttribute('data-tip', title);
      el.removeAttribute('title');
      if (!el.getAttribute('aria-label') && !el.textContent?.trim()) el.setAttribute('aria-label', title);
    }
    if (el.hasAttribute('data-tip')) return el.getAttribute('data-tip') ? el : null;
  }
  return null;
}

export function TitleTooltips() {
  const [tip, setTip] = useState<Tip | null>(null);
  const timer = useRef<number | null>(null);
  const owner = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const hide = () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
      owner.current = null;
      setTip(null);
    };
    const show = (el: HTMLElement) => {
      if (owner.current === el) return;
      hide();
      owner.current = el;
      timer.current = window.setTimeout(() => {
        if (!el.isConnected) return hide();
        const text = el.getAttribute('data-tip');
        if (!text) return hide();
        const rect = el.getBoundingClientRect();
        const above = rect.bottom + 40 > window.innerHeight;
        setTip({ text, x: rect.left + rect.width / 2, y: above ? rect.top - GAP : rect.bottom + GAP, above });
      }, SHOW_DELAY_MS);
    };
    const onOver = (event: Event) => {
      const el = claimTitle(event.target as Element | null);
      if (el) show(el);
      else hide();
    };
    const onFocus = (event: FocusEvent) => {
      const el = claimTitle(event.target as Element | null);
      if (el && (event.target as Element).matches?.(':focus-visible')) show(el);
    };
    document.addEventListener('pointerover', onOver, true);
    document.addEventListener('focusin', onFocus, true);
    document.addEventListener('focusout', hide, true);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('keydown', hide, true);
    document.addEventListener('wheel', hide, { capture: true, passive: true });
    window.addEventListener('blur', hide);
    return () => {
      hide();
      document.removeEventListener('pointerover', onOver, true);
      document.removeEventListener('focusin', onFocus, true);
      document.removeEventListener('focusout', hide, true);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('keydown', hide, true);
      document.removeEventListener('wheel', hide, true);
      window.removeEventListener('blur', hide);
    };
  }, []);

  if (!tip) return null;
  const half = Math.min(140, tip.text.length * 7);
  const left = Math.min(Math.max(tip.x, half + 8), window.innerWidth - half - 8);
  return createPortal(
    <div
      className="aha-ui-tooltip aha-ui-title-tip"
      role="tooltip"
      style={{ position: 'fixed', left, top: tip.y, transform: `translate(-50%, ${tip.above ? '-100%' : '0'})` }}
    >
      {tip.text}
    </div>,
    document.body,
  );
}
