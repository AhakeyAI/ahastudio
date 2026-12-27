import type {
  AgentDriverCapabilities, AgentDriverId, AgentDriverSummary, AgentPermissionState, AgentPermissionsSettings, AgentSessionPolicy,
  LocalCliInfo, LocalToolSummary, LocalToolsResult,
} from '../types';
import { clampPermissionChoice, resolveAgentPermission, sessionPermissionSupport, toLegacySessionPolicy } from './agent-permissions';
import { DRIVER_LABELS, SESSION_DRIVER_IDS, initialPolicy } from './session-capabilities';

/**
 * Launcher catalog: the installed CLIs, shells and native session drivers, read once after start-up
 * and refreshed in the background, so launch menus never open empty while the host rescans.
 * Also keeps the person's launch preferences (default Orchestrator / chat agent and surface).
 */

export interface LauncherCatalogApi {
  listClis: () => Promise<{ ok: true; clis: LocalCliInfo[] } | { ok: false; error: string }>;
  listShells: () => Promise<{ ok: true; shells: LocalCliInfo[]; defaultCwd: string } | { ok: false; error: string }>;
  drivers?: () => Promise<{ ok: true; drivers: AgentDriverSummary[] } | { ok: false; error: string }>;
  /** Where each CLI is and what it can be used for; absent on hosts without the local-tools service. */
  tools?: () => Promise<LocalToolsResult>;
}

export interface LauncherCatalogState {
  /** True once a scan finished (successfully or not); lists stay populated through later refreshes. */
  loaded: boolean;
  refreshing: boolean;
  clis: LocalCliInfo[];
  shells: LocalCliInfo[];
  drivers: AgentDriverSummary[];
  tools: LocalToolSummary[];
  defaultCwd: string | null;
  error: string | null;
  loadedAt: number | null;
}

export const LAUNCHER_CATALOG_STALE_MS = 30_000;

const EMPTY_STATE: LauncherCatalogState = {
  loaded: false, refreshing: false, clis: [], shells: [], drivers: [], tools: [], defaultCwd: null, error: null, loadedAt: null,
};

export interface LauncherCatalogDeps {
  api: () => LauncherCatalogApi | undefined;
  /** Subscribes to host-side tool changes (a chosen program, a fresh scan); returns the unsubscribe. */
  watch?: (onChange: (tools: LocalToolSummary[]) => void) => (() => void) | undefined;
  now?: () => number;
}

export function createLauncherCatalog(deps: LauncherCatalogDeps) {
  const now = deps.now ?? Date.now;
  let state: LauncherCatalogState = EMPTY_STATE;
  let inflight: Promise<LauncherCatalogState> | null = null;
  let rescanAfterInflight = false;
  let watching = false;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<LauncherCatalogState>) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  const startWatching = () => {
    if (watching || !deps.watch) return;
    watching = true;
    deps.watch((tools) => {
      set({ tools });
      // CLI rows and driver install state come from other sources; rescan so they agree with the tools.
      if (inflight) rescanAfterInflight = true;
      else void scan();
    });
  };

  const scan = (): Promise<LauncherCatalogState> => {
    if (inflight) return inflight;
    startWatching();
    const api = deps.api();
    if (!api) {
      set({ loaded: true, refreshing: false, error: null, loadedAt: now() });
      return Promise.resolve(state);
    }
    set({ refreshing: true });
    const settle = <T>(promise: Promise<T> | undefined) =>
      (promise ?? Promise.resolve(undefined)).then(
        (value) => ({ value, error: null as string | null }),
        (error: unknown) => ({ value: undefined, error: error instanceof Error ? error.message : String(error) }),
      );
    inflight = Promise.all([settle(api.listClis()), settle(api.listShells()), settle(api.drivers?.()), settle(api.tools?.())])
      .then(([cliRes, shellRes, driverRes, toolRes]) => {
        const errors: string[] = [];
        // A failed source keeps its previous list: a transient scan error must not blank the menu.
        const patch: Partial<LauncherCatalogState> = {};
        const cli = cliRes.value;
        if (cli?.ok) patch.clis = cli.clis;
        else errors.push(cliRes.error ?? (cli && !cli.ok ? cli.error : '无法读取本机 CLI'));
        const shell = shellRes.value;
        if (shell?.ok) {
          patch.shells = shell.shells;
          patch.defaultCwd = shell.defaultCwd;
        } else {
          errors.push(shellRes.error ?? (shell && !shell.ok ? shell.error : '无法读取本机 Shell'));
        }
        const drivers = driverRes.value;
        if (drivers?.ok) patch.drivers = drivers.drivers;
        else if (driverRes.error || (drivers && !drivers.ok)) errors.push(driverRes.error ?? (drivers && !drivers.ok ? drivers.error : ''));
        const tools = toolRes.value;
        if (tools?.ok) patch.tools = tools.tools;
        else if (toolRes.error || (tools && !tools.ok)) errors.push(toolRes.error ?? (tools && !tools.ok ? tools.error : ''));
        set({ ...patch, loaded: true, refreshing: false, error: errors.filter(Boolean).join('；') || null, loadedAt: now() });
        return state;
      })
      .finally(() => {
        inflight = null;
        if (rescanAfterInflight) {
          rescanAfterInflight = false;
          void scan();
        }
      });
    return inflight;
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    /** Starts the first scan if none ran yet; later calls are free. */
    warm(): void {
      if (!state.loaded && !inflight) void scan();
    },
    /** Rescans in the background when the data is stale (or always with `force`), keeping the old lists meanwhile. */
    refresh(force = false): Promise<LauncherCatalogState> {
      if (!force && state.loadedAt !== null && now() - state.loadedAt < LAUNCHER_CATALOG_STALE_MS) return Promise.resolve(state);
      return scan();
    },
    /** Resolves with a loaded catalog, scanning first if needed. */
    ready(): Promise<LauncherCatalogState> {
      return state.loaded ? Promise.resolve(state) : scan();
    },
  };
}

export type LauncherCatalog = ReturnType<typeof createLauncherCatalog>;

export const launcherCatalog: LauncherCatalog = createLauncherCatalog({
  api: () => {
    if (typeof window === 'undefined') return undefined;
    const pty = window.vibeMeet?.shellPty;
    if (!pty) return undefined;
    const sessions = window.vibeMeet?.agentSessions;
    const localTools = window.vibeMeet?.localTools;
    return {
      listClis: () => pty.listClis(),
      listShells: () => pty.listShells(),
      ...(sessions?.drivers ? { drivers: () => sessions.drivers!() } : {}),
      ...(localTools ? { tools: () => localTools.list() } : {}),
    };
  },
  watch: (onChange) => {
    if (typeof window === 'undefined') return undefined;
    return window.vibeMeet?.localTools?.onChanged(onChange);
  },
});

// ---------------------------------------------------------------- Agents

/** Drivers that may act as the resident Workstream Orchestrator when the host has not said (D6). */
export const ORCHESTRATOR_DRIVER_IDS: readonly AgentDriverId[] = ['codex', 'claude', 'antigravity', 'grok', 'opencode', 'pi'];

export type LauncherMode = 'orchestrator' | 'session';

export interface LauncherAgent {
  id: string;
  label: string;
  /** Some way to launch it exists on this machine (native driver or terminal CLI). */
  installed: boolean;
  /** Can open as a desktop conversation (native driver installed). */
  desktop: boolean;
  /** Can open as a terminal CLI (binary found on PATH). */
  terminal: boolean;
  /** May be a Workstream Orchestrator. */
  orchestration: boolean;
  /**
   * The host can run it as an Orchestrator right now (Node.js, the collaboration service). Absent
   * when the host did not report tool status, which keeps the older capability-only behavior.
   */
  orchestrationReady?: boolean;
  /** Why each surface cannot be used, in the person's words; null when it can. */
  reasons?: { terminal: string | null; desktop: string | null; orchestration: string | null };
  driverId: AgentDriverId | null;
  capabilities: AgentDriverCapabilities | null;
  command: string | null;
  binaryPath: string | null;
}

const isDriverId = (id: string): id is AgentDriverId => (SESSION_DRIVER_IDS as readonly string[]).includes(id);

/**
 * One row per agent: native drivers first in their fixed order, then terminal-only CLIs. In
 * `orchestrator` mode only drivers that may orchestrate are listed (installed or not, so the
 * person sees why one is unavailable).
 */
export function launcherAgents(
  state: Pick<LauncherCatalogState, 'clis' | 'drivers'> & { tools?: readonly LocalToolSummary[] },
  mode: LauncherMode,
): LauncherAgent[] {
  const rows: LauncherAgent[] = [];
  const cliById = new Map(state.clis.map((cli) => [cli.id, cli]));
  const toolById = new Map((state.tools ?? []).map((tool) => [tool.id, tool]));
  for (const id of SESSION_DRIVER_IDS) {
    const driver = state.drivers.find((entry) => entry.id === id);
    const cli = cliById.get(id);
    const capabilities = driver?.capabilities ?? null;
    const orchestration = capabilities ? capabilities.orchestration : ORCHESTRATOR_DRIVER_IDS.includes(id);
    if (mode === 'orchestrator' && !orchestration) continue;
    const tool = toolById.get(id);
    if (tool?.uses) {
      const desktop = tool.uses.desktop.ok && (driver ? driver.installed : true);
      const terminal = tool.uses.terminal.ok;
      rows.push({
        id,
        label: DRIVER_LABELS[id],
        installed: desktop || terminal,
        desktop,
        terminal,
        orchestration,
        orchestrationReady: tool.uses.orchestration.ok,
        reasons: {
          terminal: tool.uses.terminal.reason,
          desktop: desktop ? null : tool.uses.desktop.reason ?? `${DRIVER_LABELS[id]} 暂时无法打开桌面会话。`,
          orchestration: tool.uses.orchestration.reason,
        },
        driverId: id,
        capabilities,
        command: tool.command,
        binaryPath: tool.path,
      });
      continue;
    }
    const desktop = driver ? driver.installed : Boolean(cli);
    rows.push({
      id,
      label: DRIVER_LABELS[id],
      installed: desktop || Boolean(cli),
      desktop,
      terminal: Boolean(cli),
      orchestration,
      driverId: id,
      capabilities,
      command: cli?.command ?? driver?.command ?? null,
      binaryPath: cli?.binaryPath ?? null,
    });
  }
  if (mode === 'session') {
    for (const cli of state.clis) {
      if (isDriverId(cli.id)) continue;
      rows.push({
        id: cli.id, label: cli.label, installed: true, desktop: false, terminal: true, orchestration: false,
        driverId: null, capabilities: null, command: cli.command, binaryPath: cli.binaryPath,
      });
    }
    // Tool-reported CLIs that are not found still get a row, so the person sees why.
    for (const tool of state.tools ?? []) {
      if (tool.kind !== 'cli' || isDriverId(tool.id) || cliById.has(tool.id) || !tool.uses || tool.uses.terminal.ok) continue;
      if (tool.source !== 'chosen') continue;
      rows.push({
        id: tool.id, label: tool.label, installed: false, desktop: false, terminal: false, orchestration: false,
        reasons: { terminal: tool.uses.terminal.reason, desktop: null, orchestration: null },
        driverId: null, capabilities: null, command: tool.command, binaryPath: null,
      });
    }
  }
  return rows;
}

/** True when the row can be launched in the given mode (orchestrators must run natively). */
export function canLaunchAgent(agent: LauncherAgent, mode: LauncherMode): boolean {
  return mode === 'orchestrator'
    ? agent.orchestration && agent.desktop && agent.orchestrationReady !== false
    : agent.installed;
}

/** Why the row cannot be launched in the given mode, or null when it can (or the host gave no reason). */
export function launchUnavailableReason(agent: LauncherAgent, mode: LauncherMode, desktopOnly = false): string | null {
  if (desktopOnly) return agent.desktop ? null : agent.reasons?.desktop ?? null;
  if (canLaunchAgent(agent, mode)) return null;
  if (mode === 'orchestrator') {
    if (!agent.desktop) return agent.reasons?.desktop ?? agent.reasons?.orchestration ?? null;
    return agent.reasons?.orchestration ?? null;
  }
  return agent.reasons?.terminal ?? agent.reasons?.desktop ?? null;
}

/** Case-insensitive match on name, id and command; an empty query keeps every row. */
export function filterLauncherAgents(agents: readonly LauncherAgent[], query: string): LauncherAgent[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...agents];
  return agents.filter((agent) => `${agent.label} ${agent.id} ${agent.command ?? ''}`.toLowerCase().includes(q));
}

/**
 * The permission a new desktop conversation of this driver starts with: the person's pick when
 * given, otherwise the stored default for the agent, either clamped to what the driver enforces.
 */
export function resolveLaunchPermission(
  driverId: AgentDriverId,
  capabilities: AgentDriverCapabilities | null | undefined,
  settings: AgentPermissionsSettings | null | undefined,
  wanted?: AgentPermissionState | null,
): { permission: AgentPermissionState; policy: AgentSessionPolicy; fallbackReason: string | null } {
  const support = sessionPermissionSupport({ provider: driverId, capabilities: capabilities ?? null });
  const requested = wanted ?? {
    permissionMode: resolveAgentPermission(driverId, settings, support.permissionModes.includes('auto')).choice,
    readOnly: false,
  };
  const clamped = clampPermissionChoice(support, requested);
  return {
    permission: clamped.state,
    policy: toLegacySessionPolicy(clamped.state.permissionMode, clamped.state.readOnly),
    fallbackReason: clamped.fallbackReason,
  };
}

/**
 * The legal starting tier for a new desktop conversation of this driver. Unknown capabilities fall
 * back to the driver's own static set, so e.g. Pi (no `workspace-write`) never gets one it rejects.
 */
export function resolveLaunchPolicy(
  driverId: AgentDriverId,
  capabilities: AgentDriverCapabilities | null | undefined,
  wanted: AgentSessionPolicy = 'workspace-write',
): AgentSessionPolicy {
  const policies = capabilities?.policies ?? STATIC_POLICIES[driverId];
  return initialPolicy({ policies } as AgentDriverCapabilities, wanted);
}

// Mirrors electron/agent-drivers/driver-capabilities.ts; used only before the host reported drivers.
const STATIC_POLICIES: Record<AgentDriverId, AgentSessionPolicy[]> = {
  codex: ['workspace-write', 'read-only', 'full-auto'],
  claude: ['workspace-write', 'read-only', 'full-auto'],
  antigravity: ['workspace-write', 'full-auto'],
  grok: ['workspace-write', 'full-auto'],
  opencode: ['workspace-write', 'read-only', 'full-auto'],
  pi: ['workspace-write', 'read-only', 'full-auto'],
};

export function staticDriverPolicies(driverId: AgentDriverId): readonly AgentSessionPolicy[] {
  return STATIC_POLICIES[driverId];
}

// ------------------------------------------------------------ Preferences

export type SessionSurface = 'desktop' | 'terminal';

export interface LauncherPrefs {
  defaultOrchestratorCli: string | null;
  defaultSessionCli: string | null;
  defaultSessionSurface: SessionSurface;
  /** CLIs hidden from launch menus (still visible in Settings > CLI 与 Agent). */
  disabledClis: string[];
  /** Per-CLI default surface overriding `defaultSessionSurface`. */
  defaultSurfaces: Record<string, SessionSurface>;
}

export const LAUNCHER_PREFS_KEY = 'aha.launcher.prefs';
const DEFAULT_PREFS: LauncherPrefs = {
  defaultOrchestratorCli: null,
  defaultSessionCli: null,
  defaultSessionSurface: 'desktop',
  disabledClis: [],
  defaultSurfaces: {},
};

const cliIdOrNull = (value: unknown): string | null =>
  typeof value === 'string' && /^[a-z][a-z0-9-]{1,31}$/.test(value) ? value : null;

export function parseLauncherPrefs(raw: string | null | undefined): LauncherPrefs {
  if (!raw) return { ...DEFAULT_PREFS, disabledClis: [], defaultSurfaces: {} };
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (!value || typeof value !== 'object') return { ...DEFAULT_PREFS, disabledClis: [], defaultSurfaces: {} };
    const disabledClis = Array.isArray(value.disabledClis)
      ? [...new Set(value.disabledClis.map(cliIdOrNull).filter((id): id is string => id !== null))]
      : [];
    const defaultSurfaces: Record<string, SessionSurface> = {};
    if (value.defaultSurfaces && typeof value.defaultSurfaces === 'object' && !Array.isArray(value.defaultSurfaces)) {
      for (const [id, surface] of Object.entries(value.defaultSurfaces as Record<string, unknown>)) {
        if (cliIdOrNull(id) && (surface === 'desktop' || surface === 'terminal')) defaultSurfaces[id] = surface;
      }
    }
    return {
      defaultOrchestratorCli: cliIdOrNull(value.defaultOrchestratorCli),
      defaultSessionCli: cliIdOrNull(value.defaultSessionCli),
      defaultSessionSurface: value.defaultSessionSurface === 'terminal' ? 'terminal' : 'desktop',
      disabledClis,
      defaultSurfaces,
    };
  } catch {
    return { ...DEFAULT_PREFS, disabledClis: [], defaultSurfaces: {} };
  }
}

export function isCliEnabled(id: string, prefs: Pick<LauncherPrefs, 'disabledClis'>): boolean {
  return !prefs.disabledClis.includes(id);
}

/** Per-CLI surface choice, falling back to the global default and then to what the CLI supports. */
export function resolveSessionSurface(
  agent: Pick<LauncherAgent, 'id' | 'desktop' | 'terminal' | 'driverId'>,
  prefs: Pick<LauncherPrefs, 'defaultSessionSurface' | 'defaultSurfaces'>,
  desktopAvailable = true,
): SessionSurface {
  const canDesktop = desktopAvailable && agent.desktop && Boolean(agent.driverId);
  if (!canDesktop) return 'terminal';
  const wanted = prefs.defaultSurfaces[agent.id] ?? prefs.defaultSessionSurface;
  if (wanted === 'terminal' && agent.terminal) return 'terminal';
  return 'desktop';
}

export function withCliEnabled(
  prefs: LauncherPrefs,
  id: string,
  enabled: boolean,
): Pick<LauncherPrefs, 'disabledClis'> {
  const next = new Set(prefs.disabledClis);
  if (enabled) next.delete(id);
  else next.add(id);
  return { disabledClis: [...next].sort() };
}

export function withDefaultSurface(
  prefs: LauncherPrefs,
  id: string,
  surface: SessionSurface,
): Pick<LauncherPrefs, 'defaultSurfaces'> {
  return { defaultSurfaces: { ...prefs.defaultSurfaces, [id]: surface } };
}

/** The saved default if it can still launch, else the first launchable agent, else Codex. */
export function resolveDefaultAgent(preferred: string | null, agents: readonly LauncherAgent[], mode: LauncherMode): string {
  const launchable = agents.filter((agent) => canLaunchAgent(agent, mode));
  if (preferred && launchable.some((agent) => agent.id === preferred)) return preferred;
  return launchable[0]?.id ?? 'codex';
}

type PrefsStorage = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * `watch` reports writes made by another window of the app (the browser `storage` event), so the
 * settings window and the main window's launch menus share one set of defaults.
 */
export function createLauncherPrefsStore(
  storage: () => PrefsStorage | null,
  watch?: (onExternalChange: (key: string | null) => void) => void,
) {
  const listeners = new Set<() => void>();
  let cached: LauncherPrefs | null = null;
  watch?.((key) => {
    if (key !== null && key !== LAUNCHER_PREFS_KEY) return;
    cached = null;
    for (const listener of [...listeners]) listener();
  });
  const read = () => {
    if (cached) return cached;
    let raw: string | null = null;
    try {
      raw = storage()?.getItem(LAUNCHER_PREFS_KEY) ?? null;
    } catch {
      raw = null;
    }
    cached = parseLauncherPrefs(raw);
    return cached;
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: read,
    update(patch: Partial<LauncherPrefs>): void {
      cached = { ...read(), ...patch };
      try {
        storage()?.setItem(LAUNCHER_PREFS_KEY, JSON.stringify(cached));
      } catch {
        // Storage is full or unavailable; the preference still applies for this run.
      }
      for (const listener of [...listeners]) listener();
    },
  };
}

export const launcherPrefs = createLauncherPrefsStore(
  () => {
    try {
      return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
      return null;
    }
  },
  (onExternalChange) => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    window.addEventListener('storage', (event) => onExternalChange(event.key));
  },
);
