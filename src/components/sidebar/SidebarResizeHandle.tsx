import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react';
import { clampSidebarWidth, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from '../../lib/sidebar-layout';

const KEY_STEP = 16;

/**
 * The sidebar's right edge. Dragging writes `--sidebar-width` straight onto the workspace root once
 * per frame (no React render per pointer move) and commits the final width on release. A transparent
 * full-window overlay keeps the pointer away from terminals and webviews while dragging.
 */
export function SidebarResizeHandle({
  width,
  target,
  onCommit,
}: {
  width: number;
  /** Element whose inline `--sidebar-width` drives the grid. */
  target: () => HTMLElement | null;
  onCommit: (width: number) => void;
}) {
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const root = target();
    if (!root) return;
    const startX = event.clientX;
    let next = width;
    let frame = 0;

    const overlay = document.createElement('div');
    overlay.className = 'sidebar-resize-overlay';
    document.body.appendChild(overlay);
    root.dataset.resizing = 'sidebar';

    const onMove = (move: globalThis.PointerEvent) => {
      next = clampSidebarWidth(width + move.clientX - startX);
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        root.style.setProperty('--sidebar-width', `${next}px`);
      });
    };
    const finish = () => {
      cleanup();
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

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const delta = event.key === 'ArrowLeft' ? -KEY_STEP : event.key === 'ArrowRight' ? KEY_STEP : 0;
    if (!delta) return;
    event.preventDefault();
    onCommit(clampSidebarWidth(width + delta));
  };

  return (
    <div
      className="sidebar-resize-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整侧栏宽度"
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={SIDEBAR_MAX_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
    />
  );
}
