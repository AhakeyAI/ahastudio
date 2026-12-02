import { useEffect, useRef, useState } from 'react';
import { applyBoardPage, BOARD_CURSOR_PAGE, boardCursorTail, EMPTY_BOARD_CURSOR, type BoardCursor } from '../lib/board-cursor';
import { getOrchestrationTransport } from '../lib/orchestration-transport';

const REFRESH_DEBOUNCE_MS = 250;
const MAX_PAGES_PER_PULL = 8;

/** Follows a run's board by cursor: pages from the last seen seq after each of that run's events. */
export function useBoardCursor(runId: string | null): BoardCursor {
  const [cursor, setCursor] = useState<BoardCursor>(EMPTY_BOARD_CURSOR);
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;

  useEffect(() => {
    if (!runId) return;
    let cancelled = false;
    let pulling = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pull = async () => {
      if (pulling) { again = true; return; }
      pulling = true;
      try {
        let current = cursorRef.current.runId === runId ? cursorRef.current : { ...EMPTY_BOARD_CURSOR, runId };
        for (let page = 0; page < MAX_PAGES_PER_PULL && !cancelled; page += 1) {
          const res = await getOrchestrationTransport().boardSince({ runId, since: boardCursorTail(current), limit: BOARD_CURSOR_PAGE });
          if (!res.ok || cancelled) break;
          const next = applyBoardPage(current, runId, res);
          // A reset board restarts from zero on the next page.
          const reset = boardCursorTail(next) < boardCursorTail(current);
          current = next;
          cursorRef.current = next;
          setCursor(next);
          if (!reset && res.posts.length < BOARD_CURSOR_PAGE) break;
        }
      } finally {
        pulling = false;
        if (again && !cancelled) { again = false; void pull(); }
      }
    };
    void pull();
    const off = getOrchestrationTransport().onEvent((event) => {
      if (event.runId && event.runId !== runId) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void pull(), REFRESH_DEBOUNCE_MS);
    });
    return () => {
      cancelled = true;
      off();
      if (timer) clearTimeout(timer);
    };
  }, [runId]);

  return cursor.runId === runId ? cursor : EMPTY_BOARD_CURSOR;
}
