import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { memoryToolUse } from '../lib/session-work-log-model';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './ui';
import { ChevronDown, Folder, History, MoreHorizontal, Square, SquareTerminal } from 'lucide-react';
import { useOffscreenAnimationRef } from '../hooks/useOffscreenAnimationRef';
import { useTimelineHistory } from '../hooks/useTimelineHistory';
import { useTimelineScroll } from '../hooks/useTimelineScroll';
import { useWorkerTimeline } from '../hooks/useWorkerTimeline';
import { useShallowStableArray, useStableCallback } from '../hooks/useStableValue';
import { agentSessionClient, codexCatalogClient, isStandaloneSession, usageLimitsClient } from '../lib/agent-session-client';
import { getDocumentActivity, subscribeDocumentActivity } from '../lib/document-activity';
import { DRIVER_LABELS, sessionCapabilities } from '../lib/session-capabilities';
import { summarizeUsage, type UsageSummary } from '../lib/usage-limits';
import type { GoalCommandAction } from '../lib/composer-slash-commands';
import { effortLabel } from '../lib/composer-tokens';
import { useWorkstreamAgentModels } from '../hooks/useWorkstreamAgentModels';
import { composerDrafts } from '../lib/composer-drafts';
import { TidyUpLine } from './agent-session/TidyUpLine';
import { SalvageLine } from './agent-session/SalvageLine';
import { ObjectiveLine } from './agent-session/ObjectiveLine';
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
  activePlan,
  activeTimelineTurn,
  currentThreadHasTurns,
  deriveSessionStageBadge,
  pendingApprovals,
  totalTokenUsage,
} from '../lib/worker-timeline-model';
import type {
  AgentPermissionState,
  AgentSessionInfo,
  AgentSessionPolicy,
  AgentTurnAttachment,
  CodexModelOption,
  WebImageDraft,
} from '../types';
import type { FeedbackBannerState } from './agent-session/ComposerBanners';
import { SessionComposer, type ComposerHandle, type ComposerSlashControl } from './agent-session/SessionComposer';
import type { ComposerPermissionControl } from './agent-session/ComposerPolicyPicker';
import { SessionTitle } from './agent-session/SessionTitle';
import { ConversationBackdrop } from './agent-session/ConversationBackdrop';
import { SessionEmptyState } from './agent-session/SessionEmptyState';
import { EmptySessionAgentSwitcher } from './launcher/EmptySessionAgentSwitcher';
import { composerFocusRequests, launchReadyTerminal } from '../lib/launch-actions';
import { launcherCatalog, resolveLaunchPermission, type LauncherAgent } from '../lib/launcher-catalog';
import {
  permissionStateFrom, samePermissionState, sessionPermissionState, sessionPermissionSupport, toLegacySessionPolicy,
} from '../lib/agent-permissions';
import { agentPermissionsClient } from '../lib/agent-permissions-client';

const LazySessionHistoryPanel = lazy(() =>
  import('./agent-session/SessionHistoryPanel').then((m) => ({ default: m.SessionHistoryPanel })),
);
import { SessionTurnList } from './agent-session/SessionTurnList';
import { TimelineHistoryContext, TimelineOlderSlot } from './agent-session/timeline-history';
import { AgentSessionContext } from './agent-session/session-context';

import { useCanvasEnabled, useWidgetsEnabled, widgetsApi } from '../lib/widget-client';
import { CanvasLayout } from './widgets/CanvasLayout';
const LazyWidgetDialog = lazy(() =>
  import('./widgets/WidgetDialog').then((m) => ({ default: m.WidgetDialog })),
);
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

export function AgentSessionView({
  win,
  onNotify,
  hidden = false,
  interactive = !hidden,
}: {
  win: StageWindow;
  onNotify?: (message: string) => void;
  /** Retained by the workspace stage but not shown (another tab is active). */
  hidden?: boolean;
  /** Shown and not covered by an overlay: only then does it take voice input or a focus request. */
  interactive?: boolean;
}) {
  const [reloadKey, setReloadKey] = useState(0);
  const { timeline: liveTimeline, loading, error } = useWorkerTimeline(win.workerId, reloadKey, hidden);
  // A direct session belongs to the person at the keyboard, not a sub-agent or Swarm member.
  const direct = isStandaloneSession(win.workerId);
  const subscribeSession = useCallback((listener: () => void) =>
    !hidden && direct && win.workerId ? agentSessionClient.subscribeSession(win.workerId, listener) : () => {},
  [hidden, direct, win.workerId]);
  const info = useSyncExternalStore(
    subscribeSession,
    () => (direct && win.workerId ? agentSessionClient.getSession(win.workerId) : undefined),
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
  const processAlive = liveTimeline?.alive === true;
  const starting = !handoff && info?.status === 'starting';
  const failedStart = !handoff && info?.status === 'failed' && !processAlive && !info.providerSessionId;
  const hasQueued = Boolean(info?.queued?.length);
  const resumable = !handoff && Boolean(info?.providerSessionId) && !processAlive && (info?.status === 'suspended' || info?.status === 'failed');
  const title = info?.title || win.title;
  const usageTotals = totalTokenUsage(liveTimeline);
  // Value-stable: a streaming patch without new token counts must not re-render the composer.
  const usage = useMemo(
    () => usageTotals,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [usageTotals?.input, usageTotals?.output, usageTotals?.total],
  );
  const activeTurn = activeTimelineTurn(liveTimeline);
  const running = Boolean(activeTurn);
  const alive = info?.status === 'idle' || info?.status === 'running' || starting || (info?.status === 'failed' && processAlive) || resumable || failedStart;
  const cwd = info?.cwd ?? win.cwd ?? null;
  const approvals = useShallowStableArray(useMemo(() => pendingApprovals(liveTimeline), [liveTimeline]));
  const plan = useMemo(() => activePlan(liveTimeline), [liveTimeline]);
  const appearance = useSyncExternalStore(terminalSessionStore.subscribeAppearance, terminalSessionStore.getAppearance);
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
  const scroll = useTimelineScroll({
    lastTurnKey: liveTimeline?.turns.at(-1)?.key ?? null,
    composerInset,
    hidden,
    sessionKey: win.workerId ?? win.id,
  });
  const { scrollToEnd } = scroll;
  useLayoutEffect(() => (!hidden || !scroll.following) && win.workerId
    ? timelineSnapshotStore.holdAnchor(win.workerId) : undefined, [hidden, scroll.following, win.workerId]);
  // Following tabs can rebuild the transcript from the live window. Keep the
  // composer mounted and preserve the DOM of readers scrolled back into history.
  const history = useTimelineHistory(hidden && scroll.following ? null : liveTimeline, scroll.scrollerRef);
  const { timeline } = history;

  const [replyIndex] = useState(createReplyIndex);
  const { rowKeys, loadedIds, latestResponseKey } = useMemo(
    () => replyIndex(timeline?.turns), [replyIndex, timeline?.turns],
  );
  const replyReveals = useSessionReplyReveals(rowKeys, loadedIds, !loading && timeline !== null);

  const sendMessage = useStableCallback((text: string) => send(text));
  const session = useMemo(() => ({
    cwd, appearance, onNotify, fileLinkExistence, hidden,
    scrollElementToTop: scroll.scrollElementToTop,
    ...(sessionId ? {
      sessionId,
      resolveApproval: async (requestId: string, allow: boolean, reason?: string) =>
        (await window.vibeMeet?.agentSessions?.respond({ id: sessionId, requestId, allow, ...(reason ? { reason } : {}) }))
          ?? { ok: false, error: '会话接口不可用' },
    } : {}),
    ...(canEdit ? { editMessage, sendMessage } : {}),
  }), [cwd, appearance, onNotify, fileLinkExistence, hidden, scroll.scrollElementToTop, sessionId, canEdit, editMessage, sendMessage]);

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

  const [switchingAgent, setSwitchingAgent] = useState(false);
  const send = useStableCallback(async (text: string, attachments: AgentTurnAttachment[] = [], options?: { freshContext?: boolean; webImages?: WebImageDraft[] }) => {
    if (switchingAgent) return false;
    if (sessionId) {
      const sessions = window.vibeMeet?.agentSessions;
      if (!sessions) return false;
      // Through the queue, a message written during a turn goes out after it, in order.
      const deliver = sessions.enqueue ?? sessions.send;
      if (options?.webImages?.length && !sessions.enqueue) return false;
      const ok = await run('send', () => deliver({
        id: sessionId, text,
        ...(options?.webImages?.length ? { webImages: options.webImages } : {}),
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
    if (sessionId) {
      void run('stop', async () => window.vibeMeet?.agentSessions?.close({ id: sessionId }));
    }
  };

  const retryStart = useStableCallback(() => {
    if (!sessionId) return;
    void run('retry', async () => window.vibeMeet?.agentSessions?.resumeQueue?.({ id: sessionId }));
  });

  const answer = useStableCallback(async (requestId: string, answers: Record<string, string[]> | null) => {
    if (!sessionId) return false;
    return run('answer', async () => window.vibeMeet?.agentSessions?.answer({ id: sessionId, requestId, answers }));
  });

  const interrupt = useStableCallback(() => {
    if (sessionId) {
      void run('interrupt', async () => window.vibeMeet?.agentSessions?.interrupt({ id: sessionId }));
    }
  });

  // The terminal pane writes the conversation from here on; this view sends nothing until it is taken back.
  const hasThreadTurns = currentThreadHasTurns(timeline?.turns ?? []);
  const memoryUse = useMemo(() => memoryToolUse((timeline?.turns ?? []).flatMap((turn) => turn.items)), [timeline?.turns]);
  const canHandoff = Boolean(
    direct && info && caps.terminalResume && !handoff && info.providerSessionId && hasThreadTurns &&
      !running && approvals.length === 0 && !info.pendingQuestions.length && (info.status === 'idle' || (info.status === 'failed' && processAlive) || resumable),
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
  // Only a folder change keeps the same driver and its pending composer choices.
  const folderSwitchId = useRef<string | null>(null);
  const switchAgent = useStableCallback(async (agent: LauncherAgent | null, folder?: { path: string; select: (path: string) => void }) => {
    const oldId = win.workerId;
    const driverId = agent ? agent.driverId : info?.provider;
    if (!driverId || !oldId || !info || switchingAgent || busy || running || timeline?.turns.length || hasQueued || hidden) return;
    const label = DRIVER_LABELS[driverId];
    const stillEmpty = (session: AgentSessionInfo | undefined) =>
      session !== undefined && (session.status === 'starting' || session.status === 'idle' || session.status === 'failed') && !session.queued?.length;
    const stillHere = () => stageWindowStore.getSnapshot().windows.some((w) => w.id === win.id && w.workerId === oldId)
      && stillEmpty(agentSessionClient.getSession(oldId));
    setSwitchingAgent(true);
    try {
      const records = await widgetsApi()?.list({ sessionId: oldId });
      if (records && (!records.ok || records.value.some((r) => r.pinned))) {
        onNotify?.('请保留原会话并新建对话，或先导出并取消固定画布');
        return;
      }
      const catalog = await launcherCatalog.ready();
      const capabilities = agent?.capabilities ?? catalog.drivers.find((driver) => driver.id === driverId)?.capabilities;
      const settings = await agentPermissionsClient.ready();
      // A pick the person made here carries over; otherwise the new agent starts on its own default.
      const current = nextPolicy
        ? permissionStateFrom({ policy: nextPolicy })
        : sessionPermissionState(info);
      const ownDefault = resolveLaunchPermission(info.provider, info.capabilities, settings).permission;
      const carried = samePermissionState(current, ownDefault) ? null : current;
      const launch = resolveLaunchPermission(driverId, capabilities, settings, carried);
      const res = await agentSessionClient.create({
        cwd: folder?.path ?? info.cwd, provider: driverId, policy: launch.policy, permission: launch.permission,
      });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      if (!stillHere()) {
        void window.vibeMeet?.agentSessions?.close({ id: res.session.id });
        return;
      }
      // Saved attachments live in the old session's own folder, which the host refuses for the new
      // one, so only the text moves over.
      const draft = composerDrafts.get(oldId);
      draft.attachments.forEach((item) => item.previewUrl && URL.revokeObjectURL(item.previewUrl));
      composerDrafts.set(res.session.id, { text: draft.text, attachments: [], freshContext: false });
      composerDrafts.set(oldId, { text: '', attachments: [], freshContext: false });
      if (draft.attachments.length) onNotify?.(`已切换到 ${folder ? folderName(res.session.cwd) : label}，草稿里的 ${draft.attachments.length} 个附件需要重新添加`);
      const defaultTitle = win.title === `${DRIVER_LABELS[info.provider]} 会话`;
      if (folder) folderSwitchId.current = res.session.id;
      stageWindowStore.retargetAgentSession(win.id, {
        workerId: res.session.id,
        localCliId: driverId,
        cwd: res.session.cwd,
        ...(defaultTitle ? { title: `${label} 会话` } : {}),
      });
      if (folder && stageWindowStore.getSnapshot().activeWindowId === win.id) folder.select(res.session.cwd);
      composerFocusRequests.request(res.session.id);
      void window.vibeMeet?.agentSessions?.close({ id: oldId });
      timelineSnapshotStore.forget(oldId);
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : String(error));
    } finally {
      setSwitchingAgent(false);
    }
  });
  const openTerminal = async (agent: LauncherAgent) => {
    if (!cwd || busy || switchingAgent) return;
    setSwitchingAgent(true);
    try {
      await launchReadyTerminal(agent, cwd);
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : String(error));
    } finally {
      setSwitchingAgent(false);
    }
  };
  const [usageLimitsOpen, setUsageLimitsOpen] = useState(false);
  const [usageLimitsRefreshing, setUsageLimitsRefreshing] = useState(false);
  const [feedbackState, setFeedbackState] = useState<FeedbackBannerState | null>(null);
  const [goalBusy, setGoalBusy] = useState(false);
  useEffect(() => {
    // Another session's own waiting `/clear` (if any) comes back from the draft store.
    setFreshSessionArmedState(Boolean(composerDrafts.get(draftKey).freshContext));
    // Pending overrides belong to the previous session's driver (a tab can be retargeted in place).
    setNextPolicy(null);
    if (folderSwitchId.current !== sessionId) {
      setNextNetwork(null);
      setNextModel(null);
      setNextEffort(undefined);
    }
    folderSwitchId.current = null;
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
      take: async (messageId: string, discard: boolean, webBudget: number) => {
        const res = await unqueue({ id: sessionId, messageId, discard, webBudget });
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
  const [widgetsOpen, setWidgetsOpen] = useState(false);
  const widgetsEnabled = useWidgetsEnabled();
  const canvasEnabled = useCanvasEnabled();
  const openWidgets = useCallback(() => setWidgetsOpen(true), []);
  const closeWidgets = useCallback(() => setWidgetsOpen(false), []);

  // The header names the model the way the composer's picker does, once the catalog is loaded.
  const headerModelId = info?.model ?? null;
  const [modelName, setModelName] = useState<string | null>(null);
  useEffect(() => {
    setModelName(null);
    if (hidden || !direct || !headerModelId || !sessionId) return;
    let live = true;
    codexCatalogClient.sessionModels(sessionId, info?.provider).then((models) => {
      const match = models.find((entry) => entry.id === headerModelId || entry.model === headerModelId);
      if (live && match) setModelName(match.displayName);
    }, () => {});
    return () => { live = false; };
  }, [hidden, direct, headerModelId, sessionId, info?.provider, info?.status]);
  const modelText = headerModelId
    ? `${modelName ?? headerModelId}${direct && info?.effort ? ` · ${effortLabel(info.effort)}` : ''}`
    : null;

  // Account usage is the person's own Codex quota, so only direct sessions show it.
  const [usageLimits, setUsageLimits] = useState<UsageSummary | null>(null);
  const loadUsage = useRef<(force: boolean) => Promise<UsageSummary | null>>(async () => null);
  const showsUsageLimits = direct && caps.usageLimits;
  useEffect(() => {
    if (hidden || !showsUsageLimits) return;
    let live = true;
    loadUsage.current = async (force) => {
      const limits = await usageLimitsClient.read(force);
      const summary = summarizeUsage(limits, Date.now());
      if (live) setUsageLimits(summary);
      return summary;
    };
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const startTimer = () => {
      if (timer === null && getDocumentActivity().visible) {
        timer = setInterval(() => void loadUsage.current(false), 60_000);
      }
    };
    if (getDocumentActivity().visible) {
      void loadUsage.current(false);
      startTimer();
    }
    let lastVisible = getDocumentActivity().visible;
    const offActivity = subscribeDocumentActivity(() => {
      const visible = getDocumentActivity().visible;
      if (visible === lastVisible) return;
      lastVisible = visible;
      if (visible) {
        void loadUsage.current(false);
        startTimer();
      } else {
        stopTimer();
      }
    });
    return () => {
      live = false;
      offActivity();
      stopTimer();
      loadUsage.current = async () => null;
    };
  }, [hidden, showsUsageLimits]);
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

  // Session ownership does not depend on snapshot availability.
  const orchestratorOf = info?.sessionRole === 'orchestrator' ? info.workstreamId ?? null : null;
  const infoWorkstreamId = info?.workstreamId ?? null;
  const subscribeSpace = useCallback((listener: () => void) =>
    hidden || !infoWorkstreamId ? () => {} : workstreamClient.subscribeSpace(infoWorkstreamId, listener),
  [hidden, infoWorkstreamId]);
  const available = useSyncExternalStore(subscribeSpace, () => workstreamClient.getSnapshot().available);
  const orchestratorSpace = useSyncExternalStore(subscribeSpace, () => workstreamClient.spaceSnapshot(orchestratorOf));
  const scopeWorkstreamId = available ? info?.workstreamId ?? null : null;
  useEffect(() => (!hidden && scopeWorkstreamId ? workstreamClient.watchSpace(scopeWorkstreamId) : undefined), [hidden, scopeWorkstreamId]);
  // A nested /teamwork blueprint is confirmed in chat through the existing dock (actions stay gated by the host).
  const nestedSwarmId = orchestratorOf && !orchestratorSpace?.readOnly
    ? activeNestedSwarmId(orchestratorSpace?.swarms)
    : null;
  const runSwarmCommand = useCallback(async (mode: 'swarm' | 'teamwork', objective: string) => {
    if (!sessionId) return false;
    setBusy('swarm');
    try {
      // A Workstream Orchestrator mounts nested Swarms through its Workstream (zero-restart hot bind);
      // plain (non-Orchestrator) conversations start a standalone Swarm via SwarmTransport.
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
      ...(widgetsEnabled ? { onOpenWidgets: openWidgets, orchestratorOf } : {}),
      onRename: rename,
      ...(canSwarm ? { onSwarmCommand: runSwarmCommand } : {}),
      onGoalCommand: runGoalCommand,
      onFeedbackCommand: runFeedbackCommand,
      onDismissFeedback: dismissFeedback,
    };
  }, [
    direct, sessionId, info, orchestratorOf, caps, canHistory, title, hasThreadTurns, freshSessionArmed, goalBusy,
    usageLimitsOpen, usageLimitsRefreshing, feedbackState, armFreshSession, disarmFreshSession,
    openUsageLimits, refreshUsageLimits, closeUsageLimits, openHistory, openWidgets, widgetsEnabled, rename,
    canSwarm, runSwarmCommand, runGoalCommand, runFeedbackCommand, dismissFeedback,
  ]);

  // An Orchestrator's model is its Workstream's coordinator setting, so a pick here is saved there. The pick also
  // stays on the next message until the save is confirmed, in case the person sends before that.
  const coordinatorModels = useWorkstreamAgentModels(hidden ? null : orchestratorOf);
  const coordinatorSetting = coordinatorModels.view?.effective.coordinator.setting;
  const coordinatorChoice = coordinatorSetting && coordinatorSetting.cliId === info?.provider ? coordinatorSetting : null;
  const toolbarModelId = nextModel ?? coordinatorChoice?.model ?? info?.model ?? null;
  const toolbarEffort = nextEffort !== undefined ? nextEffort : coordinatorChoice?.effort ?? info?.effort ?? null;
  const pickSeq = useRef(0);
  const pickModel = useStableCallback(async (model: string | null, effort: string | null) => {
    setNextModel(model);
    setNextEffort(effort);
    if (!orchestratorOf || !info) return;
    const seq = ++pickSeq.current;
    const error = await coordinatorModels.save('coordinator', { cliId: info.provider, model, effort, mode: 'fixed' });
    if (seq !== pickSeq.current) return;
    setNextModel(null);
    setNextEffort(undefined);
    if (error) onNotify?.(`协调者的模型没有保存：${error}`);
  });
  const onModelChange = useStableCallback((model: CodexModelOption) => {
    const supported = model.efforts.some((option) => option.value === toolbarEffort);
    void pickModel(model.id, supported ? toolbarEffort : model.defaultEffort);
  });
  const onEffortChange = useStableCallback((effort: string) => void pickModel(nextModel ?? (orchestratorOf ? toolbarModelId : null), effort));
  const toolbar = useMemo(() => (direct && sessionId && info && info.status !== 'closed' ? {
    sessionId,
    ...(cwd ? { cwd } : {}),
    provider: info.provider,
    sessionStatus: info.status,
    capabilities: caps,
    modelId: toolbarModelId,
    effort: toolbarEffort,
    onModelChange,
    onEffortChange,
    onNotify,
  } : undefined), [direct, sessionId, info, cwd, caps, toolbarModelId, toolbarEffort, onModelChange, onEffortChange, onNotify]);

  const { stageTone, stageLabel } = deriveSessionStageBadge({
    direct,
    infoStatus: info?.status,
    hasOpenApproval: approvals.length > 0,
    hasTimeline: Boolean(timeline),
    alive,
  });
  const stagePulsing = !stageTone && (info?.status === 'running' || info?.status === 'starting');
  const stageDotRef = useOffscreenAnimationRef<HTMLElement>(stagePulsing);
  const startingShimmerRef = useOffscreenAnimationRef<HTMLSpanElement>(info?.status === 'starting');
  const emptyText = !info ? '这个会话已经结束。'
    : info.status === 'failed' && !resumable && !processAlive ? `会话无法启动：${info.error ?? '未知错误'}`
      : info.status === 'starting' ? '正在启动会话…' : '发一条消息开始。';

  const showHandoff = Boolean(direct && info && caps.terminalResume && !handoff && info.status !== 'closed' && window.vibeMeet?.agentSessions?.handoff);
  const startingChat = !hidden && !loading && !error && !timeline?.turns.length && direct && canEdit
    && info && !failedStart && !hasQueued && !orchestratorOf && !info.swarmId && !handoff && !running;
  const showStop = alive && !(direct && (resumable || failedStart));
  return (
    <WorkstreamScopeContext.Provider value={scopeWorkstreamId}>
    <AgentSessionContext.Provider value={session}>
      <SessionDisclosureContext.Provider value={disclosures}>
        <SessionReplyRevealsContext.Provider value={replyReveals}>
        <TimelineHistoryContext.Provider value={history.controls}>
      <CanvasLayout sessionId={direct && canvasEnabled && sessionId ? sessionId : null} hidden={!!hidden} info={info}>
      <div className="agent-session-view" data-new-chat={startingChat || undefined} data-running={running || undefined}>
        {startingChat && <ConversationBackdrop />}
        <header className="asv-header">
          {cwd && (
            <>
              <span className="asv-head-chip" title={cwd}><Folder size={13} /><span>{folderName(cwd)}</span></span>
              <span className="asv-head-sep" aria-hidden="true">/</span>
            </>
          )}
          <TerminalProfileIcon id={info?.provider ?? timeline?.cliId ?? win.localCliId ?? 'codex'} size={14} />
          <SessionTitle title={title} {...(direct && info && info.status !== 'closed' ? { onRename: rename } : {})} />
          {(showHandoff || canHistory || showStop) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="asv-head-more" aria-label="会话操作">
                  <MoreHorizontal size={15} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="asv-head-menu">
                {showHandoff && info && (
                  <DropdownMenuItem disabled={!canHandoff || busy === 'handoff'} onSelect={continueInTerminal}>
                    <SquareTerminal size={14} />
                    <span className="asv-head-menu-text">
                      <span>{busy === 'handoff' ? '打开终端…' : '在终端中继续'}</span>
                      <small>
                        {canHandoff
                          ? `暂停这里，改用 ${DRIVER_LABELS[info.provider]} 自己的界面继续`
                          : !info.providerSessionId || !hasThreadTurns ? '发送第一条消息后可用' : '本轮结束后可用'}
                      </small>
                    </span>
                  </DropdownMenuItem>
                )}
                {canHistory && (
                  <DropdownMenuItem onSelect={() => setHistoryOpen((value) => !value)}>
                    <History size={14} />
                    <span className="asv-head-menu-text">
                      <span>{historyOpen ? '关闭历史会话' : '历史会话'}</span>
                      <small>这个文件夹里以前的会话</small>
                    </span>
                  </DropdownMenuItem>
                )}
                {showStop && (
                  <>
                    {(showHandoff || canHistory) && <DropdownMenuSeparator />}
                    <DropdownMenuItem disabled={busy === 'stop'} onSelect={stop}>
                      <Square size={12} fill="currentColor" />
                      {direct ? '结束这个会话' : '停止这个 Worker'}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <span className="asv-spacer" />
          {modelText && <span className="asv-head-chip is-model" title="模型 · 推理强度"><span>{modelText}</span></span>}
          {stageLabel && (
            <span className={`asv-stage${stageTone ? ` is-${stageTone}` : info?.status === 'running' ? ' is-working' : info?.status === 'starting' ? ' is-starting' : info?.status === 'failed' ? ' is-failed' : ''}`}>
              <i ref={stageDotRef} className="asv-stage-dot" aria-hidden="true" />
              {stageLabel}
            </span>
          )}
        </header>

        <div
          className="asv-scroll"
          ref={scroll.scrollerRef}
          data-scroll-follow-end={scroll.following ? 'true' : undefined}
          onScroll={scroll.onScroll}
          onClickCapture={scroll.onClickCapture}
        >
          <div className="asv-content" ref={scroll.contentRef} style={{ paddingBottom: composerInset }}>
            {loading && !timeline && <div className="asv-empty">正在加载会话…</div>}
            {error && (
              <div className="asv-empty">
                {error}
                <button type="button" className="asv-btn" onClick={() => setReloadKey((k) => k + 1)}>重试</button>
              </div>
            )}
            {!hidden && !loading && !error && !timeline?.turns.length && !startingChat && (
              failedStart
                ? (
                  <div className="asv-empty" role="alert">
                    <span>{emptyText}</span>
                    <button type="button" className="asv-btn is-primary" disabled={busy === 'retry'} onClick={retryStart}>
                      {busy === 'retry' ? '正在重试…' : '重试启动'}
                    </button>
                  </div>
                )
                : info && canEdit && !starting
                  ? (
                    <SessionEmptyState
                      folder={cwd ? folderName(cwd) : null}
                      policy={policy}
                      onPick={editMessage}
                    />
                  )
                  : (
                    <div className="asv-empty">
                      {info?.status === 'starting' ? <span ref={startingShimmerRef} className="asv-shimmer">{emptyText}</span> : emptyText}
                    </div>
                  )
            )}
            {timeline?.turns.length ? (
              <TimelineOlderSlot
                more={Boolean(timeline.olderHistory && history.controls)}
                exhausted={history.exhausted}
                loading={history.olderLoading}
                error={history.olderError}
                onLoad={history.loadOlder}
              />
            ) : null}
            {timeline?.turns.length ? (
              <SessionTurnList
                turns={timeline.turns}
                scrollerRef={scroll.scrollerRef}
                anchoredTurnKey={scroll.anchoredTurnKey}
                anchoredMinHeight={scroll.anchoredMinHeight}
                stopping={busy === 'interrupt'}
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

        {sessionId && widgetsEnabled && widgetsOpen && (
          <Suspense fallback={null}>
            <LazyWidgetDialog sessionId={sessionId} onClose={closeWidgets} />
          </Suspense>
        )}

        <div className="asv-dock" ref={dockRef}>
          {!hidden && direct && sessionId && info?.swarmId && info.status !== 'closed' && (
            <SwarmSessionDock sessionId={sessionId} swarmId={info.swarmId} {...(onNotify ? { onNotify } : {})} />
          )}
          {!hidden && direct && sessionId && orchestratorOf && nestedSwarmId && info?.status !== 'closed' && (
            <SwarmSessionDock sessionId={sessionId} swarmId={nestedSwarmId} {...(onNotify ? { onNotify } : {})} />
          )}
          {!hidden && direct && orchestratorOf && info?.status !== 'closed' && (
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
          {direct && info?.storageError && info.status !== 'closed' && (
            <div className="asv-storage-error" role="alert">
              会话记录暂时无法保存（{info.storageError.message}），正在重试；恢复前不会发送新消息。
            </div>
          )}
          {direct && sessionId && <TidyUpLine target={{ kind: 'session', id: sessionId }} />}
          {direct && sessionId && <SalvageLine target={{ kind: 'session', id: sessionId }} />}
          {!hidden && direct && orchestratorOf && info?.status !== 'closed' && (
            <ObjectiveLine
              key={orchestratorOf}
              workstreamId={orchestratorOf}
              locked={Boolean(orchestratorSpace?.readOnly) || orchestratorSpace?.workstreams.find((ws) => ws.id === orchestratorOf)?.status === 'archived'}
              {...(onNotify ? { onNotify } : {})}
            />
          )}
          {startingChat && <h2 className="asv-new-title"><TerminalProfileIcon id={info.provider} size={36} />今天想做点什么？</h2>}
          <SessionComposer
            // A retargeted tab gets a fresh composer that loads the new session's draft.
            key={draftKey}
            newChat={Boolean(startingChat)}
            alive={alive}
            running={running}
            sending={switchingAgent || busy === 'send'}
            steering={steering}
            interrupting={busy === 'interrupt'}
            approvals={approvals}
            plan={plan}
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
            } : {})}
            {...(toolbar ? { toolbar } : {})}
            {...(slashControl ? { slash: slashControl } : {})}
            usage={usage}
            contextUsage={info?.contextUsage ?? null}
            brainContext={info?.brainContext ?? null}
            memoryUse={memoryUse}
            {...(contextMaintenance ? { contextMaintenance } : {})}
            usageLimits={showsUsageLimits ? usageLimits : null}
            draftKey={draftKey}
            onSend={send}
            {...(steer ? { onSteer: steer } : {})}
            onInterrupt={interrupt}
            handleRef={composerRef}
          />
          {startingChat && (
            <EmptySessionAgentSwitcher
              provider={info.provider}
              cwd={info.cwd}
              busy={switchingAgent || Boolean(busy)}
              onSwitch={(agent) => void switchAgent(agent)}
              onTerminal={(agent) => void openTerminal(agent)}
              onFolder={(path, select) => void switchAgent(null, { path, select })}
            />
          )}
        </div>
        {historyOpen && direct && cwd && (
          <Suspense fallback={null}>
            <LazySessionHistoryPanel cwd={cwd} provider={info?.provider ?? 'codex'} onClose={closeHistory} onOpened={closeHistory} {...(onNotify ? { onNotify } : {})} />
          </Suspense>
        )}
      </div>
        </CanvasLayout>
        </TimelineHistoryContext.Provider>
        </SessionReplyRevealsContext.Provider>
      </SessionDisclosureContext.Provider>
    </AgentSessionContext.Provider>
    </WorkstreamScopeContext.Provider>
  );
}
