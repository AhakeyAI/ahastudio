import type {
  AgentDriverId, AgentDriverSummary, AgentPermissionState, AgentSessionChange, AgentSessionInfo, AgentSessionPolicy, CodexModelOption, CodexRateLimits, CodexSkillOption,
} from '../types';

const STANDALONE_ID = /^agent-session-[a-f0-9-]{36}$/;

/** True for a conversation the person drives directly, as opposed to an orchestration Worker. */
export const isStandaloneSession = (id?: string | null): id is string => Boolean(id && STANDALONE_ID.test(id));

export const POLICY_LABELS: Record<AgentSessionPolicy, string> = {
  'read-only': '只读',
  'workspace-write': '可写 · 需确认',
  'full-auto': '自动',
};

type Listener = () => void;
const rows = new Map<string, AgentSessionInfo>();
const listeners = new Set<Listener>();
const bySession = new Map<string, Set<Listener>>();
let snapshot: AgentSessionInfo[] | null = null;
let overview: AgentSessionInfo[] | null = null;
let revision = -1;
let started = false;
let reading = false;
let missed = -1;
let pending: AgentSessionChange[] = [];

function publish(changes: Iterable<string>, detailOnly = false) {
  snapshot = null;
  for (const id of changes) for (const listener of bySession.get(id) ?? []) listener();
  // Only the conversation renders goal/context samples. Lists still see them on their next read.
  if (!detailOnly) {
    overview = null;
    for (const listener of listeners) listener();
  }
}

function reset(next: AgentSessionInfo[], at: number) {
  const changed = new Set(rows.keys());
  rows.clear();
  for (const row of next) {
    rows.set(row.id, row);
    changed.add(row.id);
  }
  revision = at;
  publish(changed);
}

function apply(change: AgentSessionChange) {
  for (const id of change.removed) rows.delete(id);
  for (const info of change.upsert) rows.set(info.id, info);
  revision = change.revision;
  publish([...change.removed, ...change.upsert.map(row => row.id)], change.detailOnly);
}

async function refresh() {
  const api = window.vibeMeet?.agentSessions;
  if (!api || reading) return;
  reading = true;
  try {
    const result = await api.list();
    if (!result.ok) return;
    const at = result.revision ?? 0;
    if (at >= revision) reset(result.sessions, at);
    for (const change of pending) {
      if (change.revision === revision + 1) apply(change);
      else if (change.revision > revision) missed = Math.max(missed, change.revision);
    }
    pending = [];
  } catch {
    // A later event or focus refresh can recover a failed initial read.
    return;
  } finally {
    reading = false;
  }
  if (missed > revision) {
    missed = -1;
    void refresh();
  }
}

function receive(change: AgentSessionChange | AgentSessionInfo[]) {
  if (Array.isArray(change)) {
    reset(change, revision + 1);
    return;
  }
  if (change.revision <= revision) return;
  if (revision >= 0 && change.revision === revision + 1) {
    apply(change);
    return;
  }
  // Register before requesting the initial snapshot. A gap needs an authoritative read,
  // not a partial list. Bound the replay buffer even if an IPC request stalls.
  if (pending.length < 128) pending.push(change);
  else missed = change.revision;
  void refresh();
}

function start() {
  const api = typeof window !== 'undefined' ? window.vibeMeet?.agentSessions : undefined;
  if (started || !api) return;
  started = true;
  api.onChanged(receive);
  void refresh();
}

function showImmediately(info: AgentSessionInfo) {
  if (rows.has(info.id)) return;
  rows.set(info.id, info);
  publish([info.id]);
}

export const agentSessionClient = {
  available: () => Boolean(typeof window !== 'undefined' && window.vibeMeet?.agentSessions),
  subscribe(listener: Listener) {
    start();
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  subscribeSession(id: string, listener: Listener) {
    start();
    let set = bySession.get(id);
    if (!set) bySession.set(id, set = new Set());
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) bySession.delete(id);
    };
  },
  refresh,
  getSnapshot: () => snapshot ??= [...rows.values()],
  getOverview: () => overview ??= snapshot ??= [...rows.values()],
  getSession: (id: string) => rows.get(id),
  async create(opts: { cwd?: string; policy: AgentSessionPolicy; permission?: AgentPermissionState; provider?: AgentDriverId }): Promise<
    { ok: true; session: AgentSessionInfo } | { ok: false; error: string }
  > {
    const api = window.vibeMeet?.agentSessions;
    if (!api) return { ok: false, error: '当前环境不支持桌面会话' };
    start();
    const res = await api.create(opts);
    if (!res.ok) return res;
    // The change event can arrive after this call resolves; the view needs the session right away.
    showImmediately(res.session);
    return res;
  },
  /**
   * Opens a past provider conversation as a session (the one already open, if any). No process
   * starts until the first message.
   */
  async openHistory(
    threadId: string,
    opts: { provider?: AgentDriverId; cwd?: string; title?: string } = {},
  ): Promise<{ ok: true; session: AgentSessionInfo } | { ok: false; error: string }> {
    const api = window.vibeMeet?.agentSessions;
    if (!api?.openHistory) return { ok: false, error: '当前环境不支持会话历史' };
    start();
    const res = await api.openHistory({
      threadId,
      policy: 'workspace-write',
      ...(opts.provider ? { provider: opts.provider } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.title ? { title: opts.title } : {}),
    })
      .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
    if (!res.ok) return res;
    showImmediately(res.session);
    return res;
  },
};

const LIMITS_CACHE_MS = 60_000;
let limitsRequest: { at: number; request: Promise<CodexRateLimits | null> } | null = null;

/**
 * The account's Codex usage limits, shared by every session view and read at most once a minute
 * unless `force`d. Any failure (signed out, API key login, offline) resolves to null.
 */
export const usageLimitsClient = {
  read(force = false): Promise<CodexRateLimits | null> {
    const api = typeof window !== 'undefined' ? window.vibeMeet?.agentSessions : undefined;
    if (!api?.rateLimits) return Promise.resolve(null);
    if (!force && limitsRequest && Date.now() - limitsRequest.at < LIMITS_CACHE_MS) return limitsRequest.request;
    const request = api.rateLimits().then((res) => (res.ok ? res.limits : null), () => null);
    limitsRequest = { at: Date.now(), request };
    return request;
  },
};

const DRIVERS_CACHE_MS = 30_000;
let driversRequest: { at: number; request: Promise<AgentDriverSummary[]> } | null = null;

/** Native session drivers and whether each CLI is installed, read at most every 30 seconds. */
export const agentDriversClient = {
  list(force = false): Promise<AgentDriverSummary[]> {
    const api = typeof window !== 'undefined' ? window.vibeMeet?.agentSessions : undefined;
    if (!api?.drivers) return Promise.resolve([]);
    if (!force && driversRequest && Date.now() - driversRequest.at < DRIVERS_CACHE_MS) return driversRequest.request;
    const request = api.drivers().then((res) => (res.ok ? res.drivers : []), () => []);
    driversRequest = { at: Date.now(), request };
    return request;
  },
};

let modelsRequest: Promise<CodexModelOption[]> | null = null;
const sessionModelRequests = new Map<string, Promise<CodexModelOption[]>>();
const skillRequests = new Map<string, { at: number; request: Promise<CodexSkillOption[]> }>();
const SKILL_CACHE_MS = 60_000;

/** Models and skills for the composer, shared by every open session view. */
export const codexCatalogClient = {
  models(): Promise<CodexModelOption[]> {
    const api = typeof window !== 'undefined' ? window.vibeMeet?.agentSessions : undefined;
    if (!api?.models) return Promise.resolve([]);
    if (!modelsRequest) {
      const request = api.models().then((res) => {
        if (res.ok) return res.models;
        if (modelsRequest === request) modelsRequest = null;
        throw new Error(res.error);
      }, (error: unknown) => {
        if (modelsRequest === request) modelsRequest = null;
        throw error;
      });
      modelsRequest = request;
    }
    return modelsRequest;
  },
  /** The models a session's own driver offers: Codex's catalog, or what the live process listed. */
  sessionModels(
    sessionId: string,
    provider: AgentDriverId | undefined,
    options?: { status?: AgentSessionInfo['status']; force?: boolean },
  ): Promise<CodexModelOption[]> {
    if (!provider || provider === 'codex') return this.models();
    const api = typeof window !== 'undefined' ? window.vibeMeet?.agentSessions : undefined;
    if (!api?.models) return Promise.resolve([]);
    const fetchModels = () => api.models({ id: sessionId }).then((res) => (res.ok ? res.models : []), () => []);
    if (options?.force === true) return fetchModels();
    const phase = options?.status ?? agentSessionClient.getSession(sessionId)?.status ?? '';
    const key = `${sessionId}\0${provider}\0${phase}`;
    const existing = sessionModelRequests.get(key);
    if (existing) return existing;
    const request = fetchModels().finally(() => {
      if (sessionModelRequests.get(key) === request) sessionModelRequests.delete(key);
    });
    sessionModelRequests.set(key, request);
    return request;
  },
  invalidateSkills(sessionId?: string): void {
    if (sessionId) skillRequests.delete(sessionId);
    else skillRequests.clear();
  },
  skills(sessionId: string, force = false): Promise<CodexSkillOption[]> {
    const api = window.vibeMeet?.agentSessions;
    if (!api?.skills) return Promise.resolve([]);
    const cached = skillRequests.get(sessionId);
    if (!force && cached && Date.now() - cached.at < SKILL_CACHE_MS) return cached.request;
    const request = api.skills({ id: sessionId, ...(force ? { reload: true } : {}) }).then((res) => {
      if (res.ok) return res.skills;
      skillRequests.delete(sessionId);
      throw new Error(res.error);
    });
    skillRequests.set(sessionId, { at: Date.now(), request });
    return request;
  },
};
