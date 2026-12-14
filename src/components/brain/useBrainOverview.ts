import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrainOverview, BrainTarget } from '../../types';

export interface BrainOverviewState {
  overview: BrainOverview | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
}

/** Memory panel data for one conversation; reloads after any /brain write and when asked to. */
export function useBrainOverview(target: BrainTarget | null): BrainOverviewState {
  const owner = target ? JSON.stringify(target) : '';
  const [state, setState] = useState<{ owner: string; overview: BrainOverview | null; error: string | null }>({ owner: '', overview: null, error: null });
  const [loading, setLoading] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const seq = useRef(0);
  const refresh = useCallback(() => setEpoch((value) => value + 1), []);
  useEffect(() => {
    const api = window.vibeMeet;
    const offs = [api?.onBrainChanged?.(refresh), api?.onBrainInvalidate?.(refresh)];
    return () => offs.forEach((off) => off?.());
  }, [refresh]);
  useEffect(() => {
    const load = window.vibeMeet?.brainOverview;
    const n = ++seq.current;
    if (!owner || !load) {
      setState({ owner, overview: null, error: null });
      setLoading(false);
      return;
    }
    setLoading(true);
    void load({ target: JSON.parse(owner) as BrainTarget }).then((response) => {
      if (n !== seq.current) return;
      setState(response.ok ? { owner, overview: response.overview, error: null } : { owner, overview: null, error: response.error });
    }, () => {
      if (n === seq.current) setState({ owner, overview: null, error: '无法读取项目记忆。' });
    }).finally(() => {
      if (n === seq.current) setLoading(false);
    });
  }, [owner, epoch]);
  const current = state.owner === owner;
  return { overview: current ? state.overview : null, error: current ? state.error : null, loading, refresh };
}
