import { useEffect, useState } from 'react';
import type { AgentHarness } from '../types';

/** The CLIs a role can run on and why one cannot; `harnesses` is null while they load. */
export function useAgentHarnesses(): { harnesses: AgentHarness[] | null; error: string | null } {
  const [state, setState] = useState<{ harnesses: AgentHarness[] | null; error: string | null }>({ harnesses: null, error: null });
  useEffect(() => {
    let live = true;
    const load = window.vibeMeet?.agentSessions?.harnesses;
    void (async () => {
      try {
        const res = load ? await load() : { ok: false as const, error: '当前环境不能读取 CLI 列表' };
        if (live) setState(res.ok ? { harnesses: res.harnesses, error: null } : { harnesses: [], error: res.error });
      } catch (cause) {
        if (live) setState({ harnesses: [], error: cause instanceof Error ? cause.message : String(cause) });
      }
    })();
    return () => { live = false; };
  }, []);
  return state;
}
