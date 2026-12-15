import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrainTarget, MemoryOverview } from '../../types';

export interface MemoryOverviewState {
  overview: MemoryOverview | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
}

type Loaded = { ok: true; overview: MemoryOverview } | { ok: false; error: string };
// The panel, the tidy-up line and every composer ask for the same conversation after the same write:
// one request answers all of them, and one that started before a later change is never reused.
const shared = new Map<string, { at: number; request: Promise<Loaded> }>();
let changedAt = 0;
function loadShared(owner: string): Promise<Loaded> {
  const current = shared.get(owner);
  if (current && current.at >= changedAt) return current.request;
  const target = owner === 'null' ? null : (JSON.parse(owner) as BrainTarget);
  const entry = { at: Date.now(), request: window.vibeMeet!.memory!.overview({ target }) as Promise<Loaded> };
  shared.set(owner, entry);
  const forget = () => { if (shared.get(owner) === entry) shared.delete(owner); };
  entry.request.then(forget, forget);
  return entry.request;
}

/** Memory panel data for one conversation (or only the person's layer with none); reloads on any change. */
export function useMemoryOverview(target: BrainTarget | null, enabled = true): MemoryOverviewState {
  const owner = JSON.stringify(target);
  const [state, setState] = useState<{ owner: string; overview: MemoryOverview | null; error: string | null }>({ owner: '', overview: null, error: null });
  const [loading, setLoading] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const seq = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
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
    const api = window.vibeMeet?.memory;
    const offs = [api?.onChanged(refresh), api?.onTidied(refresh)];
    return () => offs.forEach((off) => off?.());
  }, [refresh]);
  useEffect(() => {
    const n = ++seq.current;
    if (!enabled || !window.vibeMeet?.memory) {
      setState({ owner, overview: null, error: null });
      setLoading(false);
      return;
    }
    setLoading(true);
    void loadShared(owner).then((response) => {
      if (n !== seq.current) return;
      setState(response.ok ? { owner, overview: response.overview, error: null } : { owner, overview: null, error: response.error });
    }, () => {
      if (n === seq.current) setState({ owner, overview: null, error: '无法读取记忆。' });
    }).finally(() => {
      if (n === seq.current) setLoading(false);
    });
  }, [owner, epoch, enabled]);
  const current = state.owner === owner;
  return { overview: current ? state.overview : null, error: current ? state.error : null, loading, refresh };
}
