import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrainOverview, BrainTarget } from '../../types';

export interface BrainOverviewState {
  overview: BrainOverview | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
}

type Loaded = { ok: true; overview: BrainOverview } | { ok: false; error: string };
// The panel and every mounted composer notice ask for the same conversation after the same write.
// One request answers all of them; a request that started before a later change is never reused.
const shared = new Map<string, { at: number; request: Promise<Loaded> }>();
let changedAt = 0;
function loadShared(owner: string, load: (opts: { target: BrainTarget }) => Promise<Loaded>): Promise<Loaded> {
  const current = shared.get(owner);
  if (current && current.at >= changedAt) return current.request;
  const entry = { at: Date.now(), request: load({ target: JSON.parse(owner) as BrainTarget }) };
  shared.set(owner, entry);
  const forget = () => { if (shared.get(owner) === entry) shared.delete(owner); };
  entry.request.then(forget, forget);
  return entry.request;
}

/** Memory panel data for one conversation; reloads after any /brain write and when asked to. */
export function useBrainOverview(target: BrainTarget | null): BrainOverviewState {
  const owner = target ? JSON.stringify(target) : '';
  const [state, setState] = useState<{ owner: string; overview: BrainOverview | null; error: string | null }>({ owner: '', overview: null, error: null });
  const [loading, setLoading] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const seq = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A write fires both a change and an invalidation; reload once for the pair.
  const refresh = useCallback(() => {
    changedAt = Date.now() + 1;
    if (pending.current) return;
    pending.current = setTimeout(() => {
      pending.current = null;
      setEpoch((value) => value + 1);
    }, 40);
  }, []);
  useEffect(() => () => { if (pending.current) clearTimeout(pending.current); }, []);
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
    void loadShared(owner, load).then((response) => {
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
