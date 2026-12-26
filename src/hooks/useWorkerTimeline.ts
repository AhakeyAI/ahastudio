import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { timelineSnapshotStore, type WorkerTimelineState } from '../lib/timeline-snapshot-store';

export type { WorkerTimelineState } from '../lib/timeline-snapshot-store';

const noop = () => {};

/**
 * Loads a direct agent session's timeline (live or archived) and keeps it current from pushed
 * patches. A session seen recently paints its cached snapshot at once (`loading: false`) while a
 * background read merges in. Swarm members and Workstream agents have their own transport-specific
 * hooks; the v1 orchestration Worker timeline path is retired (W4b).
 */
export function useWorkerTimeline(sessionId?: string, reloadKey = 0, hidden = false): WorkerTimelineState {
  const subscribe = useCallback(
    (listener: () => void) => (sessionId ? timelineSnapshotStore.subscribe(sessionId, listener) : noop),
    [sessionId],
  );
  const getSnapshot = useCallback(() => timelineSnapshotStore.getState(sessionId), [sessionId]);
  const state = useSyncExternalStore(subscribe, getSnapshot);

  // Release the detail stream while hidden. Keep observing eviction so the view
  // cannot retain a full snapshot after the cache has freed it.
  useEffect(() => (sessionId && !hidden ? timelineSnapshotStore.open(sessionId) : undefined), [sessionId, reloadKey, hidden]);

  return state;
}
