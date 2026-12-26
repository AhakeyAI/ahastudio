import { useCallback, useEffect, useRef, useState } from 'react';
import { getWorkstreamTransport, type TransportResult } from '../lib/workstream-transport';
import type { WorkstreamObjectiveAction, WorkstreamObjectiveLimits, WorkstreamObjectiveView } from '../types';

export type SaveObjective = (input: { goal: string; criteria: string[]; limits: WorkstreamObjectiveLimits; resumeOnRestart: boolean }) => Promise<string | null>;
export type ActOnObjective = (action: WorkstreamObjectiveAction, note?: string, opts?: { stopAgents?: boolean }) => Promise<string | null>;

/** The objective of one Workstream, kept fresh over its changes. `save` and `act` resolve to an error message or null. */
export function useWorkstreamObjective(workstreamId: string | null) {
  const [state, setState] = useState<{ id: string; view: WorkstreamObjectiveView | null; error: string | null } | null>(null);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    if (!workstreamId) return;
    const seq = ++request.current;
    const res = await getWorkstreamTransport().objective({ workstreamId });
    if (seq !== request.current) return;
    setState((current) => (res.ok
      ? { id: workstreamId, view: res.objective, error: null }
      : { id: workstreamId, view: current?.id === workstreamId ? current.view : null, error: res.error }));
  }, [workstreamId]);

  useEffect(() => {
    if (!workstreamId) return;
    void refresh();
    const off = getWorkstreamTransport().onEvent((event) => {
      if (event.workstreamId === workstreamId) void refresh();
    });
    return () => {
      request.current += 1;
      off();
    };
  }, [workstreamId, refresh]);

  const apply = useCallback((id: string, res: TransportResult<{ objective: WorkstreamObjectiveView }>): string | null => {
    if (!res.ok) {
      void refresh();
      return res.error;
    }
    request.current += 1;
    setState({ id, view: res.objective, error: null });
    return null;
  }, [refresh]);

  const save = useCallback<SaveObjective>(async (input) => (
    workstreamId ? apply(workstreamId, await getWorkstreamTransport().setObjective({ workstreamId, ...input })) : '没有选中 Workstream'
  ), [workstreamId, apply]);
  const act = useCallback<ActOnObjective>(async (action, note, opts) => (
    workstreamId ? apply(workstreamId, await getWorkstreamTransport().objectiveAction({ workstreamId, action, ...(note ? { note } : {}), ...(opts?.stopAgents ? { stopAgents: true } : {}) })) : '没有选中 Workstream'
  ), [workstreamId, apply]);

  const own = state?.id === workstreamId ? state : null;
  return { view: own?.view ?? null, error: own?.error ?? null, save, act };
}
