import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CatalogSource, LocalToolChecks, ModelCatalogScope, ProviderModels } from '../types';
import { localToolsStore } from '../lib/local-tools-store';

function versionKey({ id, programId, version }: LocalToolChecks) {
  // Match catalogOrigin: while rescanning the same agy, a verified version
  // remains effective. A first check, failure or changed result still differs.
  const agy = id === 'antigravity';
  const retained = agy && programId && version.phase === 'checking' && version.version && !version.issue;
  return JSON.stringify([retained ? 'done' : version.phase, version.version, version.issue, agy && programId]);
}

/** Only a mounted, scoped picker discovers missing catalogs. Workbench reads stay passive. */
export function useProviderModels(cliId: CatalogSource | null, scope?: ModelCatalogScope, priority = true, loginRevision?: number | null, programId?: string) {
  const [state, setState] = useState<{ key: string; value: ProviderModels }>();
  const [refreshing, setRefreshing] = useState(false);
  const serial = useRef(0);
  const owner = useRef<string>();
  const version = useRef<string>();
  const displayedDomain = useRef<string>();
  const revokedWhileReading = useRef<Set<string>>();
  const awaitingStartup = useRef(false);
  const discovering = useRef(false);
  const program = useRef<string | undefined>(undefined);
  const checked = useRef<number | null>(null);
  const key = JSON.stringify([cliId, scope, loginRevision, programId]);
  const load = useCallback(async (refresh = false, discover = !!scope) => {
    if (!cliId) return;
    const request = ++serial.current;
    const revoked = cliId === 'antigravity' ? new Set<string>() : undefined;
    revokedWhileReading.current = revoked;
    discovering.current = !!scope && discover && !refresh;
    if (scope && refresh) awaitingStartup.current = true;
    if (!scope && cliId === 'codex' && refresh) owner.current = crypto.randomUUID();
    setRefreshing(refresh || discover);
    // A new picker can join an already running host refresh. Waiting is
    // cache-only and never repeats a user's explicit request.
    const read = (wait: boolean) => window.vibeMeet?.agentSessions?.providerModels?.({
      provider: cliId, scope, owner: owner.current, priority, ...(wait ? { waitForRefresh: true } : { refresh, discover }),
    }).catch(() => null);
    let result = await read(false);
    while (request === serial.current) {
      // The first reply may still be crossing IPC when another window signs out.
      if (result?.ok && result.withdrawalKey && revoked?.has(result.withdrawalKey) && !result.loginRequired) {
        result = { ok: true, models: [], suggestions: [], efforts: [], loginRequired: true, stale: true,
          notice: '尚未登录，请在程序中自行登录后刷新。' };
      }
      const pending = !!(result?.ok && result.pending);
      setRefreshing(pending);
      // A pending snapshot is only a subscription. A passive re-read after
      // invalidation must not consume an interrupted user-initiated lookup.
      if (discover || refresh) {
        program.current = result?.ok ? result.programId : undefined;
        checked.current = result?.ok ? result.authVersion ?? null : null;
        if (!pending && (!result?.ok || result.available)) awaitingStartup.current = false;
      }
      displayedDomain.current = result?.ok ? result.withdrawalKey : undefined;
      if (result?.ok) setState({ key, value: result });
      else setState({ key, value: { models: [], suggestions: [], efforts: [], notice: '目录读取失败，请重试。' } });
      if (!pending) {
        revokedWhileReading.current = undefined;
        discovering.current = false;
        if (!scope) owner.current = undefined;
        return;
      }
      result = await read(true);
    }
  }, [cliId, key, priority]); // scope is a serializable host reference, not an arbitrary cwd.
  useLayoutEffect(() => {
    const cancel = () => {
      const previous = owner.current;
      owner.current = undefined;
      if (cliId && previous) return window.vibeMeet?.agentSessions?.providerModels?.({
        provider: cliId, scope, owner: previous, cancel: true,
      }).catch(() => {});
    };
    displayedDomain.current = undefined;
    if (scope && cliId) owner.current = crypto.randomUUID();
    // A masked account summary can arrive between model/list and the
    // final IPC. It is not an effective version or login transition.
    const initialCheck = scope && cliId && localToolsStore.getSnapshot().checks[cliId];
    version.current = initialCheck ? versionKey(initialCheck) : undefined;
    program.current = initialCheck ? initialCheck.programId : undefined;
    if (!cliId) { setState(undefined); setRefreshing(false); }
    checked.current = loginRevision ?? null;
    awaitingStartup.current = !!scope;
    const initial = serial.current;
    if (priority) void load();
    else queueMicrotask(() => { if (initial === serial.current) void load(); });
    // A tool/check broadcast can be immediately followed by a catalog
    // invalidation for that same change. Coalesce them across the cancel IPC.
    let resume = false;
    let resetVersionRevision: number | undefined;
    const reset = (startup?: boolean, pathChanged = false) => {
      const generation = ++serial.current;
      displayedDomain.current = undefined;
      // Coalesce late PATH changes while cancelling. A different invalidation
      // (e.g. an account change) must also revoke that pending continuation.
      discovering.current &&= pathChanged;
      if (startup !== undefined) resume = startup && awaitingStartup.current;
      const cancelled = cancel();
      if (scope && cliId) owner.current = crypto.randomUUID();
      setState(undefined);
      void Promise.resolve(cancelled).then(() => {
        if (serial.current !== generation) return;
        const discover = (resume || discovering.current) && awaitingStartup.current;
        resume = false;
        void load(false, discover);
      });
    };
    const api = window.vibeMeet;
    const off = cliId ? [
      api.agentSessions?.onRoomCatalogInvalidated?.((id, reason, withdrawn) => {
        if (id && id !== cliId) return;
        // The check may already have cancelled the old reader and resumed
        // discovery before the paired host invalidation crosses IPC.
        if (typeof reason === 'object' && resetVersionRevision !== undefined &&
            reason.checksRevision === resetVersionRevision) return;
        if (withdrawn && displayedDomain.current !== withdrawn) {
          revokedWhileReading.current?.add(withdrawn);
          return;
        }
        // Only an interrupted initial lookup may follow a late PATH. A passive
        // waiter, a settled picker and the workbench must only withdraw old rows.
        reset(undefined, reason === 'launch-path');
      }),
      scope && api.localTools?.onChanged(tools => {
        const id = tools.find(tool => tool.id === cliId)?.programId;
        if (id !== program.current) { program.current = id; reset(!!id); }
      }), scope && api.cliEnv?.onChanged(() => { awaitingStartup.current = false; reset(); }),
      scope && api.localTools?.onChecksChanged?.(({ checks, revision }) => {
        const check = checks.find(c => c.id === cliId);
        if (!check) return;
        const auth = check.auth;
        const stamp = auth?.phase === 'checking' ? -1 : auth?.checkedAt ?? null;
        const next = versionKey(check);
        const versionChanged = version.current !== next && (version.current !== undefined || awaitingStartup.current);
        version.current = next;
        if (stamp === checked.current && !versionChanged) return;
        if (versionChanged) resetVersionRevision = revision;
        checked.current = stamp;
        reset(stamp !== -1 && check.version.phase !== 'checking');
      }),
    ] : [];
    return () => {
      serial.current++;
      revokedWhileReading.current = undefined;
      awaitingStartup.current = discovering.current = false;
      void cancel();
      off.forEach(fn => fn?.());
    };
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
