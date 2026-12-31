import { useCallback, useEffect, useRef, useState } from 'react';
import { getWorkstreamTransport } from '../lib/workstream-transport';
import type { AgentModelRole, AgentModelSetting, TaskModelRole, TaskSkillOverrideValue, WorkstreamAgentModelsView } from '../types';

/** The model settings of one Workstream, kept fresh over its own changes and the global defaults. */
export function useWorkstreamAgentModels(workstreamId: string | null) {
  const [state, setState] = useState<{ id: string; view: WorkstreamAgentModelsView | null; error: string | null } | null>(null);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    if (!workstreamId) return;
    const seq = ++request.current;
    const res = await getWorkstreamTransport().agentModels({ workstreamId });
    if (seq !== request.current) return;
    setState((current) => (res.ok
      ? { id: workstreamId, view: res.agentModels, error: null }
      : { id: workstreamId, view: current?.id === workstreamId ? current.view : null, error: res.error }));
  }, [workstreamId]);

  useEffect(() => {
    if (!workstreamId) return;
    void refresh();
    const offWorkstream = getWorkstreamTransport().onEvent((event) => {
      if (event.workstreamId === workstreamId) void refresh();
    });
    const offGlobal = window.vibeMeet?.orchestrationSettings?.onChanged?.(() => void refresh());
    return () => {
      request.current += 1;
      offWorkstream();
      offGlobal?.();
    };
  }, [workstreamId, refresh]);

  const save = useCallback(async (role: AgentModelRole, setting: AgentModelSetting | null): Promise<string | null> => {
    if (!workstreamId) return '没有选中 Workstream';
    const res = await getWorkstreamTransport().setAgentModel({ workstreamId, role, setting });
    if (!res.ok) return res.error;
    request.current += 1;
    setState({ id: workstreamId, view: res.agentModels, error: null });
    return null;
  }, [workstreamId]);

  const saveSkill = useCallback(async (role: TaskModelRole, value: TaskSkillOverrideValue): Promise<string | null> => {
    if (!workstreamId) return '没有选中 Workstream';
    const res = await getWorkstreamTransport().setTaskSkill({ workstreamId, role, value });
    if (!res.ok) return res.error;
    request.current += 1;
    setState({ id: workstreamId, view: res.agentModels, error: null });
    return null;
  }, [workstreamId]);

  const own = state?.id === workstreamId ? state : null;
  return { view: own?.view ?? null, error: own?.error ?? null, save, saveSkill };
}
