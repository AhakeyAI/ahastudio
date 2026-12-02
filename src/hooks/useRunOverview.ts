import { useCallback, useEffect, useRef, useState } from 'react';
import { getOrchestrationTransport } from '../lib/orchestration-transport';
import type { OrchestrationRunOverview } from '../types';

const REFRESH_DEBOUNCE_MS = 300;

/** Streams one run's overview: fetched on selection, then re-fetched after that run's events. */
export function useRunOverview(runId: string | null): {
  overview: OrchestrationRunOverview | null;
  error: string | null;
  refresh: () => void;
} {
  const [state, setState] = useState<{ runId: string | null; overview: OrchestrationRunOverview | null; error: string | null }>(
    { runId: null, overview: null, error: null },
  );
  const generation = useRef(0);

  const refresh = useCallback(() => {
    if (!runId) return;
    const token = ++generation.current;
    void getOrchestrationTransport().runOverview({ runId }).then((res) => {
      if (token !== generation.current) return;
      setState(res.ok ? { runId, overview: res.overview, error: null } : (prev) => ({ ...prev, runId, error: res.error }));
    });
  }, [runId]);

  useEffect(() => {
    if (!runId) return;
    refresh();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = getOrchestrationTransport().onEvent((event) => {
      if (event.runId && event.runId !== runId) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(refresh, REFRESH_DEBOUNCE_MS);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
      generation.current += 1;
    };
  }, [runId, refresh]);

  return state.runId === runId ? { overview: state.overview, error: state.error, refresh } : { overview: null, error: null, refresh };
}
