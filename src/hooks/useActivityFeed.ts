import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  activityBadge,
  activityCounts,
  buildActivityItems,
  dismissKey,
  isDismissible,
  recordTerminalState,
  visibleItems,
  type ActivityCounts,
  type ActivityItem,
  type ActivityTerminalInput,
  type GitDeliveryScopeRef,
  type TerminalStateEntry,
} from '../lib/activity-center-model';
import { gitDeliveryClient, gitScopeKey, type GitScopeId } from '../lib/git-delivery-client';
import { createGitDeliveryScheduler, hasUrgentGitDelivery, type GitDeliveryScheduler } from '../lib/git-delivery-scheduler';
import { getDocumentActivity, subscribeDocumentActivity } from '../lib/document-activity';
import { swarmClient } from '../lib/swarm-client';
import { getSwarmTransport } from '../lib/swarm-transport';
import { agentSessionClient } from '../lib/agent-session-client';
import { isPathInside } from '../lib/git-panel-model';
import { inferMainRepoFromAutoWorktree } from '../lib/terminal-lineage';
import { timelineSnapshotStore } from '../lib/timeline-snapshot-store';
import { workstreamClient } from '../lib/workstream-client';
import { getWorkstreamTransport } from '../lib/workstream-transport';
import { useForgeLinks } from './useForgeLinks';
import type { AgentSessionInfo, WorkerTimelineSnapshot, WorkstreamAgentView, WorkstreamSnapshot } from '../types';

/** Idle conversations whose last turn the open center reads, newest first. */
const EXPANDED_TIMELINE_LIMIT = 20;
const TIMELINE_BUMP_MS = 150;
const DISMISS_STORAGE_KEY = 'aha.activity.dismissed';
const DISMISS_LIMIT = 400;

// ---- Dismissed rows (persisted; each key holds the state it hid) ----

function readDismissed(): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(DISMISS_STORAGE_KEY) ?? '[]');
    return new Set(Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : []);
  } catch {
    return new Set();
  }
}

let dismissed: ReadonlySet<string> | null = null;
const dismissListeners = new Set<() => void>();

export const activityDismissals = {
  subscribe(listener: () => void) {
    dismissListeners.add(listener);
    return () => {
      dismissListeners.delete(listener);
    };
  },
  getSnapshot(): ReadonlySet<string> {
    dismissed ??= typeof localStorage === 'undefined' ? new Set() : readDismissed();
    return dismissed;
  },
  dismiss(keys: readonly string[]) {
    if (!keys.length) return;
    const next = [...activityDismissals.getSnapshot(), ...keys].slice(-DISMISS_LIMIT);
    dismissed = new Set(next);
    try {
      localStorage.setItem(DISMISS_STORAGE_KEY, JSON.stringify([...dismissed]));
    } catch {
      // Storage can be unavailable; the rows just come back after a restart.
    }
    for (const listener of dismissListeners) listener();
  },
};

// ---- Run boundaries the renderer saw, for conversations whose timeline is not loaded ----

const sessionMarks = new Map<string, { startedAt?: number; finishedAt?: number }>();
const lastSessionStatus = new Map<string, AgentSessionInfo['status']>();
const isLive = (status: AgentSessionInfo['status'] | undefined) => status === 'running' || status === 'starting';

function observeSessions(sessions: readonly AgentSessionInfo[], now: number): boolean {
  let changed = false;
  const present = new Set(sessions.map((session) => session.id));
  for (const id of lastSessionStatus.keys()) {
    if (present.has(id)) continue;
    lastSessionStatus.delete(id);
    sessionMarks.delete(id);
  }
  for (const session of sessions) {
    const prev = lastSessionStatus.get(session.id);
    lastSessionStatus.set(session.id, session.status);
    if (prev === session.status) continue;
    const marks = sessionMarks.get(session.id) ?? {};
    if (isLive(session.status) && !isLive(prev)) {
      sessionMarks.set(session.id, { ...marks, startedAt: now });
      changed = true;
    } else if (prev !== undefined && isLive(prev) && !isLive(session.status)) {
      sessionMarks.set(session.id, { ...marks, finishedAt: now });
      changed = true;
    }
  }
  return changed;
}

// ---- Terminal pane state history (the hook layer has no other record of past pane states) ----

const terminalHistory = new Map<string, readonly TerminalStateEntry[]>();

/** Project folder for a working directory: the known project holding it, or a worktree's main repo. */
export function resolveProjectFolder(cwd: string, folders: readonly string[]): string {
  const repo = inferMainRepoFromAutoWorktree(cwd) ?? cwd;
  let best: string | null = null;
  for (const folder of folders) {
    if (isPathInside(folder, repo) && (!best || folder.length > best.length)) best = folder;
  }
  return best ?? repo;
}

export interface ActivityFeed {
  /** Every row, dismissed ones included. */
  items: ActivityItem[];
  /** Rows the person has not cleared. */
  visible: ActivityItem[];
  counts: ActivityCounts;
  unloadedNeeds: number;
  badge: ReturnType<typeof activityBadge>;
  timeline: (sessionId: string) => WorkerTimelineSnapshot | null;
  terminalHistory: (ptyId: string) => readonly TerminalStateEntry[];
  workstreamAgent: (workstreamId: string, agentId: string) => WorkstreamAgentView | null;
  dismiss: (items: readonly ActivityItem[]) => void;
  refresh: () => void;
}

/**
 * Keeps the activity rows current. Running conversations always have their timeline open (pending
 * approvals live there), so the sidebar count stays live; while the center is `expanded` it also
 * reads recent idle conversations and every Workstream's details.
 */
export function useActivityFeed({ expanded, terminals, projects }: {
  expanded: boolean;
  terminals: readonly ActivityTerminalInput[];
  projects: readonly string[];
}): ActivityFeed {
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getOverview);
  const wsState = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const dismissedKeys = useSyncExternalStore(activityDismissals.subscribe, activityDismissals.getSnapshot);
  const { links: pullRequests } = useForgeLinks();
  const swarms = useSyncExternalStore(swarmClient.subscribeList, swarmClient.getSwarms);
  const gitState = useSyncExternalStore(gitDeliveryClient.subscribe, gitDeliveryClient.getSnapshot);
  const [timelineRev, setTimelineRev] = useState(0);
  const [marksRev, setMarksRev] = useState(0);

  useEffect(() => {
    if (observeSessions(sessions, Date.now())) setMarksRev((rev) => rev + 1);
  }, [sessions]);

  const trackedKey = useMemo(() => {
    const live = sessions.filter((s) => isLive(s.status) && !s.handoff).map((s) => s.id);
    // Most recently active first: a days-old conversation that just finished outranks a new idle one.
    const lastActive = (s: AgentSessionInfo) => {
      const marks = sessionMarks.get(s.id);
      return Math.max(s.createdAt, marks?.startedAt ?? 0, marks?.finishedAt ?? 0);
    };
    const recent = expanded
      ? sessions
        .filter((s) => s.status !== 'closed' && !s.handoff)
        .sort((a, b) => lastActive(b) - lastActive(a))
        .slice(0, EXPANDED_TIMELINE_LIMIT)
        .map((s) => s.id)
      : [];
    return [...new Set([...live, ...recent])].sort().join(',');
    // marksRev stands for the sessionMarks reads above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, expanded, marksRev]);

  const opened = useRef(new Map<string, () => void>());
  useEffect(() => {
    const want = new Set(trackedKey ? trackedKey.split(',') : []);
    for (const [id, release] of opened.current) {
      if (want.has(id)) continue;
      release();
      opened.current.delete(id);
    }
    for (const id of want) {
      if (!opened.current.has(id)) opened.current.set(id, timelineSnapshotStore.openActivity(id));
    }
  }, [trackedKey]);
  useEffect(() => () => {
    for (const release of opened.current.values()) release();
    opened.current.clear();
  }, []);

  // Streaming patches arrive many times a second; the rows only need a coarse refresh.
  const sessionIdsKey = useMemo(() => sessions.filter((s) => s.status !== 'closed').map((s) => s.id).sort().join(','), [sessions]);
  useEffect(() => {
    const ids = sessionIdsKey ? sessionIdsKey.split(',') : [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const bump = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        setTimelineRev((rev) => rev + 1);
      }, TIMELINE_BUMP_MS);
    };
    const offs = ids.map((id) => timelineSnapshotStore.subscribe(id, bump));
    return () => {
      offs.forEach((off) => off());
      if (timer) clearTimeout(timer);
    };
  }, [sessionIdsKey]);

  const wsIdsKey = expanded
    ? (wsState.snapshot?.workstreams ?? []).filter((ws) => ws.status !== 'archived').map((ws) => ws.id).sort().join(',')
    : '';
  useEffect(() => {
    const offs = wsIdsKey ? wsIdsKey.split(',').map((id) => workstreamClient.watchSpace(id)) : [];
    return () => offs.forEach((off) => off());
  }, [wsIdsKey]);

  // Value-stable terminal input: the workspace rebuilds the array on every heartbeat.
  const terminalKey = terminals.map((t) => `${t.ptyId}|${t.status.state}|${t.status.updatedAt}|${t.title}|${t.cwd ?? ''}`).join('\n');
  const terminalsRef = useRef({ key: '', value: terminals });
  if (terminalsRef.current.key !== terminalKey) terminalsRef.current = { key: terminalKey, value: terminals };
  const stableTerminals = terminalsRef.current.value;
  useEffect(() => {
    const present = new Set(stableTerminals.map((terminal) => terminal.ptyId));
    for (const ptyId of terminalHistory.keys()) {
      if (!present.has(ptyId)) terminalHistory.delete(ptyId);
    }
    for (const terminal of stableTerminals) {
      const prev = terminalHistory.get(terminal.ptyId) ?? [];
      const next = recordTerminalState(prev, terminal.status);
      if (next !== prev) terminalHistory.set(terminal.ptyId, next);
    }
  }, [stableTerminals]);
  const projectsKey = projects.join('\n');

  const loadedWorkstreams = useMemo(() => {
    const list: WorkstreamSnapshot[] = Object.values(wsState.spaces);
    if (wsState.snapshot) list.push(wsState.snapshot);
    return list;
  }, [wsState]);

  // Managed Git delivery of every live Workstream (falling back to live Swarms when no Workstream transport is mounted).
  const deliveryScopes = useMemo(() => {
    const list: Array<{ scope: GitScopeId; ref: GitDeliveryScopeRef; repoRootPath: string | null }> = [];
    if (wsState.available) {
      for (const ws of wsState.snapshot?.workstreams ?? []) {
        if (ws.status === 'archived') continue;
        const repo = ws.repos.find((r) => r.repoId === ws.primaryRepoId) ?? ws.repos[0] ?? null;
        list.push({ scope: { kind: 'workstream', id: ws.id }, ref: { kind: 'workstream', workstreamId: ws.id, title: ws.title }, repoRootPath: repo?.rootPath ?? null });
      }
    } else {
      for (const swarm of swarms) {
        if (swarm.phase === 'completed') continue;
        list.push({ scope: { kind: 'swarm', id: swarm.id }, ref: { kind: 'swarm', swarmId: swarm.id, title: swarm.title, workstreamId: null }, repoRootPath: swarm.repoRootPath || null });
      }
    }
    return list;
  }, [wsState.available, wsState.snapshot?.workstreams, swarms]);
  const deliveryKey = deliveryScopes.map((d) => gitScopeKey(d.scope)).join(',');
  const gitDelivery = useMemo(() => deliveryScopes.flatMap((d) => {
    const snapshot = gitState.entries[gitScopeKey(d.scope)]?.snapshot;
    return snapshot ? [{ scope: d.ref, snapshot, repoRootPath: snapshot.integration?.repoRootPath ?? d.repoRootPath }] : [];
  }), [deliveryScopes, gitState.entries]);
  const gitDeliveryUrgent = expanded || hasUrgentGitDelivery(gitDelivery.map((d) => d.snapshot));

  // One targeted, visibility-aware scheduler: host pushes only refresh the changed Workstream/Swarm,
  // hidden windows pause all polling, and collapsed idle sessions fall back to a 60s cadence.
  const schedulerRef = useRef<GitDeliveryScheduler | null>(null);
  useEffect(() => {
    const scheduler = createGitDeliveryScheduler({
      refresh: (scope) => gitDeliveryClient.refresh(scope),
      isVisible: () => getDocumentActivity().visible,
    });
    schedulerRef.current = scheduler;
    let lastVisible = getDocumentActivity().visible;
    const offActivity = subscribeDocumentActivity(() => {
      const visible = getDocumentActivity().visible;
      if (visible === lastVisible) return;
      lastVisible = visible;
      scheduler.onVisibilityChange(visible);
    });
    const offWsEvent = getWorkstreamTransport().onEvent((event) => {
      if (event.workstreamId) scheduler.markDirty({ kind: 'workstream', id: event.workstreamId });
    });
    const offSwarmChanged = getSwarmTransport().onChanged(({ swarmId }) => {
      if (swarmId) scheduler.markDirty({ kind: 'swarm', id: swarmId });
    });
    return () => {
      offActivity();
      offWsEvent();
      offSwarmChanged();
      scheduler.dispose();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, []);

  useEffect(() => {
    gitDeliveryClient.retain(new Set(deliveryKey ? deliveryKey.split(',') : []));
    schedulerRef.current?.setScopes(deliveryScopes.map((d) => d.scope));
    // deliveryKey stands for deliveryScopes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deliveryKey]);

  useEffect(() => {
    schedulerRef.current?.setUrgent(gitDeliveryUrgent);
  }, [gitDeliveryUrgent]);

  const build = useMemo(() => {
    const folders = projectsKey ? projectsKey.split('\n') : [];
    return buildActivityItems({
      sessions,
      timeline: (id) => timelineSnapshotStore.getActivity(id),
      terminals: stableTerminals,
      workstreams: loadedWorkstreams,
      index: wsState.snapshot,
      sessionMarks: (id) => sessionMarks.get(id),
      projectOf: (cwd) => resolveProjectFolder(cwd, folders),
      gitDelivery,
      pullRequests,
      now: Date.now(),
    });
    // timelineRev / marksRev stand for store reads the deps cannot see.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, stableTerminals, loadedWorkstreams, wsState.snapshot, projectsKey, timelineRev, marksRev, gitDelivery, pullRequests]);

  const visible = useMemo(() => visibleItems(build.items, dismissedKeys), [build.items, dismissedKeys]);
  const counts = useMemo(() => activityCounts(visible), [visible]);

  return useMemo<ActivityFeed>(() => ({
    items: build.items,
    visible,
    counts,
    unloadedNeeds: build.unloadedNeeds,
    badge: activityBadge(counts, build.unloadedNeeds),
    timeline: (id) => timelineSnapshotStore.getActivity(id),
    terminalHistory: (ptyId) => terminalHistory.get(ptyId) ?? [],
    workstreamAgent: (workstreamId, agentId) => {
      const snapshot = loadedWorkstreams.find((snap) => snap.activeWorkstreamId === workstreamId);
      return snapshot?.agents.find((agent) => agent.id === agentId) ?? null;
    },
    dismiss: (rows) => activityDismissals.dismiss(rows.filter(isDismissible).map(dismissKey)),
    refresh: () => {
      void workstreamClient.refresh();
      if (schedulerRef.current) schedulerRef.current.refreshAllNow();
      else for (const d of deliveryScopes) void gitDeliveryClient.refresh(d.scope);
      for (const id of wsIdsKey ? wsIdsKey.split(',') : []) void workstreamClient.refreshSpace(id);
      for (const id of trackedKey ? trackedKey.split(',') : []) {
        // Reopening re-reads the timeline; the old hold is released right after.
        const release = opened.current.get(id);
        opened.current.set(id, timelineSnapshotStore.openActivity(id));
        release?.();
      }
    },
  }), [build, visible, counts, loadedWorkstreams, wsIdsKey, trackedKey, deliveryScopes]);
}
