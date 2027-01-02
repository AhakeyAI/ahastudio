import type {
  CliTerminalAction,
  CliUpdateCheck,
  CodexAccountSummary,
  EnvironmentItem,
  LocalToolChecks,
  LocalToolSummary,
  LocalToolsMeta,
  ModelCatalogScope,
  VibeMeetApi,
} from '../types';

/**
 * Local tools for the settings page (and later onboarding): the discovery result first, then version,
 * sign-in and environment checks as they arrive. Every window keeps its own copy and follows the
 * host's broadcasts; answers older than the newest one seen are dropped.
 */

export type LocalToolsBridge = NonNullable<VibeMeetApi['localTools']>;

export interface LocalToolsState {
  /** The first discovery list arrived. */
  loaded: boolean;
  tools: LocalToolSummary[];
  checks: Record<string, LocalToolChecks>;
  checksRevision: number;
  updates: Record<string, CliUpdateCheck>;
  checkingUpdates: boolean;
  environment: EnvironmentItem[] | null;
  meta: LocalToolsMeta | null;
  /** Terminal windows this app opened and that have not closed yet, by tool id. */
  terminals: Record<string, CliTerminalAction>;
  /** Terminals whose close cannot be observed, e.g. Terminal.app. */
  manualTerminals: Record<string, CliTerminalAction>;
  refreshing: boolean;
  /** Tool ids with a choose / reset in progress. */
  busy: Record<string, true>;
  error: string | null;
}

const EMPTY: LocalToolsState = {
  loaded: false, tools: [], checks: {}, checksRevision: -1, updates: {}, checkingUpdates: false, environment: null, meta: null,
  terminals: {}, manualTerminals: {}, refreshing: false, busy: {}, error: null,
};

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export type ActionResult = { ok: true } | { ok: false; error: string };

export function createLocalToolsStore(api: () => LocalToolsBridge | undefined) {
  let state: LocalToolsState = EMPTY;
  let started = false;
  let offs: (() => void)[] = [];
  let loading: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  const set = (patch: Partial<LocalToolsState>) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  // IPC replies carry whole lists. A late list/refresh must not replace a more
  // recent discovery broadcast (including a pending probe) or a new choice.
  let requestId = 0;
  let appliedId = 0;
  const applyTools = (tools: LocalToolSummary[], id = ++requestId) => {
    if (id < appliedId) return;
    appliedId = id;
    set({ tools, loaded: true });
  };

  const applyChecks = (list: readonly LocalToolChecks[], revision: number | undefined, environment?: EnvironmentItem[]) => {
    if (revision !== undefined && revision < state.checksRevision) return;
    const checks: Record<string, LocalToolChecks> = { ...state.checks };
    for (const entry of list) checks[entry.id] = entry;
    set({
      checks,
      checksRevision: revision ?? state.checksRevision,
      ...(environment ? { environment } : {}),
    });
  };

  const applyEnvironment = (environment: EnvironmentItem[], revision: number | undefined) => {
    if (revision !== undefined && revision < state.checksRevision) return;
    set({ environment });
  };

  const fail = (error: string): ActionResult => {
    set({ error });
    return { ok: false, error };
  };

  const requestChecks = async (opts?: Parameters<NonNullable<LocalToolsBridge['checks']>>[0]) => {
    const bridge = api();
    if (!bridge?.checks) return;
    const result = await bridge.checks(opts);
    if (result.ok) applyChecks(result.checks, result.revision);
    else throw new Error(result.error);
    return result;
  };

  const loadEnvironment = async (refresh = false) => {
    const bridge = api();
    if (!bridge?.environment) return;
    const result = await bridge.environment(refresh ? { refresh: true } : undefined);
    if (result.ok) applyEnvironment(result.environment, result.revision);
    else throw new Error(result.error);
  };

  const load = (): Promise<void> => {
    if (loading) return loading;
    const bridge = api();
    if (!bridge) {
      set({ loaded: true });
      return Promise.resolve();
    }
    loading = (async () => {
      try {
        // The discovery result is cheap and already cached in the host: show it before any check.
        const request = ++requestId;
        const listed = await bridge.list();
        if (listed.ok) {
          applyTools(listed.tools, request);
          set({ error: null });
        } else set({ loaded: true, error: listed.error });
        const meta = bridge.meta ? await bridge.meta() : null;
        if (meta?.ok) set({ meta: { platform: meta.platform, clis: meta.clis, runtimes: meta.runtimes } });
        const cachedUpdates = bridge.updates ? await bridge.updates().catch(() => null) : null;
        if (cachedUpdates?.ok) {
          const updates: Record<string, CliUpdateCheck> = {};
          for (const entry of cachedUpdates.updates) updates[entry.id] = entry;
          set({ updates });
        }
        await Promise.all([loadEnvironment(), requestChecks()]);
      } catch (cause) {
        set({ loaded: true, error: messageOf(cause) });
      } finally {
        loading = null;
      }
    })();
    return loading;
  };

  const withTools = async (
    id: string,
    run: (bridge: LocalToolsBridge) => Promise<{ ok: true; tools: LocalToolSummary[] } | { ok: false; error: string }>,
  ): Promise<ActionResult> => {
    const bridge = api();
    if (!bridge) return fail('当前环境无法管理本机工具。');
    set({ busy: { ...state.busy, [id]: true }, error: null });
    try {
      const request = ++requestId;
      const result = await run(bridge);
      if (!result.ok) return fail(result.error);
      applyTools(result.tools, request);
      await requestChecks({ ids: [id] });
      return { ok: true };
    } catch (cause) {
      return fail(messageOf(cause));
    } finally {
      const busy = { ...state.busy };
      delete busy[id];
      set({ busy });
    }
  };

  function watch() {
    if (started) return;
    const bridge = api();
    started = true;
    if (bridge) {
      offs = [
        bridge.onChanged((tools) => applyTools(tools)),
        bridge.onChecksChanged?.((payload) => applyChecks(payload.checks, payload.revision, payload.environment)),
        bridge.onTerminal?.((event) => {
          const terminals = { ...state.terminals };
          if (event.state === 'opened') terminals[event.id] = event.action;
          else delete terminals[event.id];
          const manualTerminals = { ...state.manualTerminals };
          if (event.state === 'manual') manualTerminals[event.id] = event.action;
          else delete manualTerminals[event.id];
          set({ terminals, manualTerminals });
        }),
      ].filter((off): off is () => void => typeof off === 'function');
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,

    /** Subscribe once, but re-enter the host's TTL-aware check path on each page mount. */
    start(): void {
      watch();
      void load();
    },

    /** Room onboarding needs no update feeds, runtime checks or unrelated CLI probes. */
    async checkClis(ids: readonly string[], pickerScope?: ModelCatalogScope): Promise<ActionResult & { deniedAgy?: string }> {
      watch();
      const bridge = api();
      if (!bridge?.checks) return fail('当前环境无法检测本机工具。');
      try {
        const request = ++requestId;
        const result = await bridge.list();
        if (!result.ok) return fail(result.error);
        applyTools(result.tools, request);
        set({ error: null });
        // Opening a picker shares in-flight checks and their TTL. Never run
        // manual (network) status checks or invalidate a good catalog here.
        const response = await requestChecks(pickerScope ? { ids: [...ids], kinds: ['auth'], pickerScope } : { ids: [...ids], force: true });
        if (response?.agySignedOut) {
          const check = response.checks.find(c => c.id === 'antigravity');
          return { ok: true, deniedAgy: JSON.stringify([check?.programId, check?.auth?.checkedAt]) };
        }
        return { ok: true };
      } catch (cause) {
        return fail(messageOf(cause));
      }
    },

    /** Looks again everywhere: discovery, versions, automatic sign-in checks and the environment. */
    async refresh(): Promise<ActionResult> {
      const bridge = api();
      if (!bridge) return fail('当前环境无法管理本机工具。');
      set({ refreshing: true, error: null });
      try {
        const request = ++requestId;
        const result = await bridge.refresh();
        if (!result.ok) return fail(result.error);
        applyTools(result.tools, request);
        await Promise.all([requestChecks({ force: true }), loadEnvironment(true)]);
        return { ok: true };
      } catch (cause) {
        return fail(messageOf(cause));
      } finally {
        set({ refreshing: false });
      }
    },

    /** Only the dedicated sign-in button authorizes a manual online check. */
    async recheck(id: string, kinds?: ('version' | 'auth')[]): Promise<ActionResult> {
      const bridge = api();
      if (!bridge) return fail('当前环境无法管理本机工具。');
      try {
        let force = true;
        if (!kinds || kinds.includes('version')) {
          const previous = state.tools.find(tool => tool.id === id)?.programId;
          const request = ++requestId;
          const result = await bridge.refresh([id]);
          if (!result.ok) return fail(result.error);
          applyTools(result.tools, request);
          // Discovery already starts the automatic checks for a newly found program.
          const current = state.tools.find(tool => tool.id === id)?.programId;
          if (!kinds && current && current !== previous) force = false;
        }
        const manual = kinds?.length === 1 && kinds[0] === 'auth';
        await requestChecks({ ids: [id], force, manual, ...(kinds ? { kinds } : {}) });
        if (manual || !kinds) {
          const manualTerminals = { ...state.manualTerminals };
          delete manualTerminals[id];
          set({ manualTerminals });
        }
        return { ok: true };
      } catch (cause) {
        return fail(messageOf(cause));
      }
    },

    async refreshEnvironment(): Promise<ActionResult> {
      try {
        await loadEnvironment(true);
        return { ok: true };
      } catch (cause) {
        return fail(messageOf(cause));
      }
    },

    /** Read-only check against public release feeds; runs only when the person asks. */
    async checkUpdates(ids?: string[], force = false): Promise<ActionResult> {
      const bridge = api();
      if (!bridge?.checkUpdates) return fail('当前环境无法检查更新。');
      const targetIds = ids?.length ? ids : state.tools.filter((t) => t.kind === 'cli' && t.path).map((t) => t.id);
      const nextUpdates: Record<string, CliUpdateCheck> = { ...state.updates };
      for (const id of targetIds) {
        nextUpdates[id] = {
          ...(nextUpdates[id] ?? { id, latestVersion: null, checkedAt: null, source: null, error: null }),
          phase: 'checking',
          status: 'checking',
          error: null,
        };
      }
      set({ checkingUpdates: true, updates: nextUpdates, error: null });
      try {
        const result = await bridge.checkUpdates({ ...(ids?.length ? { ids } : {}), ...(force ? { force: true } : {}) });
        if (!result.ok) {
          const reverted: Record<string, CliUpdateCheck> = { ...state.updates };
          for (const id of targetIds) {
            if (reverted[id]?.phase === 'checking') {
              reverted[id] = { ...reverted[id]!, phase: 'done', status: 'unknown', error: result.error };
            }
          }
          set({ updates: reverted });
          return fail(result.error);
        }
        const merged: Record<string, CliUpdateCheck> = { ...state.updates };
        for (const entry of result.updates) merged[entry.id] = entry;
        set({ updates: merged });
        return { ok: true };
      } catch (cause) {
        return fail(messageOf(cause));
      } finally {
        set({ checkingUpdates: false });
      }
    },

    choose: (id: string) => withTools(id, async (bridge) => {
      const result = await bridge.choose(id);
      return result.ok ? { ok: true as const, tools: result.tools } : result;
    }),

    reset: (id: string) => withTools(id, (bridge) => bridge.reset(id)),

    async openTerminal(id: string, action: CliTerminalAction, confirmed = false): Promise<ActionResult> {
      const bridge = api();
      if (!bridge?.openTerminal) return fail('当前环境无法打开终端。');
      try {
        const result = await bridge.openTerminal({ id, action, ...(confirmed ? { confirmed: true } : {}) });
        return result.ok ? { ok: true } : fail(result.error);
      } catch (cause) {
        return fail(messageOf(cause));
      }
    },

    async openGuide(id: string, link: 'docs' | 'install' | 'update'): Promise<ActionResult> {
      const bridge = api();
      if (!bridge?.openGuide) return fail('当前环境无法打开官方说明。');
      try {
        const result = await bridge.openGuide({ id, link });
        return result.ok ? { ok: true } : fail(result.error);
      } catch (cause) {
        return fail(messageOf(cause));
      }
    },

    async copy(request: { id: string; what: 'path' } | { id: string; what: 'install' | 'update'; index: number }): Promise<ActionResult> {
      const bridge = api();
      if (!bridge?.copy) return fail('当前环境无法复制。');
      try {
        const result = await bridge.copy(request);
        return result.ok ? { ok: true } : fail(result.error);
      } catch (cause) {
        return fail(messageOf(cause));
      }
    },

    /** Codex account and usage, read only when the person asks (never on page open). */
    async codexAccount(): Promise<{ ok: true; summary: CodexAccountSummary } | { ok: false; error: string }> {
      const bridge = api();
      if (!bridge?.codexAccount) return { ok: false, error: '当前环境无法读取 Codex 账号信息。' };
      try {
        return await bridge.codexAccount();
      } catch (cause) {
        return { ok: false, error: messageOf(cause) };
      }
    },

    clearError(): void {
      if (state.error) set({ error: null });
    },

    /** Tests only. */
    dispose(): void {
      for (const off of offs) off();
      offs = [];
      started = false;
      state = EMPTY;
    },
  };
}

export type LocalToolsStore = ReturnType<typeof createLocalToolsStore>;

export const localToolsStore: LocalToolsStore = createLocalToolsStore(() =>
  typeof window === 'undefined' ? undefined : window.vibeMeet?.localTools,
);
