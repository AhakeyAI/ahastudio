import { useEffect, useState } from 'react';
import { applyWorkerTimelinePatch } from '../lib/worker-timeline-model';
import type { WorkerTimelinePatch, WorkerTimelineSnapshot } from '../types';

export interface WorkerTimelineState {
  timeline: WorkerTimelineSnapshot | null;
  loading: boolean;
  error: string | null;
}

/**
 * Loads a direct agent session's timeline (live or archived) and keeps it current from pushed
 * patches. Swarm members and Workstream agents have their own transport-specific hooks; the v1
 * orchestration Worker timeline path is retired (W4b).
 */
export function useWorkerTimeline(sessionId?: string, reloadKey = 0): WorkerTimelineState {
  const [state, setState] = useState<WorkerTimelineState>({ timeline: null, loading: true, error: null });

  useEffect(() => {
    const api = window.vibeMeet?.agentSessions;
    if (!sessionId || !api?.timeline) {
      setState({ timeline: null, loading: false, error: null });
      return;
    }
    let cancelled = false;
    let loaded = false;
    let current: WorkerTimelineSnapshot | null = null;
    const buffered: WorkerTimelinePatch[] = [];
    const matches = (patch: WorkerTimelinePatch) =>
      !current?.workerHandle || patch.workerHandle === current.workerHandle || patch.workerHandle === sessionId;
    const off = api.onTimelinePatch?.((patch) => {
      if (!loaded) {
        buffered.push(patch);
        return;
      }
      if (!matches(patch)) return;
      current = applyWorkerTimelinePatch(current, patch);
      setState({ timeline: current, loading: false, error: null });
    });
    setState((prev) => ({ ...prev, loading: true }));
    void api.timeline({ id: sessionId })
      .then((res) => {
        if (cancelled) return;
        loaded = true;
        if (!res.ok) {
          setState({ timeline: null, loading: false, error: res.error ?? '会话记录不可用' });
          return;
        }
        current = res.timeline;
        for (const patch of buffered.splice(0)) {
          if (matches(patch)) current = applyWorkerTimelinePatch(current, patch);
        }
        setState({ timeline: current, loading: false, error: null });
      });
    return () => {
      cancelled = true;
      off?.();
    };
  }, [sessionId, reloadKey]);

  return state;
}
