import { useCallback, useEffect, useRef, useState } from 'react';
import type { CatalogSource, ModelCatalogScope, ProviderModels } from '../types';

/** Only a mounted, scoped picker discovers missing catalogs. Workbench reads stay passive. */
export function useProviderModels(cliId: CatalogSource | null, scope?: ModelCatalogScope, priority = true) {
  const [state, setState] = useState<{ key: string; value: ProviderModels }>();
  const [refreshing, setRefreshing] = useState(false);
  const serial = useRef(0);
  const awaitingStartup = useRef(false);
  const program = useRef<string | undefined>(undefined);
  const checked = useRef<number | null>(null);
  const key = JSON.stringify([cliId, scope]);
  const load = useCallback(async (refresh = false, discover = !!scope) => {
    if (!cliId) return;
    const request = ++serial.current;
    setRefreshing(refresh || discover);
    // A new picker can join an already running host refresh. Waiting is
    // cache-only and never repeats a user's explicit request.
    const read = (wait: boolean) => window.vibeMeet?.agentSessions?.providerModels?.({
      provider: cliId, scope, ...(wait ? { waitForRefresh: true } : { refresh, discover }),
    }).catch(() => null);
    let result = await read(false);
    while (request === serial.current) {
      const pending = !!(result?.ok && result.pending);
      setRefreshing(pending);
      program.current = result?.ok ? result.programId : undefined;
      checked.current = result?.ok ? result.authVersion ?? null : null;
      if (result?.ok && result.available) awaitingStartup.current = false;
      if (result?.ok) setState({ key, value: result });
      else setState({ key, value: { models: [], suggestions: [], efforts: [], notice: '目录读取失败，请重试。' } });
      if (!pending) return;
      result = await read(true);
    }
  }, [cliId, key]); // scope is a serializable host reference, not an arbitrary cwd.
  useEffect(() => {
    awaitingStartup.current = !!scope;
    const initial = serial.current;
    if (priority) void load();
    else queueMicrotask(() => { if (initial === serial.current) void load(); });
    const reset = (startup = false) => {
      serial.current++;
      setState(undefined);
      // A preference change isn't a second user open. Drop the old result
      // immediately and only re-read local evidence for the new context.
      void load(false, startup && awaitingStartup.current);
    };
    const api = window.vibeMeet;
    const scoped = scope && cliId;
    const off = scoped ? [
      cliId === 'codex' ? api.agentSessions?.onRoomCatalogInvalidated?.(() => reset()) : undefined,
      api.localTools?.onChanged(tools => {
        const id = tools.find(tool => tool.id === cliId)?.programId;
        if (id !== program.current) { program.current = id; reset(!!id); }
      }), api.cliEnv?.onChanged(() => { awaitingStartup.current = false; reset(); }),
      api.localTools?.onChecksChanged?.(({ checks }) => {
        const auth = checks.find(c => c.id === cliId)?.auth;
        const stamp = auth?.phase === 'checking' ? -1 : auth?.checkedAt ?? null;
        if (stamp === checked.current) return;
        checked.current = stamp;
        reset(stamp !== -1);
      }),
    ] : [];
    return () => { serial.current++; off.forEach(fn => fn?.()); };
  }, [load, priority]);
  const at = state?.key === key && state.value.fetchedAt;
  useEffect(() => {
    if (!at || refreshing) return;
    const delay = at + 600_000 - Date.now();
    if (delay > 0) {
      const timer = setTimeout(() => void load(false, false), delay + 5);
      return () => clearTimeout(timer);
    }
  }, [at, load, refreshing]);
  const reload = useCallback(() => load(true), [load]);
  return state?.key === key && state ? { ...state.value, reload, refreshing } : null;
}
