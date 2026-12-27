// Center-stage tab memory per context. A Workstream context (`ws:<id>`) shows a pinned Orchestrator tab
// followed by its sub-agent and file / diff preview tabs; a standalone conversation or terminal
// context (`win:<windowId>`) has no tab strip and only remembers secondary views (a Swarm member it
// coordinates, a preview opened from it) behind a back bar. Pure and dependency-free so tests can
// transpile it directly.

export type StageAgentTarget =
  | { kind: 'workstream-agent'; workstreamId: string; agentId: string; handle?: string }
  | { kind: 'swarm-member'; swarmId: string; memberId: string; workstreamId?: string | null };

export type StageSecondaryTab =
  | { kind: 'agent'; key: string; target: StageAgentTarget }
  | { kind: 'artifact'; key: string; windowId: string }
  | { kind: 'preview'; key: string; windowId: string };

export interface StageContextTabs {
  tabs: readonly StageSecondaryTab[];
  /** `null` is the context's primary view: the Orchestrator or the standalone conversation itself. */
  activeKey: string | null;
}

export type StageTabsState = Readonly<Record<string, StageContextTabs>>;

export type StageContext =
  | { kind: 'workstream'; key: string; workstreamId: string }
  | { kind: 'window'; key: string; windowId: string };

export const EMPTY_STAGE_TABS: StageTabsState = Object.freeze({});
const EMPTY_CONTEXT: StageContextTabs = Object.freeze({ tabs: Object.freeze([]) as readonly StageSecondaryTab[], activeKey: null });

export function workstreamContextKey(workstreamId: string): string {
  return `ws:${workstreamId}`;
}

export function windowContextKey(windowId: string): string {
  return `win:${windowId}`;
}

export function parseStageContext(key: string | null | undefined): StageContext | null {
  if (!key) return null;
  if (key.startsWith('ws:') && key.length > 3) return { kind: 'workstream', key, workstreamId: key.slice(3) };
  if (key.startsWith('win:') && key.length > 4) return { kind: 'window', key, windowId: key.slice(4) };
  return null;
}

/** One key per sub-agent across contexts: a nested Swarm member is keyed by its member id. */
export function agentTabKey(target: StageAgentTarget): string {
  return target.kind === 'swarm-member' ? `swm:${target.memberId}` : `wsa:${target.workstreamId}:${target.agentId}`;
}

export function previewTabKey(windowId: string): string {
  return `pv:${windowId}`;
}

export function contextTabs(state: StageTabsState, contextKey: string | null | undefined): StageContextTabs {
  return (contextKey && state[contextKey]) || EMPTY_CONTEXT;
}

function withContext(state: StageTabsState, contextKey: string, next: StageContextTabs): StageTabsState {
  if (!next.tabs.length && next.activeKey === null) {
    if (!(contextKey in state)) return state;
    const { [contextKey]: _drop, ...rest } = state;
    return rest;
  }
  return { ...state, [contextKey]: next };
}

/** Removes `key` from every context except `keep`, so a tab lives in exactly one context. */
function detachEverywhere(state: StageTabsState, key: string, keep?: string): StageTabsState {
  let next = state;
  for (const [ctx, entry] of Object.entries(state)) {
    if (ctx === keep || !entry.tabs.some((tab) => tab.key === key)) continue;
    next = withContext(next, ctx, {
      tabs: entry.tabs.filter((tab) => tab.key !== key),
      activeKey: entry.activeKey === key ? null : entry.activeKey,
    });
  }
  return next;
}

function openTab(state: StageTabsState, contextKey: string, tab: StageSecondaryTab, activate: boolean): StageTabsState {
  const detached = detachEverywhere(state, tab.key, contextKey);
  const entry = contextTabs(detached, contextKey);
  const index = entry.tabs.findIndex((item) => item.key === tab.key);
  const tabs = index >= 0 ? entry.tabs.map((item, i) => (i === index ? tab : item)) : [...entry.tabs, tab];
  return withContext(detached, contextKey, { tabs, activeKey: activate ? tab.key : entry.activeKey });
}

/** Opens (or focuses) a sub-agent tab in `contextKey`. */
export function openAgentTab(state: StageTabsState, contextKey: string, target: StageAgentTarget): StageTabsState {
  return openTab(state, contextKey, { kind: 'agent', key: agentTabKey(target), target }, true);
}

export function openArtifactTab(state: StageTabsState, contextKey: string, windowId: string, activate: boolean): StageTabsState {
  return openTab(state, contextKey, { kind: 'artifact', key: previewTabKey(windowId), windowId }, activate);
}

/** Records a file / diff preview window as a tab of `contextKey` and focuses it. */
export function openPreviewTab(state: StageTabsState, contextKey: string, windowId: string, activate = true): StageTabsState {
  return openTab(state, contextKey, { kind: 'preview', key: previewTabKey(windowId), windowId }, activate);
}

/** Focuses a secondary tab of the context, or its primary view when `key` is `null`. */
export function activateStageTab(state: StageTabsState, contextKey: string, key: string | null): StageTabsState {
  const entry = contextTabs(state, contextKey);
  if (key !== null && !entry.tabs.some((tab) => tab.key === key)) return state;
  if (entry.activeKey === key) return state;
  return withContext(state, contextKey, { tabs: entry.tabs, activeKey: key });
}

/**
 * Closes one tab of the context. Closing the focused tab focuses its right neighbour, else its left
 * one, else the primary view. Closing a tab never stops the agent behind it.
 */
export function closeStageTab(state: StageTabsState, contextKey: string, key: string): { state: StageTabsState; activeKey: string | null } {
  const entry = contextTabs(state, contextKey);
  const index = entry.tabs.findIndex((tab) => tab.key === key);
  if (index < 0) return { state, activeKey: entry.activeKey };
  const tabs = entry.tabs.filter((tab) => tab.key !== key);
  const activeKey = entry.activeKey === key ? (tabs[index]?.key ?? tabs[index - 1]?.key ?? null) : entry.activeKey;
  return { state: withContext(state, contextKey, { tabs, activeKey }), activeKey };
}

/** Drops a preview window's tab wherever it is (the window was closed from somewhere else). */
export function forgetPreviewWindow(state: StageTabsState, windowId: string): StageTabsState {
  return detachEverywhere(state, previewTabKey(windowId));
}

/** Drops a whole context, e.g. when its Workstream is archived or deleted or its conversation closes. */
export function forgetStageContext(state: StageTabsState, contextKey: string): StageTabsState {
  if (!(contextKey in state)) return state;
  const { [contextKey]: _drop, ...rest } = state;
  return rest;
}

/** The context that owns a preview window, if one opened it. */
export function previewOwnerContext(state: StageTabsState, windowId: string): string | null {
  const key = previewTabKey(windowId);
  for (const [ctx, entry] of Object.entries(state)) {
    if (entry.tabs.some((tab) => tab.key === key)) return ctx;
  }
  return null;
}

/** Removes tabs whose target no longer exists (closed preview windows, deleted agents). */
export function pruneStageTabs(state: StageTabsState, isAlive: (tab: StageSecondaryTab, contextKey: string) => boolean): StageTabsState {
  let next = state;
  for (const [ctx, entry] of Object.entries(state)) {
    const tabs = entry.tabs.filter((tab) => isAlive(tab, ctx));
    if (tabs.length === entry.tabs.length) continue;
    const activeKey = entry.activeKey && tabs.some((tab) => tab.key === entry.activeKey) ? entry.activeKey : null;
    next = withContext(next, ctx, { tabs, activeKey });
  }
  return next;
}

/** Re-keys a Workstream agent tab that turned out to be a nested Swarm member, keeping its place. */
export function upgradeAgentTab(state: StageTabsState, fromKey: string, target: StageAgentTarget): StageTabsState {
  const toKey = agentTabKey(target);
  let next = state;
  for (const [ctx, entry] of Object.entries(state)) {
    if (!entry.tabs.some((tab) => tab.key === fromKey)) continue;
    const tabs: StageSecondaryTab[] = [];
    for (const tab of entry.tabs) {
      const mapped: StageSecondaryTab = tab.key === fromKey ? { kind: 'agent', key: toKey, target } : tab;
      if (tabs.some((item) => item.key === mapped.key)) continue;
      tabs.push(mapped);
    }
    next = withContext(next, ctx, { tabs, activeKey: entry.activeKey === fromKey ? toKey : entry.activeKey });
  }
  return next;
}

/**
 * Which context the center stage is in. An Orchestrator conversation (or a preview it opened) puts the
 * workspace in Workstream mode; any other conversation, terminal or preview is standalone.
 */
export function resolveStageContext(input: {
  activeWindowId: string | null;
  /** The Workstream whose Orchestrator conversation the window shows, if any. */
  orchestratorWorkstreamOf: (windowId: string) => string | null;
  state: StageTabsState;
}): StageContext | null {
  const { activeWindowId, state } = input;
  if (!activeWindowId) return null;
  const workstreamId = input.orchestratorWorkstreamOf(activeWindowId);
  if (workstreamId) return { kind: 'workstream', key: workstreamContextKey(workstreamId), workstreamId };
  const owner = parseStageContext(previewOwnerContext(state, activeWindowId));
  if (owner) return owner;
  return { kind: 'window', key: windowContextKey(activeWindowId), windowId: activeWindowId };
}

/**
 * What the center shows inside a context: a sub-agent tab, a preview window, or the primary window.
 * A preview tab counts as focused only while its window is the stage's active window.
 */
export function resolveStageFocus(
  entry: StageContextTabs,
  activeWindowId: string | null,
): { kind: 'primary' } | { kind: 'agent'; tab: Extract<StageSecondaryTab, { kind: 'agent' }> } | { kind: 'preview'; tab: Exclude<StageSecondaryTab, { kind: 'agent' }> } {
  const preview = entry.tabs.find((tab): tab is Exclude<StageSecondaryTab, { kind: 'agent' }> => tab.kind !== 'agent' && tab.windowId === activeWindowId);
  if (preview) return { kind: 'preview', tab: preview };
  const active = entry.tabs.find((tab) => tab.key === entry.activeKey);
  if (active?.kind === 'agent') return { kind: 'agent', tab: active };
  return { kind: 'primary' };
}

/** Every Swarm and Workstream an open sub-agent tab needs live updates from. */
export function watchedStageTargets(state: StageTabsState): { swarmIds: string[]; workstreamIds: string[] } {
  const swarmIds = new Set<string>();
  const workstreamIds = new Set<string>();
  for (const entry of Object.values(state)) {
    for (const tab of entry.tabs) {
      if (tab.kind !== 'agent') continue;
      if (tab.target.kind === 'swarm-member') {
        swarmIds.add(tab.target.swarmId);
        if (tab.target.workstreamId) workstreamIds.add(tab.target.workstreamId);
      } else {
        workstreamIds.add(tab.target.workstreamId);
      }
    }
  }
  return { swarmIds: [...swarmIds].sort(), workstreamIds: [...workstreamIds].sort() };
}
