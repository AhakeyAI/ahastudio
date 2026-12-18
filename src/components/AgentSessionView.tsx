import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, Cpu, Folder, History, Square, SquareTerminal } from 'lucide-react';
import { useOffscreenAnimationRef } from '../hooks/useOffscreenAnimationRef';
import { useTimelineScroll } from '../hooks/useTimelineScroll';
import { useWorkerTimeline } from '../hooks/useWorkerTimeline';
import { useShallowStableArray, useStableCallback } from '../hooks/useStableValue';
import { agentSessionClient, codexCatalogClient, isStandaloneSession, usageLimitsClient } from '../lib/agent-session-client';
import { DRIVER_LABELS, sessionCapabilities } from '../lib/session-capabilities';
import { summarizeUsage, type UsageSummary } from '../lib/usage-limits';
import type { GoalCommandAction } from '../lib/composer-slash-commands';
import { effortLabel } from '../lib/composer-tokens';
import { composerDrafts } from '../lib/composer-drafts';
import type { BrainQuote } from '../types';
import { TidyUpLine } from './agent-session/TidyUpLine';
import { composerTargets } from '../lib/composer-targets';
import { createSessionFileLinkChecker } from '../lib/session-file-link-checker';
import { folderName } from '../lib/session-title';
import { createReplyIndex } from '../lib/session-turn-model';
import { openSwarmPanel } from '../lib/swarm-client';
import { getSwarmTransport } from '../lib/swarm-transport';
import { getWorkstreamTransport } from '../lib/workstream-transport';
import { workstreamClient, WorkstreamScopeContext } from '../lib/workstream-client';
import { ORCHESTRATOR_MAINTENANCE_STARTED, orchestratorCompactBlock, orchestratorMaintenanceBlock, type OrchestratorMaintenanceMode } from '../lib/context-watermark-model';
import { activeNestedSwarmId } from '../lib/workstream-ui-model';
import { stageWindowStore, type StageWindow } from '../lib/stage-window-store';
import { terminalSessionStore } from '../lib/terminal-session-store';
import { timelineSnapshotStore } from '../lib/timeline-snapshot-store';
import {
  activeTimelineTurn,
  currentThreadHasTurns,
  deriveSessionStageBadge,
  pendingApprovals,
  totalTokenUsage,
} from '../lib/worker-timeline-model';
import type {
  AgentDriverId,
  AgentPermissionState,
  AgentSessionInfo,
  AgentSessionPolicy,
  AgentTurnAttachment,
  CodexModelOption,
} from '../types';
import type { FeedbackBannerState } from './agent-session/ComposerBanners';
import { SessionComposer, type ComposerHandle, type ComposerSlashControl } from './agent-session/SessionComposer';
import type { ComposerPermissionControl } from './agent-session/ComposerPolicyPicker';
import { SessionTitle } from './agent-session/SessionTitle';
import { SessionEmptyState } from './agent-session/SessionEmptyState';
import { EmptySessionAgentSwitcher } from './launcher/EmptySessionAgentSwitcher';
import { composerFocusRequests } from '../lib/launch-actions';
import { launcherCatalog, resolveLaunchPermission, type LauncherAgent } from '../lib/launcher-catalog';
import {
  permissionStateFrom, samePermissionState, sessionPermissionState, sessionPermissionSupport, toLegacySessionPolicy,
} from '../lib/agent-permissions';
import { agentPermissionsClient } from '../lib/agent-permissions-client';
import { SessionHistoryPanel } from './agent-session/SessionHistoryPanel';
import { SessionTurnList } from './agent-session/SessionTurnList';
import { remotePathLabels } from './RemoteTerminalStage';
import { AgentSessionContext } from './agent-session/session-context';
import {
  SessionDisclosureContext,
  SessionReplyRevealsContext,
  useSessionDisclosures,
  useSessionReplyReveals,
} from './agent-session/session-disclosure-store';
import { SwarmSessionDock } from './swarm/SwarmSessionDock';
import { WorkstreamAskUserCard } from './workstream/WorkstreamAskUserCard';
import { TerminalProfileIcon } from './TerminalProfileIcon';
import './agent-session-view.css';

/** Space kept between the last timeline row and the floating composer. */
const DOCK_GAP = 16;
const NO_QUESTIONS: NonNullable<AgentSessionInfo['pendingQuestions']> = [];

import type { RemoteWorkerView, RuntimeReply } from '../../electron/collaboration/peer-worker-runtime';

export function AgentSessionView({
  win,
  remote,
  onNotify,
  hidden = false,
  interactive = !hidden,
}: {
  win: StageWindow;
  remote?: { view?: RemoteWorkerView; error?: string; ended: boolean; dispatchId: string;
    reply(response: RuntimeReply): Promise<{ ok: boolean; error?: string }> };
  onNotify?: (message: string) => void;
  /** Retained by the workspace stage but not shown (another tab is active). */
  hidden?: boolean;
  /** Shown and not covered by an overlay: only then does it take voice input or a focus request. */
  interactive?: boolean;
}) {
  const [reloadKey, setReloadKey] = useState(0);
  const local = useWorkerTimeline(remote ? undefined : win.workerId, reloadKey);
  const { timeline, loading, error } = remote ? { timeline: remote.view?.timeline ?? null,
    loading: !remote.view && !remote.error, error: remote.error } : local;
  // A direct session belongs to the person at the keyboard; it has no dispatch, task, or report_done.
  const direct = !remote && isStandaloneSession(win.workerId);
  const info = useSyncExternalStore(
    agentSessionClient.subscribe,
    () => (direct ? agentSessionClient.getSnapshot().find((entry) => entry.id === win.workerId) : undefined),
    () => undefined,
  );
  const [nextPolicy, setNextPolicy] = useState<AgentSessionPolicy | null>(null);
  const [nextNetwork, setNextNetwork] = useState<boolean | null>(null);
  const [nextModel, setNextModel] = useState<string | null>(null);
  const [nextEffort, setNextEffort] = useState<string | null | undefined>(undefined);
  const policy = nextPolicy ?? info?.policy;
  const network = nextNetwork ?? info?.network ?? false;
  const caps = useMemo(() => sessionCapabilities(info), [info]);
  const handoff = info?.handoff ?? null;
  const resumable = !handoff && Boolean(info?.providerSessionId) && (info?.status === 'suspended' || info?.status === 'failed');
  const title = info?.title || win.title;
  const usageTotals = totalTokenUsage(timeline);
  // Value-stable: a streaming patch without new token counts must not re-render the composer.
  const usage = useMemo(
    () => usageTotals,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [usageTotals?.input, usageTotals?.output, usageTotals?.total],
  );
  const activeTurn = activeTimelineTurn(timeline);
  const running = Boolean(activeTurn);
  const alive = remote ? !remote.ended && !remote.error && remote.view?.active === true : info?.status === 'idle' || info?.status === 'running' || resumable;
  const cwd = info?.cwd ?? win.cwd ?? null;
  const approvals = useShallowStableArray(useMemo(() => {
    if (!remote) return pendingApprovals(timeline);
    if (!alive) return [];
    return (remote.view?.approvals ?? []).map(row => ({
      kind: 'approval' as const, id: row.approvalId, approvalId: row.approvalId, status: 'pending' as const,
      method: row.eventName || row.toolName, tool: row.toolName, input: row.toolInput ?? '',
      reason: row.message ?? null, resolution: null, startedAt: null, completedAt: null,
    }));
  }, [timeline, remote, alive]));
  const appearance = useSyncExternalStore(terminalSessionStore.subscribe, terminalSessionStore.getAppearance);
  const sessionId = direct ? win.workerId : undefined;
  const composerRef = useRef<ComposerHandle>(null);
  const editMessage = useCallback((text: string) => composerRef.current?.fill(text), []);
  const appendMessage = useCallback((text: string) => composerRef.current?.append(text), []);
  const appendBlock = useCallback((text: string) => composerRef.current?.appendBlock(text), []);
  const pulseComposer = useCallback(() => composerRef.current?.pulse(), []);
  const canEdit = Boolean(sessionId) && alive;
  // A hidden (retained) or overlay-covered conversation never receives dictated text; review
  // context sent to it waits in the registry until it is shown again.
  useEffect(
    () => (canEdit && interactive
      ? composerTargets.register(win.id, { append: appendMessage, appendBlock, pulse: pulseComposer }, sessionId)
      : undefined),
    [canEdit, interactive, win.id, sessionId, appendMessage, appendBlock, pulseComposer],
  );
  useEffect(() => (sessionId ? composerTargets.markMounted(sessionId) : undefined), [sessionId]);
  // A conversation just launched from a menu or dialog takes the keyboard once it can accept input.
  useEffect(() => {
    if (!canEdit || !interactive || !composerFocusRequests.consume(win.workerId)) return;
    const frame = requestAnimationFrame(() => composerRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [canEdit, interactive, win.workerId]);
  const disclosures = useSessionDisclosures();
  const fileLinkExistence = useMemo(() => createSessionFileLinkChecker(cwd), [cwd]);
  const prevFileCheckRunning = useRef<{ existence: typeof fileLinkExistence; running: boolean }>({
    existence: fileLinkExistence,
    running,
  });
  useEffect(() => {
    const prev = prevFileCheckRunning.current;
    prevFileCheckRunning.current = { existence: fileLinkExistence, running };
    if (fileLinkExistence && prev.existence === fileLinkExistence && prev.running && !running) {
      fileLinkExistence.recheck();
    }
  }, [fileLinkExistence, running]);

  const [replyIndex] = useState(createReplyIndex);
  const { rowKeys, loadedIds, latestResponseKey } = useMemo(
    () => replyIndex(timeline?.turns), [replyIndex, timeline?.turns],
  );
  const replyReveals = useSessionReplyReveals(rowKeys, loadedIds, !loading && timeline !== null);

  const dockRef = useRef<HTMLDivElement>(null);
  const [dockHeight, setDockHeight] = useState(0);
  useLayoutEffect(() => {
    const dock = dockRef.current;
    if (!dock) return;
    // A retained tab hidden with display:none measures 0; keep the last real height so the
    // timeline's bottom inset (and a restored scrollTop near the end) survive the round trip.
    const measure = () => {
      const height = dock.offsetHeight;
      if (height > 0) setDockHeight(height);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(dock);
    return () => observer.disconnect();
  }, []);
  const composerInset = dockHeight + DOCK_GAP;
  const scroll = useTimelineScroll({ lastTurnKey: timeline?.turns.at(-1)?.key ?? null, composerInset });
  const { scrollToEnd } = scroll;

  const session = useMemo(() => ({
    cwd, appearance, onNotify, fileLinkExistence: win.remote ? null : fileLinkExistence, remote: win.remote,
    scrollElementToTop: scroll.scrollElementToTop,
    ...(remote && alive ? {
      resolveApproval: (id: string, allow: boolean) => remote.reply({ kind: 'approval', id, allow }),
    } : sessionId ? {
      resolveApproval: async (requestId: string, allow: boolean, reason?: string) =>
        (await window.vibeMeet?.agentSessions?.respond({ id: sessionId, requestId, allow, ...(reason ? { reason } : {}) }))
          ?? { ok: false, error: '会话接口不可用' },
    } : {}),
    ...(canEdit ? { editMessage } : {}),
  }), [cwd, appearance, onNotify, fileLinkExistence, scroll.scrollElementToTop, sessionId, canEdit, editMessage, remote, win.remote, alive]);

  const [busy, setBusy] = useState<string | null>(null);
  const [steering, setSteering] = useState(false);
  const steerTargetKey = sessionId ?? null;
  const steerTargetRef = useRef(steerTargetKey);
  steerTargetRef.current = steerTargetKey;
  useEffect(() => {
    setSteering(false);
  }, [steerTargetKey]);
  const run = async (key: string, fn: () => Promise<{ ok: boolean; error?: string } | undefined>) => {
    setBusy(key);
    try {
      const res = await fn();
      if (res && !res.ok) onNotify?.(res.error ?? '操作失败');
      return res?.ok ?? false;
    } finally {
      setBusy(null);
    }
  };

  const sessionsApiForPermission = window.vibeMeet?.agentSessions;
  const changePermission = useStableCallback(async (next: AgentPermissionState) => {
    if (!sessionId || !info) return;
    const setPermission = sessionsApiForPermission?.setPermission;
    // Older main processes: the legacy tier rides along with the next message instead.
    if (!setPermission) {
      setNextPolicy(toLegacySessionPolicy(next.permissionMode, next.readOnly));
      return;
    }
    await run('permission', () => setPermission({ id: sessionId, permission: next }));
  });
  const approveAutoReviewDenial = useStableCallback(async (denialId: string) => {
    const approve = sessionsApiForPermission?.approveAutoReviewDenial;
    if (!sessionId || !approve) return false;
    return run('auto-review', () => approve({ id: sessionId, denialId }));
  });
  const permissionControl = useMemo<ComposerPermissionControl | null>(() => {
    if (!direct || !info || !info.capabilities?.permissionModes?.length || !sessionsApiForPermission?.setPermission) return null;
    return {
      provider: info.provider,
      providerLabel: DRIVER_LABELS[info.provider],
      state: sessionPermissionState(info),
      support: sessionPermissionSupport(info),
      effective: info.effectivePermission ?? null,
      policyNeedsRelaunch: info.capabilities.policyNeedsRelaunch,
      onChange: (next) => void changePermission(next),
    };
  }, [direct, info, sessionsApiForPermission, changePermission]);

  const send = useStableCallback(async (text: string, attachments: AgentTurnAttachment[] = [], options?: { freshContext?: boolean; brainQuote?: BrainQuote }) => {
    if (remote) {
      if (!win.remote || !alive || !text.trim() || attachments.length || options?.brainQuote) return false;
      return run('send', () => window.vibeMeet.collaboration.controlRemoteWorker({
        dispatchId: remote.dispatchId, attemptId: win.remote!.attemptId, operation: 'supplement', text,
      }));
    }
    if (sessionId) {
      const sessions = window.vibeMeet?.agentSessions;
      if (!sessions) return false;
      // Through the queue, a message written during a turn goes out after it, in order.
      const deliver = sessions.enqueue ?? sessions.send;
      const ok = await run('send', () => deliver({
        id: sessionId, text,
        ...(options?.brainQuote ? { brainQuote: options.brainQuote } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(options?.freshContext ? { freshContext: true } : {}),
        ...(nextPolicy && nextPolicy !== info?.policy ? { policy: nextPolicy } : {}),
        ...(nextNetwork !== null && nextNetwork !== info?.network ? { network: nextNetwork } : {}),
        ...(nextModel && nextModel !== info?.model ? { model: nextModel } : {}),
        ...(nextEffort !== undefined && nextEffort !== info?.effort ? { effort: nextEffort } : {}),
      }));
      if (ok) {
        setNextPolicy(null);
        setNextNetwork(null);
        setNextModel(null);
        setNextEffort(undefined);
        scroll.scrollToEnd();
      }
      return ok;
    }
    return false;
  });

  const sessionsApi = window.vibeMeet?.agentSessions;
  const expectedTurnId = activeTurn?.turnId;
  const canSteer = Boolean(expectedTurnId && activeTurn?.commandKind !== 'compact' &&
    sessionId && info?.status === 'running' && !handoff && caps.supportsSteer && sessionsApi?.steer);
  const steerNow = useStableCallback(async (text: string) => {
    if (steering || !canSteer || !sessionId || !expectedTurnId) return false;
    const target = steerTargetKey;
    setSteering(true);
    try {
      const res = await sessionsApi!.steer!({ id: sessionId, expectedTurnId, text });
      if (steerTargetRef.current === target) {
        if (res && !res.ok) onNotify?.(res.error ?? '操作失败');
        if (res?.ok) onNotify?.('引导已送达当前轮次');
      }
      return res?.ok ?? false;
    } finally {
      if (steerTargetRef.current === target) setSteering(false);
    }
  });
  const steer = canSteer ? steerNow : undefined;

  const stop = () => {
    if (remote) {
      if (!alive || busy || !window.confirm('停止远端任务？停止后将无法继续追问。')) return;
      void run('stop', () => window.vibeMeet.collaboration.controlRemoteWorker({ dispatchId: remote.dispatchId, attemptId: win.remote!.attemptId, operation: 'stop' }));
      return;
    }
    if (sessionId) {
      void run('stop', async () => window.vibeMeet?.agentSessions?.close({ id: sessionId }));
    }
  };

  const answer = useStableCallback(async (requestId: string, answers: Record<string, string[]> | null) => {
    if (remote) return run('answer', () => remote.reply({ kind: 'question', id: requestId, answers }));
    if (!sessionId) return false;
    return run('answer', async () => window.vibeMeet?.agentSessions?.answer({ id: sessionId, requestId, answers }));
  });

  const interrupt = useStableCallback(() => {
    if (remote) { stop(); return; }
    if (sessionId) {
      void run('interrupt', async () => window.vibeMeet?.agentSessions?.interrupt({ id: sessionId }));
    }
  });

  // The terminal pane writes the conversation from here on; this view sends nothing until it is taken back.
  const hasThreadTurns = currentThreadHasTurns(timeline?.turns ?? []);
  const canHandoff = Boolean(
    direct && info && caps.terminalResume && !handoff && info.providerSessionId && hasThreadTurns &&
      !running && approvals.length === 0 && !info.pendingQuestions.length && (info.status === 'idle' || resumable),
  );
  const continueInTerminal = () => {
    if (!sessionId || !info) return;
    void run('handoff', async () => {
      const res = await window.vibeMeet?.agentSessions?.handoff?.({ id: sessionId });
      if (!res) return { ok: false, error: '当前环境无法打开终端' };
      if (!res.ok) return res;
      const terminalId = res.ptyId.replace(/^local-/u, '');
      await stageWindowStore.createWindow('terminal', {
        windowId: terminalId, localCliId: res.cliId, cwd: res.cwd, title: `${DRIVER_LABELS[res.cliId]}（续）`,
      });
      onNotify?.('已在终端中继续这个会话；退出终端后可以回到这里');
      return { ok: true };
    });
  };
  const handoffTerminalOpen = useSyncExternalStore(stageWindowStore.subscribe, () => {
    const ptyId = handoff?.ptyId;
    if (!ptyId) return false;
    const terminalId = ptyId.replace(/^local-/u, '');
    return stageWindowStore.getSnapshot().windows.some((w) => w.id === terminalId || Boolean(w.panes?.[terminalId]));
  });
  const reclaim = () => {
    if (!sessionId) return;
    void run('reclaim', async () => window.vibeMeet?.agentSessions?.reclaim?.({ id: sessionId }))
      .then((ok) => {
        if (ok) onNotify?.('已回到这里；发送消息会接着同一个会话');
      });
  };

  const rename = useCallback(async (next: string) => {
    if (!sessionId) return false;
    const res = await window.vibeMeet?.agentSessions?.rename?.({ id: sessionId, title: next });
    if (!res?.ok) {
      onNotify?.(res?.error ?? '改名失败');
      return false;
    }
    stageWindowStore.renameWindow(win.id, next);
    return true;
  }, [sessionId, onNotify, win.id]);

  // A waiting `/clear` lives in the draft store, so switching tabs and back keeps it.
  const draftKey = win.workerId ?? win.id;
  const [freshSessionArmed, setFreshSessionArmedState] = useState(() => Boolean(composerDrafts.get(draftKey).freshContext));
  const setFreshSessionArmed = useCallback((armed: boolean) => {
    composerDrafts.set(draftKey, { freshContext: armed });
    setFreshSessionArmedState(armed);
  }, [draftKey]);
  // Before the first turn the conversation can still become another agent: start the new one,
  // retarget this tab to it (draft included), then end the old one.
  const [switchingAgent, setSwitchingAgent] = useState(false);
  const switchAgent = useCallback(async (agent: LauncherAgent) => {
    const oldId = win.workerId;
    if (!agent.driverId || !oldId || !info || switchingAgent) return;
    setSwitchingAgent(true);
    try {
      const catalog = await launcherCatalog.ready();
      const capabilities = agent.capabilities ?? catalog.drivers.find((driver) => driver.id === agent.driverId)?.capabilities;
      const settings = await agentPermissionsClient.ready();
      // A pick the person made here carries over; otherwise the new agent starts on its own default.
      const current = nextPolicy
        ? permissionStateFrom({ policy: nextPolicy })
        : sessionPermissionState(info);
      const ownDefault = resolveLaunchPermission(info.provider, info.capabilities, settings).permission;
      const carried = samePermissionState(current, ownDefault) ? null : current;
      const launch = resolveLaunchPermission(agent.driverId, capabilities, settings, carried);
      const res = await agentSessionClient.create({
        cwd: info.cwd, provider: agent.driverId, policy: launch.policy, permission: launch.permission,
      });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      // Saved attachments live in the old session's own folder, which the host refuses for the new
      // one, so only the text moves over.
      const draft = composerDrafts.get(oldId);
      draft.attachments.forEach((item) => item.previewUrl && URL.revokeObjectURL(item.previewUrl));
      composerDrafts.set(res.session.id, { text: draft.text, attachments: [], freshContext: false });
      composerDrafts.set(oldId, { text: '', attachments: [], freshContext: false, brainQuote: null });
      const detached = [draft.attachments.length && `${draft.attachments.length} 个附件`, draft.brainQuote && '项目记忆引用'].filter(Boolean);
      if (detached.length) onNotify?.(`已换成 ${agent.label}，草稿里的${detached.join('和')}需要重新添加`);
      const defaultTitle = win.title === `${DRIVER_LABELS[info.provider]} 会话`;
      stageWindowStore.retargetAgentSession(win.id, {
        workerId: res.session.id,
        localCliId: agent.driverId,
        ...(defaultTitle ? { title: `${agent.label} 会话` } : {}),
      });
      composerFocusRequests.request(res.session.id);
      void window.vibeMeet?.agentSessions?.close({ id: oldId });
      timelineSnapshotStore.forget(oldId);
    } finally {
      setSwitchingAgent(false);
    }
  }, [win.workerId, win.id, win.title, info, nextPolicy, switchingAgent, onNotify]);
  const [usageLimitsOpen, setUsageLimitsOpen] = useState(false);
  const [usageLimitsRefreshing, setUsageLimitsRefreshing] = useState(false);
  const [feedbackState, setFeedbackState] = useState<FeedbackBannerState | null>(null);
  const [goalBusy, setGoalBusy] = useState(false);
  useEffect(() => {
    // Another session's own waiting `/clear` (if any) comes back from the draft store.
    setFreshSessionArmedState(Boolean(composerDrafts.get(draftKey).freshContext));
    // Pending overrides belong to the previous session's driver (a tab can be retargeted in place).
    setNextPolicy(null);
    setNextNetwork(null);
    setNextModel(null);
    setNextEffort(undefined);
    setUsageLimitsOpen(false);
    setFeedbackState(null);
  }, [sessionId, draftKey]);

  const armFreshSession = useCallback(() => setFreshSessionArmed(true), [setFreshSessionArmed]);
  const disarmFreshSession = useCallback(() => setFreshSessionArmed(false), [setFreshSessionArmed]);
  const closeUsageLimits = useCallback(() => setUsageLimitsOpen(false), []);
  const dismissFeedback = useCallback(() => setFeedbackState(null), []);

  const queue = useMemo(() => {
    const api = window.vibeMeet?.agentSessions;
    if (!sessionId || !info || !api?.enqueue || !api.unqueue || !api.resumeQueue) return undefined;
    const { unqueue, resumeQueue } = api;
    return {
      items: info.queued ?? [],
      paused: Boolean(info.queuePaused),
      take: async (messageId: string) => {
        const res = await unqueue({ id: sessionId, messageId });
        if (!res.ok) onNotify?.(res.error);
        return res.ok ? res.message : null;
      },
      resume: () => {
        void resumeQueue({ id: sessionId }).then((res) => {
          if (!res.ok) onNotify?.(res.error);
        });
      },
    };
  }, [sessionId, info, onNotify]);

  const [historyOpen, setHistoryOpen] = useState(false);
  const closeHistory = useCallback(() => setHistoryOpen(false), []);

  // The header names the model the way the composer's picker does, once the catalog is loaded.
  const headerModelId = info?.model ?? null;
  const [modelName, setModelName] = useState<string | null>(null);
  useEffect(() => {
    setModelName(null);
    if (!direct || !headerModelId || !sessionId) return;
    let live = true;
    codexCatalogClient.sessionModels(sessionId, info?.provider).then((models) => {
      const match = models.find((entry) => entry.id === headerModelId || entry.model === headerModelId);
      if (live && match) setModelName(match.displayName);
    }, () => {});
    return () => { live = false; };
  }, [direct, headerModelId, sessionId, info?.provider, info?.status]);
  const modelText = headerModelId
    ? `${modelName ?? headerModelId}${direct && info?.effort ? ` · ${effortLabel(info.effort)}` : ''}`
    : null;

  // Account usage is the person's own Codex quota, so only direct sessions show it.
  const [usageLimits, setUsageLimits] = useState<UsageSummary | null>(null);
  const loadUsage = useRef<(force: boolean) => Promise<UsageSummary | null>>(async () => null);
  const showsUsageLimits = direct && caps.usageLimits;
  useEffect(() => {
    if (!showsUsageLimits) return;
    let live = true;
    loadUsage.current = async (force) => {
      const limits = await usageLimitsClient.read(force);
      const summary = summarizeUsage(limits, Date.now());
      if (live) setUsageLimits(summary);
      return summary;
    };
    void loadUsage.current(false);
    // Also keeps the "resets in" text current.
    const timer = setInterval(() => void loadUsage.current(false), 60_000);
    return () => {
      live = false;
      clearInterval(timer);
      loadUsage.current = async () => null;
    };
  }, [showsUsageLimits]);
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) void loadUsage.current(true);
    wasRunning.current = running;
  }, [running]);

  const openUsageLimits = useCallback(() => {
    if (usageLimits) setUsageLimitsOpen(true);
    setUsageLimitsRefreshing(true);
    void loadUsage.current(true).then((summary) => {
      if (summary) {
        setUsageLimitsOpen(true);
      } else {
        setUsageLimitsOpen(false);
        onNotify?.('当前账号没有可用的 Codex 额度信息');
      }
    }).finally(() => setUsageLimitsRefreshing(false));
  }, [usageLimits, onNotify]);

  const refreshUsageLimits = useCallback(() => {
    setUsageLimitsRefreshing(true);
    void loadUsage.current(true).finally(() => setUsageLimitsRefreshing(false));
  }, []);

  const canHistory = Boolean(direct && cwd && caps.history && window.vibeMeet?.agentSessions?.history);
  const openHistory = useCallback(() => {
    if (canHistory) setHistoryOpen(true);
  }, [canHistory]);

  const runGoalCommand = useCallback(async (action: GoalCommandAction): Promise<boolean> => {
    if (!sessionId) return false;
    const goalApi = window.vibeMeet?.agentSessions?.goal;
    if (!goalApi) {
      onNotify?.('当前环境不支持 /goal 命令');
      return false;
    }
    setGoalBusy(true);
    try {
      const res = await goalApi({ id: sessionId, action });
      if (!res.ok) {
        onNotify?.(res.error);
        return false;
      }
      if (res.message) onNotify?.(res.message);
      if (action.type === 'set' || action.type === 'resume') scrollToEnd();
      return true;
    } finally {
      setGoalBusy(false);
    }
  }, [sessionId, onNotify, scrollToEnd]);

  const runFeedbackCommand = useCallback((reason?: string) => {
    if (!sessionId) return;
    const uploadApi = window.vibeMeet?.agentSessions?.uploadFeedback;
    if (!uploadApi) {
      onNotify?.('当前环境不支持 /feedback 命令');
      return;
    }
    setFeedbackState({ status: 'uploading' });
    void uploadApi({ id: sessionId, ...(reason ? { reason } : {}) }).then(
      (res) => {
        if (res.ok) setFeedbackState({ status: 'sent', feedbackId: res.feedbackId });
        else setFeedbackState({ status: 'failed', error: res.error });
      },
      (err: unknown) => {
        setFeedbackState({ status: 'failed', error: err instanceof Error ? err.message : String(err) });
      },
    );
  }, [sessionId, onNotify]);

  // Workstream role only while the host serves Workstreams (`workstreamsEnabled`); otherwise plain S2.
  const workstreamState = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const orchestratorOf = workstreamState.available && info?.sessionRole === 'orchestrator' ? info.workstreamId ?? null : null;
  const scopeWorkstreamId = workstreamState.available ? info?.workstreamId ?? null : null;
  useEffect(() => (scopeWorkstreamId ? workstreamClient.watchSpace(scopeWorkstreamId) : undefined), [scopeWorkstreamId]);
  // A nested /teamwork blueprint is confirmed in chat through the existing dock (actions stay gated by the host).
  const nestedSwarmId = orchestratorOf && !workstreamClient.spaceSnapshot(orchestratorOf)?.readOnly
    ? activeNestedSwarmId(workstreamClient.spaceSnapshot(orchestratorOf)?.swarms)
    : null;
  const runSwarmCommand = useCallback(async (mode: 'swarm' | 'teamwork', objective: string) => {
    if (!sessionId) return false;
    setBusy('swarm');
    try {
      // A Workstream Orchestrator mounts nested Swarms through its Workstream (zero-restart hot bind);
      // with Workstreams off the same conversation falls back to the plain S2 Swarm IPC.
      const workstreamId = orchestratorOf;
      const res = workstreamId
        ? await getWorkstreamTransport().startSwarm({ workstreamId, mode, objective })
        : await getSwarmTransport().start({ sessionId, mode, objective });
      if (!res.ok) {
        onNotify?.(res.error);
        return false;
      }
      openSwarmPanel(res.swarmId);
      onNotify?.(mode === 'teamwork' ? '已创建 /teamwork：先和协调者确认团队蓝图' : 'Swarm 已启动，右侧面板实时展示进展');
      scrollToEnd();
      return true;
    } finally {
      setBusy(null);
    }
  }, [sessionId, orchestratorOf, onNotify, scrollToEnd]);
  const canSwarm = caps.orchestration && Boolean(orchestratorOf ? window.vibeMeet?.workstream : window.vibeMeet?.swarm);
  const orchestratorSpace = orchestratorOf ? workstreamClient.spaceSnapshot(orchestratorOf) : null;
  const maintenanceBlock = orchestratorOf ? orchestratorMaintenanceBlock({
    running,
    readOnly: Boolean(orchestratorSpace?.readOnly),
    archived: orchestratorSpace?.workstreams.find((ws) => ws.id === orchestratorOf)?.status === 'archived',
    closed: info?.status === 'closed',
  }) : null;
  const runMaintenance = useCallback(async (mode: OrchestratorMaintenanceMode) => {
    if (!orchestratorOf) return;
    const error = await workstreamClient.rolloverOrchestrator(orchestratorOf, mode);
    onNotify?.(error ?? ORCHESTRATOR_MAINTENANCE_STARTED[mode]);
  }, [orchestratorOf, onNotify]);
  const contextMaintenance = useMemo(() => (orchestratorOf ? {
    disabledReason: maintenanceBlock,
    compactDisabledReason: orchestratorCompactBlock(caps),
    onCompact: () => void runMaintenance('compact'),
    onRollover: () => void runMaintenance('rollover'),
  } : undefined), [orchestratorOf, maintenanceBlock, caps, runMaintenance]);

  const slashControl = useMemo<ComposerSlashControl | undefined>(() => {
    if (!direct || !sessionId || !info || info.status === 'closed') return undefined;
    return {
      currentTitle: title,
      // A waiting `/clear` means the next message starts a new thread, so there is nothing to compact.
      hasTurns: !freshSessionArmed && hasThreadTurns,
      hasUsageLimits: caps.usageLimits && Boolean(window.vibeMeet?.agentSessions?.rateLimits),
      canHistory,
      // A title is kept here for every driver; only some also store it with the provider.
      canRename: Boolean(window.vibeMeet?.agentSessions?.rename),
      canCompact: caps.compact,
      canGoal: caps.goal,
      canFeedback: caps.feedback,
      canModel: caps.models,
      freshSessionArmed,
      goal: info.goal ?? null,
      goalBusy,
      usageLimitsOpen,
      usageLimitsRefreshing,
      feedback: feedbackState,
      onArmFreshSession: armFreshSession,
      onDisarmFreshSession: disarmFreshSession,
      onOpenUsageLimits: openUsageLimits,
      onRefreshUsageLimits: refreshUsageLimits,
      onCloseUsageLimits: closeUsageLimits,
      onOpenHistory: openHistory,
      onRename: rename,
      ...(canSwarm ? { onSwarmCommand: runSwarmCommand } : {}),
      onGoalCommand: runGoalCommand,
      onFeedbackCommand: runFeedbackCommand,
      onDismissFeedback: dismissFeedback,
    };
  }, [
    direct, sessionId, info, caps, canHistory, title, hasThreadTurns, freshSessionArmed, goalBusy,
    usageLimitsOpen, usageLimitsRefreshing, feedbackState, armFreshSession, disarmFreshSession,
    openUsageLimits, refreshUsageLimits, closeUsageLimits, openHistory, rename,
    canSwarm, runSwarmCommand, runGoalCommand, runFeedbackCommand, dismissFeedback,
  ]);

  const onModelChange = useStableCallback((model: CodexModelOption) => {
    setNextModel(model.id);
    const effort = nextEffort !== undefined ? nextEffort : info?.effort;
    if (!model.efforts.some((option) => option.value === effort)) setNextEffort(model.defaultEffort);
  });
  const toolbarModelId = nextModel ?? info?.model ?? null;
  const toolbarEffort = nextEffort !== undefined ? nextEffort : info?.effort ?? null;
  const toolbar = useMemo(() => (direct && sessionId && info && info.status !== 'closed' ? {
    sessionId,
    ...(cwd ? { cwd } : {}),
    provider: info.provider,
    sessionStatus: info.status,
    capabilities: caps,
    modelId: toolbarModelId,
    effort: toolbarEffort,
    onModelChange,
    onEffortChange: setNextEffort,
    onNotify,
  } : undefined), [direct, sessionId, info, cwd, caps, toolbarModelId, toolbarEffort, onModelChange, onNotify]);

  const { stageTone, stageLabel } = deriveSessionStageBadge({
    infoStatus: info?.status,
    remote: win.remote,
  });
  const stagePulsing = stageTone === 'working' || stageTone === 'starting';
  const stageDotRef = useOffscreenAnimationRef<HTMLElement>(stagePulsing);
  const startingShimmerRef = useOffscreenAnimationRef<HTMLSpanElement>(info?.status === 'starting');
  const emptyText = remote ? `远端 Worker · ${stageLabel}` : !info ? '这个会话已经结束。'
    : info.status === 'failed' && !resumable ? `会话无法启动：${info.error ?? '未知错误'}`
      : info.status === 'starting' ? '正在启动会话…' : '发一条消息开始。';

  return (
    <WorkstreamScopeContext.Provider value={scopeWorkstreamId}>
    <AgentSessionContext.Provider value={session}>
      <SessionDisclosureContext.Provider value={disclosures}>
        <SessionReplyRevealsContext.Provider value={replyReveals}>
      <div className="agent-session-view" data-running={running || undefined}>
        <header className="asv-header">
          <TerminalProfileIcon id={info?.provider ?? timeline?.cliId ?? win.localCliId ?? 'codex'} size={16} />
          <SessionTitle title={title} {...(direct && info && info.status !== 'closed' ? { onRename: rename } : {})} />
          {win.remote && <span className="asv-head-chip" title={win.remote.detail}>
            {win.remote.deviceName}
            {!win.remote.ended && win.remote.availability !== 'revoked' &&
              (' · ' + (win.remote.offline || win.remote.availability ? '等待重连' :
                win.remote.path ? remotePathLabels[win.remote.path] : '连接中'))}
          </span>}
          {!win.remote && (cwd || modelText) && (
            <span className="asv-head-meta">
              {cwd && <span className="asv-head-chip" title={cwd}><Folder size={12} /><span>{folderName(cwd)}</span></span>}
              {modelText && <span className="asv-head-chip is-model" title="模型 · 推理强度"><Cpu size={12} /><span>{modelText}</span></span>}
            </span>
          )}
          <span className="asv-spacer" />
          {stageLabel && (
            <span className={`asv-stage${stageTone ? ` is-${stageTone}` : ''}`}>
              <i ref={stageDotRef} className="asv-stage-dot" aria-hidden="true" />
              {stageLabel}
            </span>
          )}
          {direct && info && caps.terminalResume && !handoff && info.status !== 'closed' && window.vibeMeet?.agentSessions?.handoff && (
            <button
              type="button"
              className="asv-btn is-ghost"
              disabled={!canHandoff || busy === 'handoff'}
              title={canHandoff
                ? `暂停这里，在终端里用 ${DRIVER_LABELS[info.provider]} 自己的界面继续同一个会话`
                : !info.providerSessionId || !hasThreadTurns ? '发送第一条消息后才能在终端中继续' : '本轮结束后才能在终端中继续'}
              onClick={continueInTerminal}
            >
              <SquareTerminal size={13} /> {busy === 'handoff' ? '打开终端…' : '在终端中继续'}
            </button>
          )}
          {canHistory && (
            <button
              type="button"
              className={`asv-btn is-ghost${historyOpen ? ' is-pressed' : ''}`}
              aria-pressed={historyOpen}
              title="这个文件夹里以前的历史会话"
              onClick={() => setHistoryOpen((value) => !value)}
            >
              <History size={13} /> 历史
            </button>
          )}
          {alive && !(direct && resumable) && (
            <button type="button" className="asv-btn is-ghost is-quiet-danger" disabled={busy === 'stop'} onClick={stop}
              title={direct ? '结束这个会话' : '停止这个 Worker'}>
              <Square size={11} fill="currentColor" /> 停止
            </button>
          )}
        </header>

        <div className="asv-scroll" ref={scroll.scrollerRef} onScroll={scroll.onScroll} onClickCapture={scroll.onClickCapture}>
          <div className="asv-content" ref={scroll.contentRef} style={{ paddingBottom: composerInset }}>
            {loading && !timeline && <div className="asv-empty">{remote ? emptyText : '正在加载会话…'}</div>}
            {error && (
              <div className="asv-empty">
                {error}
                <button type="button" className="asv-btn" onClick={() => setReloadKey((k) => k + 1)}>重试</button>
              </div>
            )}
            {!loading && !error && !timeline?.turns.length && (
              info && canEdit && info.status !== 'starting'
                ? (
                  <SessionEmptyState
                    folder={cwd ? folderName(cwd) : null}
                    policy={policy}
                    onPick={editMessage}
                    {...(direct && !orchestratorOf && !info.swarmId && !handoff ? {
                      agentSwitch: <EmptySessionAgentSwitcher provider={info.provider} busy={switchingAgent} onSwitch={(agent) => void switchAgent(agent)} />,
                    } : {})}
                  />
                )
                : (
                  <div className="asv-empty">
                    {info?.status === 'starting' ? <span ref={startingShimmerRef} className="asv-shimmer">{emptyText}</span> : emptyText}
                  </div>
                )
            )}
            {timeline?.turns.length ? (
              <SessionTurnList
                turns={timeline.turns}
                scrollerRef={scroll.scrollerRef}
                anchoredTurnKey={scroll.anchoredTurnKey}
                anchoredMinHeight={scroll.anchoredMinHeight}
                stopping={busy === 'interrupt' || busy === 'stop'}
                latestResponseKey={latestResponseKey}
                following={scroll.following}
              />
            ) : null}
          </div>
        </div>

        {!scroll.following && (
          <button type="button" className="asv-to-bottom" style={{ bottom: composerInset - 4 }} onClick={scroll.scrollToEnd} aria-label="回到底部" title="回到底部">
            <ChevronDown size={16} strokeWidth={1.75} />
          </button>
        )}

        <div className="asv-dock" ref={dockRef}>
          {direct && sessionId && info?.swarmId && info.status !== 'closed' && (
            <SwarmSessionDock sessionId={sessionId} swarmId={info.swarmId} {...(onNotify ? { onNotify } : {})} />
          )}
          {direct && sessionId && orchestratorOf && nestedSwarmId && info?.status !== 'closed' && (
            <SwarmSessionDock sessionId={sessionId} swarmId={nestedSwarmId} {...(onNotify ? { onNotify } : {})} />
          )}
          {direct && orchestratorOf && info?.status !== 'closed' && (
            <WorkstreamAskUserCard workstreamId={orchestratorOf} {...(onNotify ? { onNotify } : {})} />
          )}
          {direct && handoff && (
            <div className="asv-handoff" role="status">
              <SquareTerminal size={14} aria-hidden="true" />
              <span>
                {handoffTerminalOpen
                  ? '这个会话正在终端里继续。退出终端里的 CLI 或关闭终端后，可以回到这里接着对话。'
                  : '终端已关闭，可以回到这里接着对话。'}
              </span>
              <button type="button" className="asv-btn" disabled={busy === 'reclaim'} onClick={reclaim}>
                {busy === 'reclaim' ? '收回中…' : '回到这里'}
              </button>
            </div>
          )}
          {direct && sessionId && <TidyUpLine target={{ kind: 'session', id: sessionId }} />}
          <SessionComposer
            // A retargeted tab gets a fresh composer that loads the new session's draft.
            key={draftKey}
            alive={alive}
            endedText={remote ? emptyText : undefined}
            running={running}
            sending={busy === 'send'}
            steering={steering}
            interruptLabel={remote ? '停止远端任务' : undefined}
            interrupting={busy === 'interrupt' || busy === 'stop'}
            approvals={approvals}
            readOnly={timeline?.readOnly}
            direct={direct}
            {...(queue ? { queue } : {})}
            {...(permissionControl ? { permission: permissionControl } : direct && policy ? { policy, onPolicyChange: setNextPolicy } : {})}
            {...(direct && info?.autoReviewDenial ? { autoReviewDenial: info.autoReviewDenial, onApproveAutoReviewDenial: approveAutoReviewDenial } : {})}
            {...(busy === 'permission' ? { controlsBusy: true } : {})}
            {...(direct ? {
              ...(caps.network ? { network, onNetworkChange: setNextNetwork } : {}),
              ...(handoff ? { endedText: '会话正在终端中继续，这里暂停发送' } : {}),
              resumable,
              directQuestions: info?.pendingQuestions ?? NO_QUESTIONS, onAnswer: answer,
            } : remote && alive ? {
              directQuestions: remote.view?.questions ?? NO_QUESTIONS, onAnswer: answer,
            } : {})}
            {...(toolbar ? { toolbar } : {})}
            {...(slashControl ? { slash: slashControl } : {})}
            usage={usage}
            contextUsage={info?.contextUsage ?? null}
            brainContext={info?.brainContext ?? null}
            {...(contextMaintenance ? { contextMaintenance } : {})}
            usageLimits={showsUsageLimits ? usageLimits : null}
            draftKey={draftKey}
            onSend={send}
            {...(steer ? { onSteer: steer } : {})}
            onInterrupt={interrupt}
            handleRef={composerRef}
          />
        </div>
        {historyOpen && direct && cwd && (
          <SessionHistoryPanel cwd={cwd} onClose={closeHistory} onOpened={closeHistory} {...(onNotify ? { onNotify } : {})} />
        )}
      </div>
        </SessionReplyRevealsContext.Provider>
      </SessionDisclosureContext.Provider>
    </AgentSessionContext.Provider>
    </WorkstreamScopeContext.Provider>
  );
}
