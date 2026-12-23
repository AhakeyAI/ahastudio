import { useEffect, useState } from 'react';
import type { AgentDriverId, ProviderModels } from '../types';

/** A CLI's model list, known model ids and effort levels; null while they load. */
export function useProviderModels(cliId: AgentDriverId | null): ProviderModels | null {
  const [state, setState] = useState<{ cliId: string; value: ProviderModels } | null>(null);
  useEffect(() => {
    if (!cliId) return;
    let live = true;
    const empty: ProviderModels = { models: [], suggestions: [], efforts: [] };
    const load = window.vibeMeet?.agentSessions?.providerModels;
    void (load ? load({ provider: cliId }).catch(() => null) : Promise.resolve(null)).then((res) => {
      if (live) setState({ cliId, value: res?.ok ? { models: res.models, suggestions: res.suggestions, efforts: res.efforts } : empty });
    });
    return () => { live = false; };
  }, [cliId]);
  return state && state.cliId === cliId ? state.value : null;
}
