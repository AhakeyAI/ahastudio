// Sidebar resize edge: drag smoothly per frame, double-click to reset to default width,
// clamp against viewport width, and auto-collapse when dragged past the collapse threshold.
// Double-click reset and collapse-on-drag adapted from T3 Code
// (apps/web/src/components/ui/sidebar.tsx & AppSidebarLayout.tsx, MIT, Copyright (c) 2026 T3 Tools Inc.).

import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react';
import {
  clampSidebarWidthForViewport,
  resolveSidebarMaxWidth,
  shouldCollapseSidebarOnDrag,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from '../../lib/sidebar-layout';

const KEY_STEP = 16;

export function SidebarResizeHandle({
  width,
  viewportWidth,
  target,
  onCommit,
  onCollapse,
}: {
  width: number;
  viewportWidth?: number;
  /** Element whose inline `--sidebar-width` drives the grid. */
  target: () => HTMLElement | null;
  onCommit: (width: number) => void;
  /** Optional: invoked when dragged narrower than the collapse threshold. */
  onCollapse?: () => void;
}) {
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []);

  const measuredViewport = viewportWidth ?? (typeof window === 'undefined' ? undefined : window.innerWidth);
  const maxWidth = measuredViewport === undefined ? 460 : resolveSidebarMaxWidth(measuredViewport);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const root = target();
    if (!root) return;
    const startX = event.clientX;
    let rawNext = width;
    let next = clampSidebarWidthForViewport(width, window.innerWidth);
    let frame = 0;

    const overlay = document.createElement('div');
    overlay.className = 'sidebar-resize-overlay';
    document.body.appendChild(overlay);
    root.dataset.resizing = 'sidebar';

    const onMove = (move: globalThis.PointerEvent) => {
      rawNext = width + move.clientX - startX;
      next = clampSidebarWidthForViewport(rawNext, window.innerWidth);
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        root.style.setProperty('--sidebar-width', `${next}px`);
      });
    };
    const finish = () => {
      cleanup();
      if (onCollapse && shouldCollapseSidebarOnDrag(rawNext)) {
        root.style.setProperty('--sidebar-width', `${width}px`);
        onCollapse();
        return;
      }
      onCommit(next);
    };
    const cleanup = () => {
      if (frame) cancelAnimationFrame(frame);
      overlay.remove();
      delete root.dataset.resizing;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      cleanupRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    cleanupRef.current = cleanup;
  };

  const onDoubleClick = () => {
    const root = target();
    const reset = clampSidebarWidthForViewport(SIDEBAR_DEFAULT_WIDTH, window.innerWidth);
    root?.style.setProperty('--sidebar-width', `${reset}px`);
    onCommit(reset);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const delta = event.key === 'ArrowLeft' ? -KEY_STEP : event.key === 'ArrowRight' ? KEY_STEP : 0;
    if (!delta) return;
    event.preventDefault();
    onCommit(clampSidebarWidthForViewport(width + delta, window.innerWidth));
  };

  return (
    <div
      className="sidebar-resize-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整侧栏宽度（双击恢复默认）"
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={maxWidth}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
    />
  );
}
