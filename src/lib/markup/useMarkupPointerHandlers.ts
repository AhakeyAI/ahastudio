// Adapted from Orca 9632b2a32d1, src/renderer/src/components/browser-pane/annotate/drawing/useMarkupPointerHandlers.ts
// Copyright (c) 2026 Lovecast Inc. MIT. See THIRD_PARTY_NOTICES.md.
import { useCallback } from 'react';
import type React from 'react';

import type { PendingText } from './useMarkupEditor';
import type { MarkupPoint, MarkupTool } from './markup-drawing-model';
import {
  beginDrawGesture,
  beginEraseGesture,
  cancelGesture,
  endGesture,
  moveGesture,
  type MarkupEditorState,
} from './markup-gesture';
import type { TextInkBoxMeasurer } from './markup-shape-hit-test';

export type MarkupPointerParams = {
  busy: boolean;
  tool: MarkupTool;
  color: string;
  width: number;
  pendingText: PendingText | null;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  measureTextInkBox: TextInkBoxMeasurer;
  setPendingText: (value: PendingText | null) => void;
  setState: React.Dispatch<React.SetStateAction<MarkupEditorState>>;
};

export function useMarkupPointerHandlers(params: MarkupPointerParams) {
  const { busy, tool, color, width, pendingText, canvasRef, measureTextInkBox, setPendingText, setState } = params;

  const pointFromEvent = useCallback(
    (event: { clientX: number; clientY: number }): MarkupPoint => {
      const canvas = canvasRef.current;
      if (!canvas) {
        return { x: 0, y: 0 };
      }
      const rect = canvas.getBoundingClientRect();
      return {
        x: ((event.clientX - rect.left) * canvas.offsetWidth) / rect.width,
        y: ((event.clientY - rect.top) * canvas.offsetHeight) / rect.height,
      };
    },
    [canvasRef],
  );

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      if (busy || event.button !== 0) {
        return;
      }
      const point = pointFromEvent(event);
      if (tool === 'text') {
        // With a text input open, this click commits via blur instead of opening another placement.
        if (pendingText) {
          return;
        }
        // Why: keep focus off the canvas so the mounting text input keeps it.
        event.preventDefault();
        setPendingText({ x: point.x, y: point.y, initial: '' });
        return;
      }
      event.currentTarget.setPointerCapture(event.pointerId);
      const { pointerId } = event;
      if (tool === 'eraser') {
        setState((state) => beginEraseGesture(state, pointerId, point, measureTextInkBox));
        return;
      }
      const id = crypto.randomUUID();
      const shape =
        tool === 'pen' || tool === 'highlight'
          ? { id, kind: tool, color, width, points: [point] }
          : { id, kind: tool, color, width, from: point, to: point };
      setState((state) => beginDrawGesture(state, pointerId, shape));
    },
    [busy, color, measureTextInkBox, pendingText, pointFromEvent, setPendingText, setState, tool, width],
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const point = pointFromEvent(event);
      const { pointerId } = event;
      setState((state) => moveGesture(state, pointerId, point, measureTextInkBox));
    },
    [measureTextInkBox, pointFromEvent, setState],
  );

  const onPointerUp = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const { pointerId } = event;
      // Chromium can coalesce the last move of a short drag into pointerup.
      const point = pointFromEvent(event);
      setState((state) => {
        const g = state.gesture;
        if (g?.kind === 'draw' && (g.shape.kind === 'pen' || g.shape.kind === 'highlight')) {
          const last = g.shape.points.at(-1);
          if (last?.x === point.x && last.y === point.y) return endGesture(state, pointerId);
        }
        return endGesture(moveGesture(state, pointerId, point, measureTextInkBox), pointerId);
      });
    },
    [measureTextInkBox, pointFromEvent, setState],
  );

  const onPointerCancel = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const { pointerId } = event;
      setState((state) => cancelGesture(state, pointerId));
    },
    [setState],
  );

  return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel };
}
