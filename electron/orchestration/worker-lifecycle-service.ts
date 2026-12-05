import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isProcessTreeAlive } from '../agent-drivers/process-tree.js';
import { runGitCommand } from '../git/git-exec.js';
import { driverCapabilities } from '../agent-drivers/driver-capabilities.js';
import type { AgentPaneStatus, AgentStatusStore } from '../agent/agent-status-store.js';
import type { TerminalReadResult, TerminalRuntimeTracker } from '../terminal-runtime-tracker.js';
import type {
  AgentGoalStatus,
  AgentSessionDriver,
  AgentSessionEvents,
  AgentSessionPolicy,
  AgentTurnResult,
} from './agent-session-driver.js';
import { AGENT_SESSION_ID } from './agent-session-manager.js';
import {
  HEADLESS_DRIVER_LABELS,
  HEADLESS_WORKER_ID,
  headlessWorkerControlsError,
  headlessResumeError,
  headlessWorkerDriver,
  headlessWorkerSupportError,
  headlessWorkerSupports,
  isHeadlessWorkerDriver,
  type HeadlessWorkerDriver,
} from './headless-workers.js';
import type { WorkerNativeQuestionManager } from './worker-native-questions.js';
import type { OrchestrationBoardService } from './board-service.js';
import type { OrchestrationDelegationService } from './delegation-service.js';
import type { OrchestrationIntegrationService } from './integration-service.js';
import type { OrchestrationReviewService } from './review-service.js';
import { WorkerTimeline, type WorkerTimelineTurnStatus } from './worker-timeline.js';
import type { RuntimeMessageWaiters } from './mailbox-waiters.js';
import { ACTIVE_DISPATCH_STATUSES } from './orchestration-lifecycle-graph.js';
import { exposeMessage } from './orchestration-messaging.js';
import type { OrchestrationStore } from './orchestration-store.js';
import {
  OrchestrationError,
  type OrchestrationDispatchRecord,
  type OrchestrationDispatchStage,
  type OrchestrationMessagePriority,
  type OrchestrationMessageRecord,
  type OrchestrationMessageType,
  type OrchestrationRunRecord,
  type OrchestrationTaskContext,
  type OrchestrationTaskKind,
  type OrchestrationTaskRecord,
  type OrchestrationReconciliationVerdict,
} from './orchestration-types.js';
import { formatBoardPostForAgent, boardLookupCommands } from './board-protocol.js';
import { PermissionApprovalManager } from './permission-approvals.js';
import type { BuildDispatchPreambleInput } from './worker-dispatch-preamble.js';
import { mergeTaskContext, normalizeTaskContext } from './worker-brief-context.js';
import { normalizeWorkerCliId, resolveWorkerLaunchConfig, WORKER_LAUNCH_OPTION_CATALOG } from './worker-launch-catalog.js';
import { WorkerTurnStopMonitor } from './worker-turn-stops.js';
import {
  atReviewRoundLimit,
  buildAdversarialReviewTask,
  buildRunAdversarialReviewTask,
  MAX_ADVERSARIAL_REVIEW_ROUNDS,
  reviewRoundLimitFor,
  salvageHandoffUsed,
} from './adversarial-review.js';
import { curateHandoffTimeline } from './handoff-timeline-digest.js';
import { redactVerificationOutput } from './verification-runner.js';
import {
  captureWorkerSnapshotOid,
  createDetachedReviewWorktree,
  inspectCommitRangeDiff,
  inspectWorkerDiff,
  isSameGitRepo,
  resolveBranchRefOid,
  resolveMainRepoRoot,
  resolveTargetSymbolicRef,
} from './worker-git-integration.js';
import { applyWorkerBaseSync, previewWorkerBaseSync, type PendingBaseSyncConflict } from './worker-base-sync.js';
import {
  assertWorkerWorktreeClean,
  deleteOwnedWorkerBranch,
  prepareWorkerWorktreePlacement,
  removeOwnedWorkerWorktree,
  WORKER_BRANCH_PREFIX,
} from './worker-worktree-placement.js';
import type { DeliverAndObserveAgentTurnResult } from './turn-start-observation.js';
import type {
  OrchestrationPaneSpawnedEvent,
  OrchestrationPaneClosedEvent,
  OrchestrationSendResult,
  OrchestrationWorkerSummary,
  OrchestrationSessionCoordinators,
  HeadlessWorkerControls,
  OrchestrationServiceDependencies,
  SettledWorkerFollowUpInput,
  OrchestrationService,
} from './orchestration-service.js';

/** Service capabilities the OrchestrationWorkerLifecycleService relies on; supplied by OrchestrationService. */
export interface OrchestrationWorkerLifecycleHost {
  readonly agentStatusStore: AgentStatusStore;
  readonly approvals: PermissionApprovalManager;
  readonly archiveWorkerTimeline: (workerId: string, dispatchId: string | null | undefined) => void;
  readonly assertCanDelegateFrom: (callerPaneId: string) => void;
  readonly assertWorkerStartControls: (
    input: {
      reviewOf?: string; reviewRun?: boolean | string; readOnly?: boolean;
      policy?: AgentSessionPolicy; network?: boolean; allowSubWorkers?: boolean; userInitiated?: boolean;
    },
    from: string,
  ) => void;
  readonly authorizeRunAccess: OrchestrationService['authorizeRunAccess'];
  readonly board: OrchestrationBoardService;
  readonly buildWorkerDispatchBrief: (input: BuildDispatchPreambleInput) => string;
  readonly canHeadlessWorkerDelegate: OrchestrationService['canHeadlessWorkerDelegate'];
  readonly cliCommand: string;
  readonly clock: () => number;
  readonly closeWorkerPty: OrchestrationServiceDependencies['closeWorkerPty'] | undefined;
  readonly codexPilot: OrchestrationServiceDependencies['codexPilot'] | undefined;
  readonly createWorkerTimeline: (
    workerId: string, cliId: HeadlessWorkerDriver, model: string | null,
    controls: { policy: AgentSessionPolicy; network: boolean }, redact: (text: string) => string,
  ) => WorkerTimeline;
  readonly delegation: OrchestrationDelegationService;
  readonly deliverAndObserveDispatchTurn: (dispatchId: string | null, opts: { ptyId: string; prompt: string; submit?: boolean; }) => Promise<DeliverAndObserveAgentTurnResult>;
  readonly cleanup: import('./cleanup-outbox.js').CleanupOutbox;
  readonly disposed: boolean;
  readonly emitChanged: (reason: string, runId?: string) => void;
  readonly emitPaneClosed: (event: OrchestrationPaneClosedEvent) => void;
  readonly emitPaneSpawned: (event: OrchestrationPaneSpawnedEvent) => void;
  readonly exitedPanes: Set<string>;
  readonly failTaskIfReady: (taskId: string) => void;
  readonly getDefaultCwd: (() => string | undefined) | undefined;
  /** Time between the two worktree snapshots that must match before a cross-CLI handoff starts. */
  readonly handoffQuiescenceMs: number;
  /** How long a settled headless Worker stays idle before its process is closed; 0 keeps it running. */
  readonly headlessWorkerDormancyMs: number;
  readonly headlessWorkers: OrchestrationServiceDependencies['headlessWorkers'] | undefined;
  readonly inferRunIdOptional: (from?: string) => string | undefined;
  readonly integration: OrchestrationIntegrationService;
  readonly isActiveSessionCoordinator: (id: string) => boolean;
  readonly isMcpEnabledForCliDep: ((cliId: string) => boolean) | undefined;
  readonly isPaneAlive: OrchestrationService['isPaneAlive'];
  readonly listCodingAgents: OrchestrationService['listCodingAgents'];
  readonly listCodingAgentsDep: OrchestrationServiceDependencies['listCodingAgents'] | undefined;
  readonly markPtyExited: OrchestrationService['markPtyExited'];
  readonly maxDepth: number;
  readonly nativeQuestions: WorkerNativeQuestionManager;
  readonly notifyTargetAndAliases: (toHandle: string, messageType: OrchestrationMessageType, message?: OrchestrationMessageRecord) => void;
  readonly paneMismatch: (id: string, cwd?: string | null, cliId?: string | null) => string | null;
  readonly redactTaskContext: (context: OrchestrationTaskContext | null) => OrchestrationTaskContext | null;
  readonly resolveActiveParentMailbox: (dispatch: OrchestrationDispatchRecord) => string;
  readonly resolveCallerDepth: (callerPaneId: string) => number;
  readonly retiringPanes: Set<string>;
  readonly review: OrchestrationReviewService;
  readonly runCreate: OrchestrationService['runCreate'];
  readonly sessionCoordinator: (id: string) => ReturnType<OrchestrationSessionCoordinators["get"]>;
  readonly spawnWorkerPty: OrchestrationServiceDependencies['spawnWorkerPty'] | undefined;
  readonly spawnedWorkerMeta: Map<string, { runId: string; taskId: string; }>;
  readonly spawnedWorkerPanes: Set<string>;
  readonly store: OrchestrationStore;
  readonly terminalTracker: TerminalRuntimeTracker | undefined;
  readonly turnStopMonitor: WorkerTurnStopMonitor;
  readonly verifyCodeInputs: (task: OrchestrationTaskRecord, cwd?: string | null) => Promise<void>;
  /** Under the `required` policy a review starts only on a snapshot that passed host verification. */
  readonly assertVerifiedBeforeReview: (target: OrchestrationDispatchRecord, snapshotOid: string, repoRootPath: string) => void;
  readonly waiters: RuntimeMessageWaiters;
  readonly workerTimelines: Map<string, WorkerTimeline>;
}

/** Where a resident Worker's next wave runs after integration. */
interface NextWavePlacement {
  worktreePath: string;
  branch: string | null;
  baseCommit: string | null;
  ownsWorktree: boolean;
  ownsBranch: boolean;
  repoRootPath: string | null;
}

/** `manage_worker action="handoff"`: another Coding Agent, or the same one with another model or effort. */
export interface WorkerHandoffInput {
  from: string;
  /** Omitted: the Worker's own Coding Agent, which then needs a different `model` or `effort`. */
  toCli?: string;
  model?: string;
  effort?: string;
  instructions?: string;
  /** Up to five lines of what was ruled out, where it is stuck, and what is still risky. */
  notes?: readonly string[];
  /** Stop a running Worker first instead of refusing the handoff. */
  stopIfActive?: boolean;
}

/** `manage_worker action="sync_base"`: who asked, and the Coordinator's note for a rework instruction. */
export interface WorkerBaseSyncInput {
  from: string;
  reason?: string;
}

export interface WorkerBaseSyncResult {
  status: 'synced' | 'up_to_date' | 'conflict' | 'unverifiable';
  dispatchId: string;
  targetRef: string;
  targetCommit: string;
  previousBaseCommit: string | null;
  snapshotOid: string;
  previousSnapshotOid: string;
  changedFiles: string[];
  conflictFiles: string[];
  ignoredCollisionFiles: string[];
  resolvedFiles: string[];
  reviewInvalidated: boolean;
  verificationInvalidated: boolean;
  reason?: string;
  /** For `conflict` / `unverifiable`: a self-contained instruction for the original Worker. */
  reworkInstruction?: string;
  recommendedNextStep: string;
}

function formatModelEffort(model: string | null, effort: string | null, prefix: string): string {
  const parts = [model ? `model ${model}` : '', effort ? `effort ${effort}` : ''].filter(Boolean);
  return parts.length ? `${prefix}${parts.join(', ')}` : '';
}

/** Worker start, follow-up, stop, release and abandon, plus the headless Worker session bridge. */
export class OrchestrationWorkerLifecycleService {
  constructor(private readonly host: OrchestrationWorkerLifecycleHost) {}

  readonly codexWorkers = new Map<string, AgentSessionDriver>();
  private readonly workerGoalLimits = new Map<string, Extract<AgentGoalStatus, 'usageLimited' | 'budgetLimited'>>();
  /** Live per-Worker controls; the next turn of that Worker runs with them. */
  private readonly codexWorkerControls = new Map<string, HeadlessWorkerControls>();
  private readonly pendingCodexTurnDiffs = new Set<Promise<void>>();
  readonly codexSubmitting = new Set<string>();
  /** Pending wake-ups per headless Worker; `opaque` means at least one wake carried no message record. */
  private readonly codexMailbox = new Map<string, { messages: OrchestrationMessageRecord[]; opaque: boolean }>();
  private readonly workerMutations = new Set<string>();
  /** When each live headless Worker last opened or finished a turn, for idle dormancy. */
  private readonly codexWorkerActivity = new Map<string, number>();
  /** Workers whose process AhaStation is closing to go dormant, not because it failed. */
  private readonly dormantClosing = new Set<string>();
  private dormancyTimer: ReturnType<typeof setInterval> | null = null;
  /** The last agent process of each headless Worker, kept after exit to verify nothing it started still runs. */
  private readonly lastWorkerPid = new Map<string, number>();

  getWorkerGoalLimit(workerId: string) {
    return this.workerGoalLimits.get(workerId);
  }

  cancelPendingWorkerSteer(workerHandle: string, reason: string): void {
    this.codexWorkers.get(workerHandle)?.cancelSteer?.(reason);
  }

  async workerSteer(input: { dispatchId: string; expectedTurnId: string; text: string }) {
    const dispatch = this.resolveTargetDispatch(input);
    const session = this.codexWorkers.get(dispatch.assigneeHandle);
    const timeline = this.host.workerTimelines.get(dispatch.assigneeHandle);
    const handoffInFlight = this.host.store
      .listWorkerHandoffs({ runId: dispatch.runId })
      .some((handoff) => handoff.sourceDispatchId === dispatch.id && (handoff.status === 'pending' || handoff.status === 'active'));
    if (dispatch.executionMode !== 'codex-app-server' || dispatch.reviewOfDispatchId || dispatch.reviewOfRunId ||
        dispatch.stage === 'needs_reconciliation' || !session?.steer || !session.alive || session.closing ||
        handoffInFlight || timeline?.activeTurn?.commandKind === 'compact' || session.latestTurnKey !== dispatch.id ||
        this.host.store.getActiveDispatchForIdentity(dispatch.assigneeHandle, null)?.id !== dispatch.id) {
      throw new OrchestrationError('operation_rejected', '此 Worker 当前无法接收即时引导，指令未发送');
    }
    return session.steer(input.expectedTurnId, input.text);
  }

  async workerInterrupt(input: { dispatchId?: string; worker?: string; taskId?: string }): Promise<{
    dispatch: OrchestrationDispatchRecord; interrupted: boolean;
  }> {
    const dispatch = this.resolveTargetDispatch(input);
    const session = dispatch.executionMode === 'codex-app-server'
      ? this.codexWorkers.get(dispatch.assigneeHandle) : undefined;
    if (!session?.alive) {
      throw new OrchestrationError('dispatch_inactive', 'Only a live headless Worker turn can be interrupted.');
    }
    const interrupted = await session.interrupt();
    return { dispatch: this.host.store.getDispatchContext(dispatch.id) ?? dispatch, interrupted };
  }

  /**
   * Changes a live headless Worker's permission tier or network access from the next turn on. Only
   * the person calls this (IPC), so it may choose `full-auto`; the Worker's driver must support the
   * tier, network access needs a driver that sandboxes it, and review Workers stay locked.
   */
  workerUpdateControls(input: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    policy?: AgentSessionPolicy;
    network?: boolean;
  }): { dispatch: OrchestrationDispatchRecord; policy: AgentSessionPolicy; network: boolean } {
    if (input.policy === undefined && input.network === undefined) {
      throw new OrchestrationError('invalid_argument', 'Specify policy and/or network to update Worker controls.');
    }
    const target = this.resolveTargetDispatch(input);
    const dispatch = this.host.store.resolveDispatchLineage(target.id) ?? target;
    const driver = headlessWorkerDriver(dispatch.assigneeHandle);
    const session = dispatch.executionMode === 'codex-app-server' ? this.codexWorkers.get(dispatch.assigneeHandle) : undefined;
    if (!driver || !session?.alive || dispatch.releasedAt) {
      throw new OrchestrationError('dispatch_inactive', 'Only a live headless Worker can change its permission or network controls.');
    }
    if (session.busy || this.codexSubmitting.has(dispatch.id)) {
      throw new OrchestrationError('worker_busy', 'Wait for the current turn to finish before changing Worker controls.');
    }
    if (dispatch.reviewOfDispatchId || dispatch.reviewOfRunId) {
      throw new OrchestrationError('operation_rejected', 'Review Workers stay read-only without network access.');
    }
    const unsupported = headlessWorkerControlsError(driver, input);
    if (unsupported) throw new OrchestrationError('operation_rejected', unsupported);
    const current = this.headlessControls(dispatch);
    const next: HeadlessWorkerControls = {
      ...current,
      policy: input.policy ?? current.policy,
      network: driverCapabilities(driver).network ? input.network ?? current.network : false,
    };
    this.codexWorkerControls.set(dispatch.assigneeHandle, next);
    const updated = this.host.store.updateDispatchWorkerControls(dispatch.id, {
      workerPolicy: next.policy, workerNetwork: next.network,
    }) ?? dispatch;
    this.host.workerTimelines.get(dispatch.assigneeHandle)?.setMeta({ policy: next.policy, network: next.network });
    this.host.emitChanged('worker:controls-updated', updated.runId);
    return { dispatch: updated, policy: next.policy, network: next.network };
  }

  /** A headless Worker's controls: live ones, else the dispatch record, else what legacy records imply. */
  private headlessControls(dispatch: OrchestrationDispatchRecord): HeadlessWorkerControls {
    const live = this.codexWorkerControls.get(dispatch.assigneeHandle);
    if (live) return live;
    const header = this.host.workerTimelines.get(dispatch.assigneeHandle)?.getHeader();
    return {
      policy: dispatch.workerPolicy ?? (header?.readOnly ? 'read-only' : 'workspace-write'),
      network: dispatch.workerNetwork ?? header?.network ?? false,
      allowSubWorkers: dispatch.allowSubWorkers === true,
    };
  }

  /** The directory a headless Worker's provider conversation lives in, where it can resume. */
  private providerCwd(dispatch: OrchestrationDispatchRecord): string | null {
    return dispatch.providerCwd ?? dispatch.worktreePath ?? null;
  }

  /**
   * Why a settled headless Worker cannot be woken from its provider conversation, or null when it
   * can. Adversarial reviewers stay one-shot so a later round never inherits an earlier verdict.
   */
  dormantResumeRefusal(dispatch: OrchestrationDispatchRecord): string | null {
    if (dispatch.executionMode !== 'codex-app-server') return 'it is not a headless Worker';
    if (dispatch.releasedAt) return 'it has been released';
    if (dispatch.reviewOfDispatchId || dispatch.reviewOfRunId) return 'adversarial reviewers are one-shot';
    if (this.host.disposed) return 'AhaStation is shutting down';
    const driver = headlessWorkerDriver(dispatch.assigneeHandle);
    if (!driver) return 'its driver is unknown';
    if (driver === 'codex' ? !this.host.codexPilot : !this.host.headlessWorkers || this.host.headlessWorkers.available?.(driver) === false) {
      return `${HEADLESS_DRIVER_LABELS[driver]} is unavailable on this machine`;
    }
    const cwd = this.providerCwd(dispatch);
    if (!cwd) return 'no working directory was recorded for its conversation';
    if (!existsSync(cwd)) return `its working directory ${cwd} no longer exists`;
    return headlessResumeError(driver, { providerSessionId: dispatch.providerSessionId, sessionCwd: cwd, cwd })?.message ?? null;
  }

  /** A settled headless Worker with no process that a follow-up can wake in place. */
  isDormant(dispatch: OrchestrationDispatchRecord): boolean {
    return !ACTIVE_DISPATCH_STATUSES.has(dispatch.status) && !this.codexWorkers.get(dispatch.assigneeHandle)?.alive &&
      this.dormantResumeRefusal(dispatch) === null;
  }

  /**
   * Reopens a dormant Worker's provider conversation under its own identity, holding a resume
   * claim (made durable before the process starts) so two writers never share its directory.
   */
  private async resumeDormantWorker(dispatch: OrchestrationDispatchRecord): Promise<AgentSessionDriver> {
    const label = this.headlessLabel(dispatch.assigneeHandle);
    const refusal = this.dormantResumeRefusal(dispatch);
    if (refusal) {
      throw new OrchestrationError('dispatch_inactive', `${label} Worker is no longer running and cannot be resumed: ${refusal}.`);
    }
    const driver = headlessWorkerDriver(dispatch.assigneeHandle)!;
    const cwd = this.providerCwd(dispatch)!;
    const claim = this.host.store.acquireResumeClaim({
      workerId: dispatch.assigneeHandle, runId: dispatch.runId, dispatchId: dispatch.id, cwd, driver,
      providerSessionId: dispatch.providerSessionId!,
    });
    try {
      await this.host.store.flushDurable();
      const opened = await this.openCodexWorker(driver, cwd, dispatch.model ?? null, this.headlessControls(dispatch), {
        workerId: dispatch.assigneeHandle, sessionId: dispatch.providerSessionId!,
      });
      if (!opened) throw new OrchestrationError('dispatch_inactive', `${label} could not reopen the Worker's conversation.`);
      this.host.store.activateResumeClaim(claim.id, opened.session.pid ?? null);
      this.host.store.appendObservationFact({
        runId: dispatch.runId, dispatchId: dispatch.id, workerId: dispatch.assigneeHandle, kind: 'resumed',
        data: { providerSessionId: opened.sessionId, cwd, pid: opened.session.pid ?? null, claimId: claim.id },
      });
      this.host.emitChanged('worker:resumed', dispatch.runId);
      return opened.session;
    } catch (error) {
      this.host.store.releaseResumeClaims(dispatch.assigneeHandle);
      throw error;
    }
  }

  /**
   * Closes settled headless Workers that sat idle for `headlessWorkerDormancyMs`, when a follow-up
   * can wake them again; their conversation stays with the provider.
   */
  sleepIdleHeadlessWorkers(): string[] {
    const idleMs = this.host.headlessWorkerDormancyMs;
    if (idleMs <= 0 || this.host.disposed) return [];
    const now = this.host.clock();
    const slept: string[] = [];
    for (const [workerId, codex] of this.codexWorkers) {
      if (!codex.alive || codex.busy || codex.closing || !codex.latestTurnKey || this.codexMailbox.has(workerId)) continue;
      const lastActive = this.codexWorkerActivity.get(workerId);
      if (lastActive === undefined || now - lastActive < idleMs) continue;
      if (this.host.store.getActiveDispatchForIdentity(workerId, null)) continue;
      const dispatch = this.host.store.getDispatchContext(codex.latestTurnKey);
      if (!dispatch || dispatch.retained || this.codexSubmitting.has(dispatch.id)) continue;
      if (this.host.approvals.hasOpenApprovalForDispatch(dispatch.id) || this.host.nativeQuestions.hasOpenQuestionForDispatch(dispatch.id)) continue;
      if (this.dormantResumeRefusal(dispatch) !== null) continue;
      this.dormantClosing.add(workerId);
      this.archiveCodexOutput(codex, dispatch.id);
      this.host.archiveWorkerTimeline(workerId, dispatch.id);
      void codex.close(true);
      slept.push(workerId);
    }
    return slept;
  }

  private async waitForWorkerExit(workerId: string, session: AgentSessionDriver, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.codexWorkers.get(workerId) === session) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return true;
  }

  startDormancySweep(intervalMs: number): void {
    if (this.dormancyTimer || intervalMs <= 0 || this.host.headlessWorkerDormancyMs <= 0) return;
    this.dormancyTimer = setInterval(() => {
      try {
        this.sleepIdleHeadlessWorkers();
      } catch (error) {
        console.warn('[orchestration] headless Worker dormancy sweep failed:', error);
      }
    }, intervalMs);
    this.dormancyTimer.unref?.();
  }

  stopDormancySweep(): void {
    if (this.dormancyTimer) clearInterval(this.dormancyTimer);
    this.dormancyTimer = null;
  }

  retireFinishedCodexWorkers(runId?: string): void {
    for (const [workerId, codex] of this.codexWorkers) {
      if (!codex.alive || !codex.latestTurnKey || this.host.store.getActiveDispatchForIdentity(workerId, null)) continue;
      const dispatch = this.host.store.getDispatchContext(codex.latestTurnKey);
      if (!dispatch || dispatch.retained || (runId && dispatch.runId !== runId)) continue;
      const run = this.host.store.getRun(dispatch.runId);
      if (run?.status === 'active') continue;
      this.archiveCodexOutput(codex, dispatch.id);
      this.host.archiveWorkerTimeline(workerId, dispatch.id);
      void codex.close(true);
    }
  }

  // ==================== Autonomous Worker Lifecycle (Phases 7–9) ====================

  deriveLiveStage(dispatch: OrchestrationDispatchRecord): OrchestrationDispatchStage {
    if (dispatch.releasedAt) return 'released';
    if (dispatch.status === 'completed') return 'done';
    if (dispatch.status === 'failed' || dispatch.status === 'circuit_broken') {
      return dispatch.lastFailureReason === 'worker_stopped' ? 'stopped' : 'failed';
    }
    if (dispatch.stage === 'needs_reconciliation') return dispatch.stage;
    if (this.host.approvals.hasOpenApprovalForDispatch(dispatch.id)) {
      return 'waiting_permission';
    }
    const paneId = dispatch.assigneePaneId ?? dispatch.assigneeHandle;
    const status = this.host.agentStatusStore.get(paneId);
    if (status?.state === 'waiting') {
      return status.waitKind === 'permission' ? 'waiting_permission' : 'waiting_input';
    }
    if (
      this.host.nativeQuestions.hasOpenQuestionForDispatch(dispatch.id) ||
      this.host.store.listQuestions({ dispatchId: dispatch.id, status: 'pending' }).length > 0
    ) {
      return 'waiting_input';
    }
    if (dispatch.executionMode === 'codex-app-server') return dispatch.stage ?? 'starting';
    const gen = dispatch.processGeneration ?? 1;
    if (dispatch.turnStopReportedGeneration === gen && status?.state !== 'working') {
      return 'awaiting_review';
    }
    if (status?.state === 'working' || dispatch.startObservation === 'observed') {
      return 'working';
    }
    if (dispatch.startObservation === 'permission') {
      return 'waiting_permission';
    }
    return dispatch.stage ?? 'starting';
  }

  resolveTargetDispatch(input: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
  }): OrchestrationDispatchRecord {
    if (input.dispatchId?.trim()) {
      const clean = input.dispatchId.trim().startsWith('dispatch:')
        ? input.dispatchId.trim().slice('dispatch:'.length)
        : input.dispatchId.trim();
      const ctx = this.host.store.getDispatchContext(clean);
      if (!ctx) {
        throw new OrchestrationError('dispatch_not_found', `Dispatch not found: ${clean}`);
      }
      return ctx;
    }
    if (input.taskId?.trim()) {
      const latest = this.host.store.getLatestDispatchForTask(input.taskId.trim());
      if (!latest) {
        throw new OrchestrationError(
          'dispatch_not_found',
          `No dispatch found for task ${input.taskId.trim()}`
        );
      }
      return latest;
    }
    if (input.worker?.trim()) {
      const target = input.worker.trim();
      if (target.startsWith('dispatch:')) {
        const ctx = this.host.store.getDispatchContext(target.slice('dispatch:'.length));
        if (ctx) return ctx;
      }
      const active = this.host.store.getActiveDispatchForIdentity(target, target);
      if (active) return active;
      const allMatching = this.host.store
        .listDispatches()
        .filter((d) => d.assigneeHandle === target || d.assigneePaneId === target);
      const last = allMatching[allMatching.length - 1];
      if (last) return last;
      throw new OrchestrationError('dispatch_not_found', `Worker not found: ${target}`);
    }
    throw new OrchestrationError(
      'invalid_argument',
      'Specify --dispatch <dispatchId>, --worker <ptyId>, or --task <taskId>.'
    );
  }

  toWorkerSummary(dispatch: OrchestrationDispatchRecord): OrchestrationWorkerSummary {
    const task = this.host.store.getTask(dispatch.taskId) ?? null;
    const paneId = dispatch.assigneePaneId ?? dispatch.assigneeHandle;
    const paneAlive = paneId ? this.host.isPaneAlive(paneId) : false;
    const agentStatus = paneId ? this.host.agentStatusStore.get(paneId) : null;
    const stage = this.deriveLiveStage(dispatch);
    const followUpChild = this.host.store.getFollowUpChildDispatch(dispatch.id);
    const openApprovals = this.host.approvals.listOpenApprovals({ dispatchId: dispatch.id });
    const openQuestions = this.host.store.listQuestions({
      dispatchId: dispatch.id,
      status: 'pending',
    });
    const openNativeQuestions = this.host.nativeQuestions.listOpenQuestions({ dispatchId: dispatch.id });
    const terminal = dispatch.executionMode !== 'codex-app-server' && paneId
      ? this.host.terminalTracker?.getTerminal(paneId) ?? null : null;
    return {
      dispatch: { ...dispatch, stage },
      task,
      paneAlive,
      agentStatus,
      stage,
      followUpChildDispatchId: followUpChild?.id ?? null,
      openApprovals,
      openQuestions,
      openNativeQuestions,
      terminal,
    };
  }

  async workerStart(input: {
    from?: string;
    callerPaneId?: string;
    runId?: string;
    taskId?: string;
    spec?: string;
    taskContext?: OrchestrationTaskContext | null;
    context?: string;
    background?: string;
    constraints?: string[];
    files?: string[];
    acceptance?: string;
    taskTitle?: string;
    displayName?: string;
    deps?: string[];
    codeDeps?: string[];
    priority?: OrchestrationMessagePriority;
    retryOfDispatchId?: string;
    reviewOf?: string;
    reviewRun?: boolean | string;
    reviewFocus?: string;
    readOnly?: boolean;
    taskKind?: OrchestrationTaskKind;
    cliId?: string;
    agent?: string;
    model?: string;
    effort?: string;
    terminal?: string;
    worktree?: string | boolean;
    noWorktree?: boolean;
    branch?: string;
    baseBranch?: string;
    name?: string;
    cwd?: string;
    callerCwd?: string;
    keepOpen?: boolean;
    mcpEnabled?: boolean;
    role?: string;
    /** Headless Worker controls; omitted ones follow the task (read-only tasks) and the Coordinator session. */
    policy?: AgentSessionPolicy;
    network?: boolean;
    allowSubWorkers?: boolean;
    /** Only the person (UI start, UI proposal approval) may start a full-auto Worker. */
    userInitiated?: boolean;
  }, queueClaim?: symbol): Promise<{
    dispatch: OrchestrationDispatchRecord;
    task: OrchestrationTaskRecord;
    run: OrchestrationRunRecord;
    ptyId: string | null;
    worktreePath: string | null;
    branch: string | null;
    ownsWorktree: boolean;
    ownsPane: boolean;
    cliId: string;
    model: string | null;
    effort: string | null;
    injected: boolean;
    briefBoardSeq?: number;
  }> {
    const from = input.from?.trim() || 'coordinator';
    if (HEADLESS_WORKER_ID.test(from) && !this.host.canHeadlessWorkerDelegate(from)) {
      throw new OrchestrationError('operation_rejected', 'Headless Workers cannot start other Workers.');
    }
    const callerDispatch = this.host.store.getActiveDispatchForIdentity(from, from);
    this.host.assertCanDelegateFrom(from);
    this.host.assertWorkerStartControls(input, from);
    this.host.store.assertDispatchCapacity();

    if (input.taskId && this.host.store.getTask(input.taskId)?.queuedLaunch && (!queueClaim || this.host.delegation.claimedLaunches.get(input.taskId) !== queueClaim)) throw new OrchestrationError('task_not_ready', '任务由已批准的队列管理。');
    const reusingTerminal = input.terminal?.trim() || undefined;
    const isReviewRunRequest =
      input.reviewRun === true ||
      (typeof input.reviewRun === 'string' && input.reviewRun.trim().length > 0);
    if (input.reviewOf?.trim() && isReviewRunRequest) {
      throw new OrchestrationError(
        'invalid_argument',
        'Cannot combine reviewOf and reviewRun in the same dispatch.',
      );
    }
    if (
      typeof input.reviewRun === 'string' &&
      input.reviewRun.trim() &&
      input.runId?.trim() &&
      input.reviewRun.trim() !== input.runId.trim()
    ) {
      throw new OrchestrationError(
        'invalid_argument',
        `Conflicting runId (${input.runId.trim()}) and reviewRun (${input.reviewRun.trim()}).`,
      );
    }
    if ((input.reviewOf?.trim() || isReviewRunRequest) && reusingTerminal) {
      throw new OrchestrationError(
        'operation_rejected',
        'Adversarial review cannot reuse an existing terminal. Spawn a fresh reviewer in an isolated detached worktree.',
      );
    }
    if (reusingTerminal && reusingTerminal === from) {
      throw new OrchestrationError(
        'terminal_is_coordinator',
        `Terminal ${reusingTerminal} is the caller's own terminal. Choose a different worker terminal.`
      );
    }
    if (reusingTerminal && AGENT_SESSION_ID.test(reusingTerminal)) {
      throw new OrchestrationError(
        'terminal_is_coordinator',
        `${reusingTerminal} is an Agent session, not a worker terminal.`
      );
    }
    if (reusingTerminal && (HEADLESS_WORKER_ID.test(reusingTerminal) || !this.host.isPaneAlive(reusingTerminal))) {
      throw new OrchestrationError(
        'terminal_unavailable',
        `Target terminal ${reusingTerminal} is not alive.`
      );
    }
    if (reusingTerminal) {
      const existingActive = this.host.store.getActiveDispatchForIdentity(reusingTerminal, reusingTerminal);
      if (existingActive) {
        throw new OrchestrationError(
          'worker_busy',
          `Terminal ${reusingTerminal} already holds active dispatch ${existingActive.id}.`
        );
      }
    }

    const callerStatus = this.host.agentStatusStore.get(from);
    const inferredCli =
      input.cliId?.trim() ||
      input.agent?.trim() ||
      (reusingTerminal ? this.host.agentStatusStore.get(reusingTerminal)?.agentId : undefined) ||
      callerDispatch?.cliId ||
      callerStatus?.agentId ||
      'claude';

    const launchConfig = resolveWorkerLaunchConfig({
      cliId: inferredCli,
      model: input.model,
      effort: input.effort,
      reusingTerminal: Boolean(reusingTerminal),
    });

    if (!reusingTerminal && !this.host.spawnWorkerPty) {
      throw new OrchestrationError(
        'terminal_unavailable',
        'Autonomous worker spawning is not configured on this OrchestrationService instance.'
      );
    }

    // Serialize concurrent adversarial review starts with per-Run integration locks and track
    // in-flight starts so an earlier peer's PASS cannot finalize or merge while a parallel peer is still booting.
    if (input.reviewOf?.trim()) {
      const targetPreview = this.host.delegation.resolveDispatchByRoleOrTarget(
        input.reviewOf.trim(),
        input.callerPaneId ?? from,
        input.runId,
      );
      return this.host.review.withInFlightReviewStart(`dispatch:${targetPreview.id}`, () =>
        this.host.integration.withRunIntegrationLock(targetPreview.runId, () =>
          this.host.review.withReviewStartLock(targetPreview.id, () =>
            this.executeWorkerStartCore(input, from, callerDispatch, callerStatus, reusingTerminal, launchConfig),
          ),
        ),
      );
    }
    if (isReviewRunRequest) {
      const explicitRunTarget =
        typeof input.reviewRun === 'string' ? input.reviewRun.trim() : input.runId;
      const runPreview = this.host.integration.resolveTargetRunForOperation(
        explicitRunTarget,
        input.callerPaneId,
        from,
      );
      // Share the per-Run integration lock so runFinalizeIntegration / workerIntegrate cannot
      // race ahead while a Run-level review terminal is booting and before runReviewStatus="pending" is persisted.
      return this.host.review.withInFlightReviewStart(`run:${runPreview.id}`, () =>
        this.host.integration.withRunIntegrationLock(runPreview.id, () =>
          this.executeWorkerStartCore(input, from, callerDispatch, callerStatus, reusingTerminal, launchConfig),
        ),
      );
    }
    if (input.retryOfDispatchId) {
      const previous = this.host.store.getDispatchContext(input.retryOfDispatchId);
      if (previous && this.isUnknownResultAttempt(previous)) {
        if (from !== 'user' && !input.userInitiated && previous.reconciliation?.verdict !== 'restart') {
          throw new OrchestrationError('operation_rejected',
            'Check the evidence (reconcile_worker action="inspect") and record a restart verdict (reconcile_worker action="decide", verdict="restart") before retrying an unknown-result turn.',
            { code: 'reconciliation_evidence_required' });
        }
        return this.mutateWorkerResources(previous, () => {
          const fresh = this.host.store.getDispatchContext(previous.id) ?? previous;
          if (this.host.store.getLatestDispatchForTask(fresh.taskId)?.id !== fresh.id ||
              ACTIVE_DISPATCH_STATUSES.has(fresh.status) ||
              (!fresh.reconciliation && fresh.lastFailureReason !== 'worker_stopped')) {
            throw new OrchestrationError('operation_rejected', '请先停止旧派发。每次待核对派发只能重试一次。');
          }
          return this.executeWorkerStartCore(input, from, callerDispatch, callerStatus, reusingTerminal, launchConfig);
        });
      }
    }
    return this.executeWorkerStartCore(input, from, callerDispatch, callerStatus, reusingTerminal, launchConfig);
  }

  private async executeWorkerStartCore(
    input: Parameters<OrchestrationService['workerStart']>[0],
    from: string,
    callerDispatch: OrchestrationDispatchRecord | undefined,
    callerStatus: AgentPaneStatus | null,
    reusingTerminal: string | undefined,
    launchConfig: ReturnType<typeof resolveWorkerLaunchConfig>,
  ): ReturnType<OrchestrationService['workerStart']> {
    // Resolve or create Run and Task.
    const normalizedInputContext = this.host.redactTaskContext(normalizeTaskContext(input));
    let task: OrchestrationTaskRecord;
    // Only a task made by this call may be failed when its worker never starts.
    let createdTask = false;
    let run: OrchestrationRunRecord;
    let reviewTarget: OrchestrationDispatchRecord | null = null;
    let reviewRunTarget: OrchestrationRunRecord | null = null;
    let reviewBatchId: string | null = null;
    let reviewSnapshotOid: string | null = null;
    let reviewBaseCommit: string | null = null;
    let reviewRunBaseCommit: string | null = null;
    let detachedReview: Parameters<typeof createDetachedReviewWorktree>[0] | null = null;
    let singleCliReview = false;
    let reviewRoundForTarget = 0;

    const isReviewRunRequest =
      input.reviewRun === true ||
      (typeof input.reviewRun === 'string' && input.reviewRun.trim().length > 0);

    if (input.reviewOf?.trim()) {
      const target = this.host.delegation.resolveDispatchByRoleOrTarget(
        input.reviewOf.trim(),
        input.callerPaneId ?? from,
        input.runId,
      );
      if (input.callerPaneId !== undefined) {
        this.host.authorizeRunAccess(target.runId, input.callerPaneId);
      }
      if (ACTIVE_DISPATCH_STATUSES.has(target.status)) {
        throw new OrchestrationError(
          'operation_rejected',
          `Target worker ${target.id} is still active (${target.status}). Wait for it to report done before starting an adversarial review.`,
        );
      }
      const authorClis = new Set<string>(
        (target.authorCliIds ?? (target.cliId ? [target.cliId] : [])).map((id) => normalizeWorkerCliId(id)).filter(Boolean),
      );
      if (this.host.listCodingAgentsDep && authorClis.size > 0) {
        const reviewerCli = normalizeWorkerCliId(launchConfig.cliId);
        if (authorClis.has(reviewerCli)) {
          singleCliReview = true;
          const roster = this.host.listCodingAgents(from);
          const heterogeneous = roster.filter(entry => entry.available).filter((entry) => !authorClis.has(entry.cliId));
          if (!heterogeneous.length && roster.filter(entry => entry.installed).length !== 1) {
            throw new OrchestrationError('operation_rejected', '没有独立于作者的可用评审 CLI，请启用其他 CLI 或交由人工处理。');
          }
          if (heterogeneous.length > 0) {
            throw new OrchestrationError(
              'operation_rejected',
              `Heterogeneous review must avoid ${authorClis.size === 1 ? "the author's Coding Agent" : 'every Coding Agent that wrote this work'} (${[...authorClis].join(', ')}); available alternative(s): ${heterogeneous.map((e) => e.cliId).join(', ')}.`,
              { authorCliId: reviewerCli, authorCliIds: [...authorClis], requestedCliId: reviewerCli },
            );
          }
        }
      }
      reviewTarget = target;
      run = this.host.store.requireRun(target.runId);
      if (run.status !== 'active') {
        run = this.host.store.updateRunStatus(run.id, 'active');
      }
      const targetTask = this.host.store.requireTask(target.taskId);
      const targetPath = target.worktreePath ?? this.host.getDefaultCwd?.() ?? process.cwd();

      // Strictly require a clean, unambiguous Git snapshot (no staged/unstaged divergence)
      // and an isolated detached worktree; never fall back to the author's workspace.
      const snap = await captureWorkerSnapshotOid(targetPath, { rejectStagedDivergence: true });
      if (!snap.snapshotOid) {
        throw new OrchestrationError(
          'operation_rejected',
          `Adversarial review requires a valid Git snapshot for ${target.id}; cannot fall back to the author workspace.`,
        );
      }
      reviewSnapshotOid = snap.snapshotOid;

      const mainRepoRoot = await resolveMainRepoRoot(
        targetPath,
        target.repoRootPath ?? this.host.getDefaultCwd?.() ?? null,
      );
      if (!mainRepoRoot) {
        throw new OrchestrationError(
          'operation_rejected',
          `Could not resolve Git repository root for ${target.id}; isolated detached review worktree is required.`,
        );
      }

      this.host.assertVerifiedBeforeReview(target, reviewSnapshotOid, mainRepoRoot);
      if (reviewSnapshotOid) {
        this.host.store.appendObservationFact({
          runId: target.runId, dispatchId: target.id, workerId: target.assigneeHandle, kind: 'snapshot',
          data: { purpose: 'review', snapshotOid: reviewSnapshotOid },
        });
      }
      const effectiveReviewBase = await this.host.integration.resolveEffectiveWorkerDiffBase(
        run,
        target,
        targetPath,
        mainRepoRoot,
        reviewSnapshotOid,
      );
      const diff = await inspectWorkerDiff({
        worktreePath: targetPath,
        baseCommit: effectiveReviewBase,
        maxDiffBytes: 16 * 1024,
        pinnedSnapshot: {
          headCommit: snap.headCommit,
          snapshotOid: snap.snapshotOid,
          dirtyFiles: snap.dirtyFiles,
          stagedDivergentFiles: snap.stagedDivergentFiles,
        },
      });
      reviewBaseCommit = diff.baseCommit ?? effectiveReviewBase ?? null;

      // Parallel L2 perspectives targeting the same snapshot join the current pending batch;
      // a new snapshot or a previously settled batch starts a brand new batch and bumps reviewRound.
      const canJoinCurrentBatch =
        Boolean(target.reviewBatchId) &&
        target.reviewStatus === 'pending' &&
        target.reviewSnapshotOid === reviewSnapshotOid &&
        (!target.reviewBaseCommit || !reviewBaseCommit || target.reviewBaseCommit === reviewBaseCommit) &&
        (target.reviewRound ?? 0) > 0;
      if (canJoinCurrentBatch) {
        reviewBatchId = target.reviewBatchId!;
        reviewRoundForTarget = target.reviewRound!;
      } else {
        reviewRoundForTarget = (target.reviewRound ?? 0) + 1;
        const roundLimit = reviewRoundLimitFor(target);
        if (reviewRoundForTarget > roundLimit) {
          if (target.reviewStatus === 'passed' && target.reviewSnapshotOid === reviewSnapshotOid) {
            throw new OrchestrationError(
              'operation_rejected',
              `Adversarial review limit reached (${roundLimit} rounds) for ${target.id}, and this exact snapshot already passed. Integrate it instead of requesting another review.`,
              { targetDispatchId: target.id, maxRounds: roundLimit },
            );
          }
          this.host.store.updateDispatchReviewState(target.id, { reviewStatus: 'escalated' });
          throw new OrchestrationError(
            'operation_rejected',
            salvageHandoffUsed(target)
              ? `Adversarial review limit reached (${roundLimit} rounds, salvage handoff already used) for ${target.id}. Escalate the remaining disagreement to the person.`
              : `Adversarial review limit reached (${roundLimit} rounds) for ${target.id}. Hand the task once to a stronger model or another Coding Agent (manage_worker action="handoff") for one more round, or escalate to the person.`,
            { targetDispatchId: target.id, maxRounds: roundLimit, salvageAvailable: !salvageHandoffUsed(target) },
          );
        }
        reviewBatchId = `rbat_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      }

      const effectiveMcpForReview =
        input.mcpEnabled ?? this.host.isMcpEnabledForCliDep?.(launchConfig.cliId) ?? false;
      const targetRole = this.host.delegation.resolveRoleNameForDispatch(target) || target.id;
      const builtReview = buildAdversarialReviewTask({
        targetRole,
        targetDispatchId: target.id,
        targetTaskSpec: targetTask.spec,
        targetTaskContext: targetTask.taskContext,
        diff,
        reviewFocus: input.reviewFocus ?? (input.spec?.trim() || undefined),
        reviewRound: reviewRoundForTarget,
        maxRounds: reviewRoundLimitFor(target),
        mcpEnabled: effectiveMcpForReview,
        cliCommand: this.host.cliCommand,
      });
      // Do NOT merge arbitrary caller-provided context into adversarial review tasks (prevents
      // smuggling author summaries or weakening read-only constraints).
      detachedReview = {
        mainRepoRoot,
        snapshotOid: reviewSnapshotOid,
        reviewSlug: `${targetRole}-r${reviewRoundForTarget}`,
      };

      const reviewLabel = input.role?.trim() || input.displayName?.trim() || `review-${targetRole}`;
      createdTask = true;
      task = this.host.store.createTask({
        singleShot: true,
        runId: run.id,
        spec: builtReview.taskSpec,
        taskContext: builtReview.taskContext,
        taskTitle: input.taskTitle ?? `Adversarial review of @${targetRole}`,
        displayName: reviewLabel,
        priority: input.priority ?? 'high',
      });
    } else if (isReviewRunRequest) {
      const explicitRunTarget =
        typeof input.reviewRun === 'string' ? input.reviewRun.trim() : input.runId;
      let targetRun = this.host.integration.resolveTargetRunForOperation(
        explicitRunTarget,
        input.callerPaneId,
        from,
      );
      if (targetRun.status !== 'active') {
        targetRun = this.host.store.updateRunStatus(targetRun.id, 'active');
      }
      run = targetRun;
      reviewRunTarget = targetRun;

      const resolvedTarget = await this.host.integration.resolveRunCombinedDiffTarget(targetRun, {
        requireCleanIntegrationWorktree: true,
      });
      if (this.host.listCodingAgentsDep) {
        const integratedAuthorClis = new Set<string>(
          resolvedTarget.integratedWorkers
            .flatMap((w) => w.authorCliIds ?? (w.cliId ? [w.cliId] : []))
            .map((id) => normalizeWorkerCliId(id))
            .filter(Boolean),
        );
        const reviewerCli = normalizeWorkerCliId(launchConfig.cliId);
        if (integratedAuthorClis.has(reviewerCli)) {
          singleCliReview = true;
          const roster = this.host.listCodingAgents(from);
          const heterogeneous = roster.filter(entry => entry.available).filter((entry) => !integratedAuthorClis.has(entry.cliId));
          if (!heterogeneous.length && roster.filter(entry => entry.installed).length !== 1) {
            throw new OrchestrationError('operation_rejected', '没有独立于作者的可用评审 CLI，请启用其他 CLI 或交由人工处理。');
          }
          if (heterogeneous.length > 0) {
            throw new OrchestrationError(
              'operation_rejected',
              `Heterogeneous Run-level review must avoid integrated author Coding Agent(s) (${[...integratedAuthorClis].join(', ')}); available alternative(s): ${heterogeneous.map((e) => e.cliId).join(', ')}.`,
              { authorCliIds: [...integratedAuthorClis], requestedCliId: reviewerCli },
            );
          }
        }
      }
      if (!resolvedTarget.hasChanges || !resolvedTarget.mainRepoRoot || !resolvedTarget.baseCommit || !resolvedTarget.targetCommit) {
        throw new OrchestrationError(
          'operation_rejected',
          `No integrated changes found for run ${targetRun.id}. Integrate at least one worker before launching a Run-level adversarial review.`,
          { runId: targetRun.id },
        );
      }

      const combinedDiff = await inspectCommitRangeDiff({
        repoPath: resolvedTarget.repoPath ?? resolvedTarget.mainRepoRoot,
        baseCommit: resolvedTarget.baseCommit,
        targetCommit: resolvedTarget.targetCommit,
        branch: resolvedTarget.branch,
        maxDiffBytes: 16 * 1024,
      });
      if (combinedDiff.diffError || combinedDiff.changedFiles.length === 0) {
        throw new OrchestrationError(
          'operation_rejected',
          combinedDiff.diffError
            ? `Could not inspect combined Run diff for ${targetRun.id}: ${combinedDiff.diffError}`
            : `Combined Run diff for ${targetRun.id} has no file changes to review.`,
          { runId: targetRun.id },
        );
      }

      reviewSnapshotOid = resolvedTarget.targetCommit;
      reviewRunBaseCommit = resolvedTarget.baseCommit;

      const canJoinCurrentBatch =
        Boolean(targetRun.runReviewBatchId) &&
        targetRun.runReviewStatus === 'pending' &&
        targetRun.runReviewSnapshotOid === reviewSnapshotOid &&
        (targetRun.runReviewRound ?? 0) > 0;
      if (canJoinCurrentBatch) {
        reviewBatchId = targetRun.runReviewBatchId!;
        reviewRoundForTarget = targetRun.runReviewRound!;
      } else {
        const isFreshPostPassSnapshot =
          targetRun.runReviewStatus === 'passed' &&
          Boolean(targetRun.runReviewSnapshotOid) &&
          targetRun.runReviewSnapshotOid !== reviewSnapshotOid;
        reviewRoundForTarget = isFreshPostPassSnapshot ? 1 : (targetRun.runReviewRound ?? 0) + 1;
        if (reviewRoundForTarget > MAX_ADVERSARIAL_REVIEW_ROUNDS) {
          if (targetRun.runReviewStatus === 'passed' && targetRun.runReviewSnapshotOid === reviewSnapshotOid) {
            throw new OrchestrationError(
              'operation_rejected',
              `Run-level adversarial review limit reached (${MAX_ADVERSARIAL_REVIEW_ROUNDS} rounds) for ${targetRun.id}, and this exact snapshot already passed. Finalize it instead of requesting another review.`,
              { runId: targetRun.id, maxRounds: MAX_ADVERSARIAL_REVIEW_ROUNDS },
            );
          }
          this.host.store.updateRunReviewState(targetRun.id, { runReviewStatus: 'escalated' });
          throw new OrchestrationError(
            'operation_rejected',
            `Run-level adversarial review limit reached (${MAX_ADVERSARIAL_REVIEW_ROUNDS} rounds) for ${targetRun.id}. Escalate the remaining disagreement to the user.`,
            { runId: targetRun.id, maxRounds: MAX_ADVERSARIAL_REVIEW_ROUNDS },
          );
        }
        reviewBatchId = `rrbat_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      }

      const effectiveMcpForReview =
        input.mcpEnabled ?? this.host.isMcpEnabledForCliDep?.(launchConfig.cliId) ?? false;
      const builtRunReview = buildRunAdversarialReviewTask({
        runId: targetRun.id,
        runObjective: targetRun.objective,
        diff: combinedDiff,
        integratedWorkers: resolvedTarget.integratedWorkers,
        reviewFocus: input.reviewFocus ?? (input.spec?.trim() || undefined),
        reviewRound: reviewRoundForTarget,
        maxRounds: MAX_ADVERSARIAL_REVIEW_ROUNDS,
        mcpEnabled: effectiveMcpForReview,
        cliCommand: this.host.cliCommand,
      });

      detachedReview = {
        mainRepoRoot: resolvedTarget.mainRepoRoot,
        snapshotOid: reviewSnapshotOid,
        reviewSlug: `run-${targetRun.id}-r${reviewRoundForTarget}`,
      };

      const reviewLabel = input.role?.trim() || input.displayName?.trim() || 'review-run';
      createdTask = true;
      task = this.host.store.createTask({
        singleShot: true,
        runId: run.id,
        spec: builtRunReview.taskSpec,
        taskContext: builtRunReview.taskContext,
        taskTitle: input.taskTitle ?? `Run-level adversarial review (${targetRun.id})`,
        displayName: reviewLabel,
        priority: input.priority ?? 'high',
      });
    } else if (input.retryOfDispatchId?.trim()) {
      const prior = this.host.store.getDispatchContext(input.retryOfDispatchId.trim());
      if (!prior) {
        throw new OrchestrationError(
          'dispatch_not_found',
          `Prior dispatch not found: ${input.retryOfDispatchId}`
        );
      }
      run = this.host.store.requireRun(prior.runId);
      if (input.callerPaneId !== undefined) this.host.board.resolveBoardCallerContext({ from: input.callerPaneId, runId: run.id });
      const priorTask = this.host.store.requireTask(prior.taskId);
      if (this.isUnknownResultAttempt(prior) && (ACTIVE_DISPATCH_STATUSES.has(prior.status) || this.codexWorkers.get(prior.assigneeHandle)?.alive)) {
        throw new OrchestrationError('operation_rejected', '请先核对结果并停止原执行者，再从已核实的基线重新派发。');
      }
      if (this.isUnknownResultAttempt(prior)) {
        if (!prior.repoRootPath || !prior.baseCommit || input.terminal || input.noWorktree) {
          throw new OrchestrationError('operation_rejected', '无法确认独立工作树的基线，请先人工核对。');
        }
        input = { ...input, cwd: prior.repoRootPath, baseBranch: prior.baseCommit, worktree: true, branch: undefined,
          readOnly: prior.readOnly ?? (prior.taskKind === 'research' || prior.taskKind === 'review'), taskKind: prior.taskKind };
      }
      if (priorTask.status === 'completed') {
        const retryContext = mergeTaskContext(priorTask.taskContext, normalizedInputContext);
        createdTask = true;
        task = this.host.store.createTask({
          singleShot: true,
          runId: run.id,
          spec: input.spec?.trim() || priorTask.spec,
          ...(retryContext ? { taskContext: retryContext } : {}),
          taskTitle: input.taskTitle ?? `Retry: ${priorTask.taskTitle}`,
          displayName: input.displayName,
          priority: input.priority ?? priorTask.priority,
        });
      } else {
        task = this.host.store.requeueTaskForRetry(priorTask.id);
      }
    } else if (input.taskId?.trim()) {
      const existingTask = this.host.store.requireTask(input.taskId.trim());
      run = this.host.store.requireRun(existingTask.runId);
      if (input.callerPaneId !== undefined) this.host.board.resolveBoardCallerContext({ from: input.callerPaneId, runId: run.id });
      this.host.store.promoteReadyTasks(run.id);
      task = this.host.store.requireTask(existingTask.id);

    } else if (input.spec?.trim()) {
      const explicitRunId = input.runId?.trim();
      if (explicitRunId && input.callerPaneId !== undefined) {
        this.host.board.resolveBoardCallerContext({ from: input.callerPaneId, runId: explicitRunId });
      }
      let inferredRunId = explicitRunId || (input.callerPaneId === undefined
        ? this.host.inferRunIdOptional(from)
        : this.host.board.resolveBoardMemberForPane(from)?.runId);
      if (!explicitRunId && inferredRunId && !callerDispatch && from !== 'coordinator') {
        const candidateRun = this.host.store.getRun(inferredRunId);
        if (
          candidateRun?.coordinatorPaneId &&
          candidateRun.coordinatorPaneId !== from &&
          candidateRun.coordinatorHandle !== from
        ) {
          inferredRunId = undefined;
        }
      }
      if (inferredRunId) {
        run = this.host.store.requireRun(inferredRunId);
        if (run.status !== 'active') {
          run = this.host.store.updateRunStatus(run.id, 'active');
        }
      } else {
        const callerPane = callerStatus || this.host.isActiveSessionCoordinator(from) ? from : undefined;
        run = this.host.runCreate({
          objective: input.taskTitle?.trim() || input.spec.trim().slice(0, 120),
          from,
          paneId: callerPane,
        }).run;
      }
      createdTask = true;
      task = this.host.store.createTask({
        singleShot: true,
        runId: run.id,
        spec: input.spec.trim(),
        ...(normalizedInputContext ? { taskContext: normalizedInputContext } : {}),
        taskTitle: input.taskTitle,
        displayName: input.displayName,
        deps: input.deps,
      codeDeps: input.codeDeps,
        priority: input.priority,
      });
    } else {
      throw new OrchestrationError(
        'invalid_argument',
        'worker-start requires either --task <taskId>, --spec "<spec>", or --retry-of <dispatchId>.'
      );
    }

    if (task.workerLaunchIntent) {
      throw new OrchestrationError('task_not_ready', `Task ${task.id} already has an unfinished Worker launch. Check the launch before retrying.`);
    }
    if (task.status !== 'ready') {
      throw new OrchestrationError(
        'task_not_ready',
        `Task ${task.id} is ${task.status}; only ready tasks can be started.`
      );
    }

    const parentPaneId = callerStatus || this.host.isActiveSessionCoordinator(from)
      ? from
      : (callerDispatch?.assigneePaneId ?? run.coordinatorPaneId ?? null);
    const parentTerminal = parentPaneId ? this.host.terminalTracker?.getTerminal(parentPaneId) : null;
    const baseCwd =
      input.cwd?.trim() ||
      task.worktreePath ||
      callerDispatch?.worktreePath ||
      input.callerCwd?.trim() ||
      parentTerminal?.cwd ||
      (parentPaneId ? this.host.sessionCoordinator(parentPaneId)?.cwd : undefined) ||
      this.host.getDefaultCwd?.() ||
      process.cwd();

    if (reusingTerminal) {
      const mismatch = this.host.paneMismatch(reusingTerminal, task.worktreePath ?? baseCwd, launchConfig.cliId);
      if (mismatch) {
        if (createdTask) this.host.failTaskIfReady(task.id);
        throw new OrchestrationError('terminal_unavailable', mismatch);
      }
    }
    const reusingTerminalCwd = reusingTerminal
      ? this.host.terminalTracker?.getTerminal(reusingTerminal)?.cwd
      : undefined;

    let effectiveBaseBranch = input.baseBranch;
    if (
      !detachedReview &&
      !effectiveBaseBranch?.trim() &&
      this.host.integration.isRunIntegrationBranchLive(run) &&
      run.integrationBranch &&
      run.integrationRepoRootPath
    ) {
      const [sameRepo, branchOid] = await Promise.all([
        isSameGitRepo(baseCwd, run.integrationRepoRootPath),
        resolveBranchRefOid(run.integrationRepoRootPath, run.integrationBranch),
      ]);
      if (sameRepo && branchOid) {
        effectiveBaseBranch = run.integrationBranch;
      }
    }

    const approvedQueueLaunch = task.queuedLaunch?.state === 'claimed' && this.host.delegation.claimedLaunches.has(task.id);
    let launchId: string | undefined;
    const reserveLaunch = async (plan: Parameters<typeof this.host.store.beginWorkerLaunch>[1]) => {
      launchId = this.host.store.beginWorkerLaunch(task.id, plan, approvedQueueLaunch);
      await this.host.store.flushDurable();
    };
    const parkLaunch = () => {
      if (!launchId) return;
      this.host.store.parkWorkerLaunch(task.id, launchId);
      this.host.emitChanged('task:launch-interrupted', run.id);
    };
    const reviewPlan = detachedReview;
    let placement: Awaited<ReturnType<typeof prepareWorkerWorktreePlacement>>;
    try {
      if (reviewPlan) {
        const { worktreePath } = await createDetachedReviewWorktree({
          ...reviewPlan,
          beforeWorktreeCreate: path => reserveLaunch({ cwd: path, worktreePath: path, branch: null, repoRootPath: reviewPlan.mainRepoRoot }),
        });
        placement = {
          cwd: worktreePath, worktreePath, branch: null,
          baseCommit: reviewRunBaseCommit ?? reviewBaseCommit ?? reviewTarget?.baseCommit ?? null,
          ownsWorktree: true, ownsBranch: false, repoRootPath: reviewPlan.mainRepoRoot,
        };
      } else {
        placement = await prepareWorkerWorktreePlacement({
          baseCwd: reviewTarget?.worktreePath ?? baseCwd,
          taskId: task.id,
          taskTitle: task.taskTitle,
          name: input.name,
          worktree: reviewTarget ? false : input.worktree,
          noWorktree: reviewTarget ? true : input.noWorktree,
          branch: input.branch,
          baseBranch: effectiveBaseBranch,
          reusingTerminalCwd,
          beforeWorktreeCreate: reserveLaunch,
        });
      }
    } catch (error) {
      parkLaunch();
      throw error;
    }

    try {
      await this.host.verifyCodeInputs(task, placement.cwd);
    } catch (error) {
      parkLaunch();
      if (placement.ownsWorktree) await this.rollbackWorkerResources(undefined, placement.worktreePath);
      if (createdTask) this.host.failTaskIfReady(task.id);
      throw error;
    }
    // A run a session coordinates runs every non-reused task of a headless-capable driver as a
    // headless Worker, even when the Codex pilot setting is off; terminal-coordinated runs keep the
    // read-only Codex pilot gate. A driver that cannot enforce the task's policy keeps a terminal.
    const runIsSessionCoordinated =
      AGENT_SESSION_ID.test(run.coordinatorPaneId ?? '') || this.host.isActiveSessionCoordinator(from);
    const readOnlyTask = input.readOnly === true || input.policy === 'read-only' || Boolean(reviewTarget || reviewRunTarget);
    const explicitReadOnly = input.policy === 'read-only';
    const workerPolicy: AgentSessionPolicy = readOnlyTask ? 'read-only' : input.policy ?? 'workspace-write';
    const rejectBeforeLaunch = async (message: string, data?: Record<string, unknown>): Promise<never> => {
      parkLaunch();
      if (placement.ownsWorktree && placement.worktreePath) await this.rollbackWorkerResources(undefined, placement.worktreePath);
      if (createdTask) this.host.failTaskIfReady(task.id);
      throw new OrchestrationError('operation_rejected', message, { cliId: launchConfig.cliId, ...data });
    };
    if (!reusingTerminal && runIsSessionCoordinated && isHeadlessWorkerDriver(launchConfig.cliId)) {
      // An explicit control the driver cannot enforce is refused; an implied read-only tier keeps a terminal.
      const unsupported = headlessWorkerControlsError(launchConfig.cliId, {
        ...(input.policy !== undefined ? { policy: input.policy } : {}),
        ...(input.network !== undefined ? { network: input.network } : {}),
      });
      if (unsupported) await rejectBeforeLaunch(unsupported);
    }
    const headlessCli = !reusingTerminal && headlessWorkerSupports(launchConfig.cliId, workerPolicy)
      ? launchConfig.cliId as HeadlessWorkerDriver : null;
    const usePilot = headlessCli === 'codex'
      ? Boolean(this.host.codexPilot && (runIsSessionCoordinated || (readOnlyTask && this.host.codexPilot.enabled())))
      : Boolean(headlessCli && runIsSessionCoordinated && this.host.headlessWorkers &&
        this.host.headlessWorkers.available?.(headlessCli) !== false);
    const ptyEnforcesReadOnly = !reusingTerminal && launchConfig.cliId === 'codex' && readOnlyTask && (usePilot || explicitReadOnly);
    if (explicitReadOnly && !(usePilot && headlessCli) && !ptyEnforcesReadOnly) {
      const reason = reusingTerminal
        ? `Reused terminal ${reusingTerminal} cannot enforce the read-only policy.`
        : isHeadlessWorkerDriver(launchConfig.cliId)
          ? headlessWorkerControlsError(launchConfig.cliId, { policy: 'read-only' }) ??
            `${HEADLESS_DRIVER_LABELS[launchConfig.cliId]} cannot run in a read-only sandbox for this run.`
          : `${launchConfig.cliId} Workers run in a plain terminal and cannot enforce the read-only policy.`;
      await rejectBeforeLaunch(reason, { policy: 'read-only', retryableAutoFallback: !reusingTerminal });
    }
    const coordinatorSession =
      (run.coordinatorPaneId && this.host.isActiveSessionCoordinator(run.coordinatorPaneId)
        ? this.host.sessionCoordinator(run.coordinatorPaneId)
        : null) ??
      (this.host.isActiveSessionCoordinator(from) ? this.host.sessionCoordinator(from) : null);
    // Inherited network access is dropped on drivers that cannot sandbox it per turn.
    const workerNetwork = !reviewTarget && !reviewRunTarget && Boolean(headlessCli && driverCapabilities(headlessCli).network) &&
      (input.network ?? (runIsSessionCoordinated && Boolean(coordinatorSession?.network)));
    const allowSubWorkers = input.allowSubWorkers === true;
    if (!launchId) {
      await reserveLaunch({ cwd: placement.cwd, worktreePath: null, branch: null, repoRootPath: placement.repoRootPath })
        .catch(error => { parkLaunch(); throw error; });
    }
    const pilot = usePilot && headlessCli
      ? await this.openCodexWorker(headlessCli, placement.cwd ?? process.cwd(), launchConfig.model, {
          policy: workerPolicy,
          network: workerNetwork,
          allowSubWorkers,
        }).catch(error => { parkLaunch(); throw error; })
      : null;

    const spawnPane = async (): Promise<string> => {
      let refused = false;
      try {
        const spawned = await this.host.spawnWorkerPty!({
          runId: run.id,
          task,
          cliId: launchConfig.cliId,
          cwd: placement.cwd,
          extraArgs: ptyEnforcesReadOnly
            ? [...launchConfig.extraArgs, '--sandbox', 'read-only', '--ask-for-approval', 'on-request']
            : launchConfig.extraArgs,
        });
        if (!spawned) {
          refused = true;
          if (launchId) {
            let cleared = !placement.ownsWorktree;
            if (placement.ownsWorktree && placement.worktreePath) {
              const removed = await removeOwnedWorkerWorktree({
                worktreePath: placement.worktreePath,
                repoRootPath: placement.repoRootPath,
                deleteBranch: placement.ownsBranch ? placement.branch : null,
                expectedBranchOid: placement.baseCommit,
                allowSquashCasDelete: true,
              }).catch(() => null);
              cleared = Boolean(removed?.removed && (!placement.ownsBranch || removed.removedBranch));
            }
            if (cleared) {
              this.host.store.abandonUnstartedWorkerLaunch(task.id, launchId);
              launchId = undefined;
            }
          }
          throw new OrchestrationError(
            'terminal_unavailable',
            `Failed to spawn worker terminal for CLI "${launchConfig.cliId}".`,
            { taskId: task.id, cliId: launchConfig.cliId }
          );
        }
        this.host.exitedPanes.delete(spawned.ptyId);
        return spawned.ptyId;
      } catch (err) {
        // A thrown spawn can leave a live terminal; keep its workspace for reconciliation.
        parkLaunch();
        if (createdTask) this.host.failTaskIfReady(task.id);
        throw new OrchestrationError(
          err instanceof OrchestrationError ? err.code : 'terminal_unavailable',
          err instanceof Error ? err.message : String(err),
          {
            ...(err instanceof OrchestrationError ? err.data : undefined),
            taskId: task.id, cliId: launchConfig.cliId,
            ...(!refused || launchId ? { launchNeedsReconciliation: true } : {}),
          }
        );
      }
    };

    let ptyId = pilot ? null : reusingTerminal ?? await spawnPane();
    let ownsPane = !pilot && !reusingTerminal;
    const enforcedReadOnly = Boolean(pilot && workerPolicy === 'read-only') || (!pilot && ptyEnforcesReadOnly);
    let ctx: OrchestrationDispatchRecord;
    try {
      ctx = this.host.store.createDispatchContext({
        approvedQueueLaunch,
        workerLaunchIntentId: launchId,
        taskId: task.id,
        assigneeHandle: pilot?.id ?? ptyId!,
        assigneePaneId: ptyId,
        ...(pilot ? {
          providerSessionId: pilot.sessionId, providerCwd: pilot.cwd, workerPolicy, workerNetwork, allowSubWorkers,
        } : {}),
        readOnly: enforcedReadOnly,
        creator: from,
        creatorRunId: run.id,
        creatorDispatchId: callerDispatch?.id ?? null,
        parentDepth: this.host.resolveCallerDepth(from),
        parentPaneId,
        worktreePath: placement.worktreePath,
        branch: placement.branch,
        baseCommit: placement.baseCommit,
        repoRootPath: placement.repoRootPath,
        ownsWorktree: placement.ownsWorktree,
        taskKind: input.taskKind ?? (readOnlyTask ? 'research' : undefined),
        ownsBranch: placement.ownsBranch,
        isDetachedReviewWorktree: Boolean(reviewPlan),
        reviewOfDispatchId: reviewTarget?.id ?? null,
        reviewOfRunId: reviewRunTarget?.id ?? null,
        reviewFocus: input.reviewFocus?.trim() || null,
        reviewBatchId,
        reviewSnapshotOid,
        reviewBaseCommit: reviewRunBaseCommit ?? reviewBaseCommit,
        ...(reviewTarget || reviewRunTarget ? { reviewRound: reviewRoundForTarget } : {}),
        ownsPane,
        cliId: launchConfig.cliId,
        model: launchConfig.model,
        effort: launchConfig.effort,
        processGeneration: 1,
        retained: Boolean(input.keepOpen),
        maxDepth: this.host.maxDepth,
      });
      launchId = undefined;
      if (singleCliReview) this.host.store.appendObservationFact({ runId: ctx.runId, dispatchId: ctx.id,
        workerId: ctx.assigneeHandle, kind: 'single_cli_review', data: { cliId: launchConfig.cliId, hostId: 'local', actor: 'orchestrator' } });
      if (reviewTarget) {
        const latestTarget = this.host.store.getDispatchContext(reviewTarget.id);
        const alreadyRejectedSameBatch =
          Boolean(reviewBatchId) &&
          latestTarget?.reviewBatchId === reviewBatchId &&
          (latestTarget.reviewStatus === 'rejected' || latestTarget.reviewStatus === 'escalated');
        this.host.store.updateDispatchReviewState(reviewTarget.id, {
          reviewStatus: alreadyRejectedSameBatch ? latestTarget!.reviewStatus : 'pending',
          reviewRound: reviewRoundForTarget,
          reviewBatchId,
          reviewSnapshotOid,
          reviewBaseCommit,
        });
      }
      if (reviewRunTarget) {
        const latestRunTarget = this.host.store.getRun(reviewRunTarget.id);
        const alreadyRejectedSameRunBatch =
          Boolean(reviewBatchId) &&
          latestRunTarget?.runReviewBatchId === reviewBatchId &&
          (latestRunTarget.runReviewStatus === 'rejected' || latestRunTarget.runReviewStatus === 'escalated');
        this.host.store.updateRunReviewState(reviewRunTarget.id, {
          runReviewStatus: alreadyRejectedSameRunBatch ? latestRunTarget!.runReviewStatus : 'pending',
          runReviewRound: reviewRoundForTarget,
          runReviewBatchId: reviewBatchId,
          runReviewSnapshotOid: reviewSnapshotOid,
          runReviewBaseCommit: reviewRunBaseCommit,
        });
      }
    } catch (err) {
      parkLaunch();
      if (pilot) await pilot.session.close();
      await this.rollbackWorkerResources(
        ownsPane ? ptyId ?? undefined : undefined,
        placement.ownsWorktree ? placement.worktreePath : null,
      );
      if (createdTask) this.host.failTaskIfReady(task.id);
      throw err;
    }

    const announcePane = (id: string) => {
      this.host.emitPaneSpawned({
        ptyId: id,
        runId: run.id,
        taskId: task.id,
        dispatchId: ctx.id,
        parentPaneId,
        cwd: placement.cwd,
        worktreePath: placement.worktreePath,
        branch: placement.branch,
        cliId: launchConfig.cliId,
        ownsWorktree: placement.ownsWorktree,
        ownsPane: true,
        displayName: task.displayName ?? null,
        taskTitle: task.taskTitle,
      });
    };
    const coordinatorHandle = callerDispatch ? `dispatch:${callerDispatch.id}` : `run:${run.id}`;
    const effectiveMcpEnabled =
      input.mcpEnabled ?? this.host.isMcpEnabledForCliDep?.(launchConfig.cliId) ?? false;
    const preambleRole =
      (input.role ?? input.displayName)?.trim().replace(/^@+/, '') || null;
    if (normalizedInputContext && (input.taskId || input.retryOfDispatchId)) {
      task = this.host.store.mergeTaskContext(task.id, normalizedInputContext);
    }
    const makePreamble = () => {
      const effectiveReadOnly = ctx.executionMode === 'codex-app-server'
        ? ctx.workerPolicy === 'read-only'
        : ctx.readOnly === true;
      return this.host.buildWorkerDispatchBrief({
        taskId: task.id,
        dispatchId: ctx.id,
        runId: run.id,
        taskSpec: task.spec,
        taskContext: task.taskContext,
        coordinatorHandle,
        workerHandle: ctx.assigneeHandle,
        worktreePath: placement.worktreePath,
        branch: placement.branch,
        canDispatchSubWorkers: (ctx.executionMode !== 'codex-app-server' || ctx.allowSubWorkers === true) &&
          ctx.depth < this.host.maxDepth,
        mcpEnabled: ctx.executionMode === 'codex-app-server' || effectiveMcpEnabled,
        headless: ctx.executionMode === 'codex-app-server',
        leaveUncommitted: ctx.executionMode === 'codex-app-server' && workerPolicy !== 'read-only',
        role: preambleRole,
        reviewer: Boolean(ctx.reviewOfDispatchId || ctx.reviewOfRunId),
        readOnly: effectiveReadOnly,
        readOnlyIntent: readOnlyTask,
      });
    };

    let preamble = makePreamble();
    // Transfer the durable intent to the dispatch before crossing either prompt transport.
    await this.host.store.flushDurable();
    if (ownsPane && ptyId) announcePane(ptyId);
    if (task.queuedLaunch || task.codeDeps?.length) {
      try {
        await this.host.verifyCodeInputs(task, placement.cwd);
      } catch (error) {
        if (pilot) await pilot.session.close();
        await this.rollbackWorkerResources(ownsPane ? ptyId ?? undefined : undefined, placement.ownsWorktree ? placement.worktreePath : null);
        this.host.store.failDispatch(ctx.id, 'Worker launch preflight failed before submission', { forceFailTask: true });
        throw error;
      }
    }
    let acceptedByCodex = false;
    if (pilot) {
      const outcome = await this.submitCodexTurn(ctx, pilot.session, preamble);
      if (outcome.status === 'not_accepted') {
        await pilot.session.close();
        if (this.host.disposed) throw new OrchestrationError('operation_rejected', 'Orchestration is closing.');
        if (explicitReadOnly && !ptyEnforcesReadOnly) {
          this.failCodexDispatch(ctx.id, 'not_accepted', outcome.reason);
          await this.rollbackWorkerResources(undefined, placement.ownsWorktree ? placement.worktreePath : null);
          throw new OrchestrationError(
            'operation_rejected',
            `${HEADLESS_DRIVER_LABELS[headlessCli!]} read-only session was not accepted and cannot fall back to an unsandboxed terminal.`,
            { cliId: launchConfig.cliId, policy: 'read-only', retryableAutoFallback: true },
          );
        }
        try {
          ptyId = await spawnPane();
          ctx = this.host.store.switchUnacceptedCodexDispatchToPane(ctx.id, ptyId, { readOnly: ptyEnforcesReadOnly });
        } catch (error) {
          if (ptyId) await this.rollbackWorkerResources(ptyId);
          this.failCodexDispatch(ctx.id, 'not_accepted', outcome.reason);
          throw error;
        }
        ownsPane = true;
        this.host.store.cleanupDispatchBrief(ctx.id);
        preamble = makePreamble();
        await this.host.store.flushDurable();
        announcePane(ptyId);
      } else if (outcome.status === 'unknown_acceptance') {
        await pilot.session.close();
        throw new OrchestrationError('prompt_delivery_failed', `${HEADLESS_DRIVER_LABELS[headlessCli!]} turn acceptance is unknown. Check Worker output before retrying.`, {
          dispatchId: ctx.id, taskId: task.id, acceptance: outcome.status,
        });
      } else {
        acceptedByCodex = true;
        this.host.emitPaneSpawned({
          ptyId: pilot.id, runId: run.id, taskId: task.id, dispatchId: ctx.id, parentPaneId,
          cwd: placement.cwd, worktreePath: placement.worktreePath, branch: placement.branch,
          cliId: launchConfig.cliId, ownsWorktree: placement.ownsWorktree, ownsPane: false,
          displayName: task.displayName ?? null, taskTitle: task.taskTitle, headless: true,
        });
      }
    }

    if (reusingTerminal) {
      const mismatch = this.host.paneMismatch(reusingTerminal, placement.cwd, launchConfig.cliId);
      if (mismatch) {
        this.host.store.failDispatch(ctx.id, mismatch, { forceFailTask: true });
        throw new OrchestrationError('terminal_unavailable', mismatch);
      }
    }
    const delivery = acceptedByCodex ? null : await this.host.deliverAndObserveDispatchTurn(ctx.id, {
      ptyId: ptyId!,
      prompt: preamble,
      submit: true,
    });

    if (delivery && !delivery.ok) {
      const reason = delivery.error ?? `Failed to deliver worker prompt to ${ptyId}`;
      this.host.store.failDispatch(ctx.id, reason);
      if (ctx.reviewOfDispatchId || ctx.reviewOfRunId) {
        this.host.store.updateDispatchReviewState(ctx.id, { reviewStatus: 'rejected' });
        this.host.failTaskIfReady(task.id);
        this.host.review.reconcileAnyReviewBatch(ctx.id, {
          overrideVerdict: 'reject',
          failedReason: 'Reviewer prompt delivery failed',
        });
      }
      const closed = await this.rollbackWorkerResources(
        ownsPane ? ptyId ?? undefined : undefined,
        placement.ownsWorktree ? placement.worktreePath : null,
      );
      if (closed && ownsPane && ptyId) {
        this.host.emitPaneClosed({ ptyId, runId: run.id, taskId: task.id, dispatchId: ctx.id });
      }
      this.host.emitChanged('dispatch:failed', run.id);
      throw new OrchestrationError('prompt_delivery_failed', reason, {
        dispatchId: ctx.id,
        taskId: task.id,
        ptyId,
      });
    }

    const updatedCtx = delivery
      ? this.host.store.updateDispatchObservation(ctx.id, delivery.startObservation, {
        reason: delivery.observationReason ?? null,
        refreshHeartbeat:
          delivery.startObservation === 'observed' ||
          delivery.startObservation === 'queued' ||
          delivery.startObservation === 'permission',
        ...(delivery.promptDeferred ? {} : { promptSent: true }),
      }) ?? ctx
      : this.host.store.getDispatchContext(ctx.id)?.stage === 'awaiting_review' ? this.host.store.getDispatchContext(ctx.id)!
      : this.host.store.updateDispatchObservation(ctx.id, 'observed', { refreshHeartbeat: true, promptSent: true }) ?? ctx;

    const briefFromRole = callerDispatch
      ? this.host.delegation.resolveRoleNameForDispatch(callerDispatch).toLowerCase() || 'worker'
      : 'coordinator';
    const briefWorkerRole =
      (input.role ?? input.displayName)?.trim().replace(/^@+/, '').toLowerCase() ||
      this.host.delegation.resolveRoleNameForDispatch(ctx).toLowerCase() ||
      ctx.id;
    const auditMsg = this.host.store.insertMessage({
      runId: run.id,
      from,
      to: `dispatch:${ctx.id}`,
      type: 'dispatch',
      subject: `Started worker for ${task.id}`,
      body: this.host.store.redactDispatchCredentials(preamble),
      fromRole: briefFromRole,
      mentions: briefWorkerRole ? [briefWorkerRole] : undefined,
      kind: 'brief',
    });
    this.host.store.markAsReadAndDelivered([auditMsg.id]);
    if (typeof auditMsg.boardSeq === 'number') {
      if (briefWorkerRole) {
        this.host.store.advanceMemberCursor(run.id, briefWorkerRole, {
          lastReadSeq: auditMsg.boardSeq,
          lastDeliveredSeq: auditMsg.boardSeq,
        });
      }
      this.host.store.advanceMemberCursor(run.id, briefFromRole, {
        lastPostSeq: auditMsg.boardSeq,
      });
    }

    this.host.emitChanged('worker:started', run.id);
    return {
      dispatch: this.host.store.getDispatchContext(ctx.id) ?? updatedCtx,
      task: this.host.store.requireTask(task.id),
      run: this.host.store.requireRun(run.id),
      ptyId,
      worktreePath: placement.worktreePath,
      branch: placement.branch,
      ownsWorktree: placement.ownsWorktree,
      ownsPane,
      cliId: launchConfig.cliId,
      model: launchConfig.model,
      effort: launchConfig.effort,
      injected: true,
      ...(typeof auditMsg.boardSeq === 'number' ? { briefBoardSeq: auditMsg.boardSeq } : {}),
    };
  }

  /** Starts a headless Worker on `cliId`'s native protocol; null when it could not start, before any turn. */
  private async openCodexWorker(
    cliId: HeadlessWorkerDriver, cwd: string, model: string | null, options: HeadlessWorkerControls,
    resume?: { workerId: string; sessionId?: string },
  ) {
    const codexPilot = this.host.codexPilot;
    const headlessWorkers = this.host.headlessWorkers;
    if (this.host.disposed || (cliId === 'codex' ? !codexPilot : !headlessWorkers)) return null;
    const id = resume?.workerId ?? `${cliId}-worker-${randomUUID()}`;
    const launchOptions = { ...options, ...(resume?.sessionId ? { resumeSessionId: resume.sessionId } : {}) };
    let session: AgentSessionDriver | undefined;
    const timeline = this.host.createWorkerTimeline(
      id, cliId, model, { policy: options.policy, network: options.network }, (text) => session?.redactText(text) ?? text,
    );
    this.codexWorkerControls.set(id, { ...options });
    try {
      const launch = (events: AgentSessionEvents): AgentSessionDriver => cliId === 'codex'
        ? codexPilot!.launch(id, cwd, events, launchOptions)
        : headlessWorkers!.launch(cliId, id, cwd, events, launchOptions);
      session = launch({
        onGoalChanged: (goal) => {
          if (goal?.status === 'usageLimited' || goal?.status === 'budgetLimited') {
            this.workerGoalLimits.set(id, goal.status);
          } else {
            this.workerGoalLimits.delete(id);
          }
        },
        onTimeline: (dispatchId, event) => {
          if (timeline.activeTurn?.dispatchId === dispatchId) timeline.apply(event);
        },
        onTurnStarted: (dispatchId) => {
          const waiting = this.host.approvals.hasOpenApprovalForDispatch(dispatchId);
          const asking = this.host.nativeQuestions.hasOpenQuestionForDispatch(dispatchId);
          const updated = this.host.store.updateDispatchObservation(dispatchId, waiting ? 'permission' : 'observed', {
            promptSent: true, refreshHeartbeat: true,
          });
          if (updated && !waiting && !asking) this.host.store.updateDispatchStage(dispatchId, 'working');
          if (updated) {
            this.host.store.appendObservationFact({
              runId: updated.runId, dispatchId, workerId: id, kind: 'turn_started',
              data: { providerSessionId: session?.sessionId ?? null, waitingForPermission: waiting },
            });
          }
          if (updated) this.host.emitChanged('worker:turn-started', updated.runId);
        },
        onTurnCompleted: (dispatchId, result) => {
          this.codexWorkerActivity.set(id, this.host.clock());
          this.completeCodexTurn(id, cwd, dispatchId, result);
        },
        onRequest: async (dispatchId, request) => {
          const dispatch = this.host.store.getDispatchContext(dispatchId);
          if (!dispatch || dispatch.assigneeHandle !== id) return { decision: 'decline' };
          if (request.kind === 'question') {
            this.host.store.appendObservationFact({
              runId: dispatch.runId, dispatchId, workerId: id, kind: 'native_question',
              data: { status: 'requested', method: request.method, questions: request.questions?.length ?? 0 },
            });
            return this.host.nativeQuestions.holdQuestion(dispatch, {
              provider: headlessWorkerDriver(id) ?? dispatch.cliId ?? 'codex',
              method: request.method,
              questions: request.questions ?? [],
              signal: request.signal,
              redact: (text) => session?.redactText(text) ?? text,
            });
          }
          // Anything that is neither a question nor an approval fails closed.
          if (request.kind !== 'approval') return { decision: 'decline' };
          const answer = await this.host.approvals.holdCodexRequest(dispatch, {
            ...request,
            redact: (text) => session?.redactText(text) ?? text,
          });
          return answer.allow ? { decision: 'accept' } : { decision: 'decline', ...(answer.reason ? { reason: answer.reason } : {}) };
        },
        onExit: (reason, exitCode) => {
          const dispatchId = session?.latestTurnKey;
          if (session && dispatchId) this.archiveCodexOutput(session, dispatchId);
          timeline.endActiveTurn(session?.closing ? 'interrupted' : 'failed', reason);
          timeline.setMeta({ alive: false });
          this.host.archiveWorkerTimeline(id, dispatchId);
          this.host.workerTimelines.delete(id);
          this.codexWorkers.delete(id);
          this.workerGoalLimits.delete(id);
          this.codexMailbox.delete(id);
          this.codexWorkerControls.delete(id);
          this.codexWorkerActivity.delete(id);
          const wentDormant = this.dormantClosing.delete(id);
          this.host.store.releaseResumeClaims(id);
          this.host.approvals.cancelForPane(id, reason);
          this.host.nativeQuestions.cancelForWorker(id, reason);
          this.host.waiters.cancel(id);
          this.host.waiters.cancelConsumer(id);
          const announced = Boolean(dispatchId && !this.codexSubmitting.has(dispatchId) &&
            this.handleCodexExit(dispatchId, reason, exitCode));
          const exited = !announced && dispatchId ? this.host.store.getDispatchContext(dispatchId) : undefined;
          if (exited && wentDormant) {
            this.host.store.appendObservationFact({
              runId: exited.runId, dispatchId: exited.id, workerId: id, kind: 'dormant',
              data: { providerSessionId: exited.providerSessionId ?? null, cwd: exited.providerCwd ?? exited.worktreePath ?? null },
            });
          }
          if (exited) this.host.emitChanged(wentDormant ? 'worker:dormant' : 'worker:exited', exited.runId);
        },
      });
      this.codexWorkers.set(id, session);
      const sessionId = await session.open({
        cwd, model, policy: options.policy, network: options.network, ...(resume?.sessionId ? { resumeSessionId: resume.sessionId } : {}),
      });
      if (!session.alive || this.host.disposed) throw new Error(`${HEADLESS_DRIVER_LABELS[cliId]} closed during initialization`);
      if (resume?.sessionId && sessionId !== resume.sessionId) throw new Error(`${HEADLESS_DRIVER_LABELS[cliId]} resumed a different conversation`);
      if (session.pid) this.lastWorkerPid.set(id, session.pid);
      timeline.setMeta({ providerSessionId: sessionId });
      this.codexWorkerActivity.set(id, this.host.clock());
      return { id, session, sessionId, cwd };
    } catch (error) {
      // No turn was sent, so PTY fallback can safely proceed after process teardown.
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[orchestration] ${HEADLESS_DRIVER_LABELS[cliId]} headless Worker startup failed:`, session ? session.redactText(reason) : reason);
      this.codexWorkers.delete(id);
      this.workerGoalLimits.delete(id);
      this.codexWorkerControls.delete(id);
      this.codexWorkerActivity.delete(id);
      await session?.close();
      this.host.workerTimelines.delete(id);
      return null;
    }
  }

  private archiveCodexOutput(session: AgentSessionDriver, dispatchId: string): void {
    const result = session.read(dispatchId, 0, undefined, true);
    if (result) this.host.store.archiveDispatchOutput(dispatchId, result.text);
  }

  private publishCodexStatus(
    dispatch: OrchestrationDispatchRecord, subject: string, body: string, payload: Record<string, unknown>,
  ): void {
    const to = this.host.resolveActiveParentMailbox(dispatch);
    this.host.store.insertMessage({
      runId: dispatch.runId, from: `dispatch:${dispatch.id}`, to,
      type: 'status', subject, body: this.host.store.redactDispatchCredentials(body),
      payload: this.host.store.redactDispatchCredentials(JSON.stringify({ dispatchId: dispatch.id, ...payload })),
      mentions: ['coordinator'], kind: 'post',
    });
    this.host.notifyTargetAndAliases(to, 'status');
    this.host.emitChanged('dispatch:codex-status', dispatch.runId);
  }

  private completeCodexTurn(workerId: string, cwd: string, dispatchId: string, result: AgentTurnResult): void {
    const session = this.codexWorkers.get(workerId);
    if (session) this.archiveCodexOutput(session, dispatchId);
    const label = this.headlessLabel(workerId);
    this.host.approvals.cancelForDispatch(dispatchId, `${label} turn ended`);
    this.host.nativeQuestions.cancelForDispatch(dispatchId, `${label} turn ended`);
    const timeline = this.host.workerTimelines.get(workerId);
    const status: WorkerTimelineTurnStatus = result.stopReason === 'completed' ? 'completed'
      : result.stopReason === 'interrupted' ? 'interrupted' : 'failed';
    timeline?.completeTurn({
      turnId: result.turnId, status, stopReason: result.stopReason, usage: result.usage, error: result.error,
    });
    this.host.store.recordCodexTurn(dispatchId, result);
    const turnRunId = this.host.store.getDispatchContext(dispatchId)?.runId;
    if (turnRunId) {
      this.host.store.appendObservationFact({
        runId: turnRunId, dispatchId, workerId, kind: 'turn_completed',
        data: { turnId: result.turnId, stopReason: result.stopReason, error: result.error },
      });
    }
    this.host.archiveWorkerTimeline(workerId, dispatchId);
    const dispatch = this.host.store.getDispatchContext(dispatchId);
    if (!dispatch || !ACTIVE_DISPATCH_STATUSES.has(dispatch.status)) return;
    const announce = (diff: string | null) => {
      if (this.host.disposed) return;
      const current = this.host.store.getDispatchContext(dispatchId);
      if (!current || !ACTIVE_DISPATCH_STATUSES.has(current.status) || current.codexTurn?.turnId !== result.turnId) return;
      if (diff !== result.diff) this.host.store.recordCodexTurn(dispatchId, { ...result, diff }, false);
      const liveTimeline = this.host.workerTimelines.get(workerId);
      liveTimeline?.addSettlement(dispatchId, {
        settlement: 'turn_pending_confirmation', stopReason: result.stopReason, outcome: null, verdict: null,
        findings: [], summary: result.finalText.slice(0, 4_000), diff,
        diffSource: diff === null ? null : result.diff !== null ? 'provider' : 'git',
      });
      this.host.archiveWorkerTimeline(workerId, dispatchId);
      this.publishCodexStatus(current, `${label} turn ended; result pending confirmation`,
        `${label} turn ${result.stopReason} without a recorded report_done. Read the Worker output and diff evidence before deciding what to do.\n\n${result.finalText.slice(0, 4_000)}`,
        { turnId: result.turnId, stopReason: result.stopReason, error: result.error, usage: result.usage, diff });
      this.deliverCodexMailbox(workerId);
    };
    if (result.diff !== null) {
      announce(result.diff);
    } else if (!this.host.disposed) {
      // Working-tree files can contain Worker credentials; redact before the diff is stored or published.
      const redactDiff = (diff: string) => this.host.store.redactDispatchCredentials(session?.redactText(diff) ?? diff);
      const task: Promise<void> = Promise.all([
        runGitCommand(['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--'], {
          cwd, readOnly: true, maxBytes: 128 * 1024, timeoutMs: 3_000,
        }),
        runGitCommand(['ls-files', '--others', '--exclude-standard', '-z'], {
          cwd, readOnly: true, maxBytes: 32 * 1024, timeoutMs: 3_000,
        }),
      ]).then(([git, untracked]) => {
        if (git.exitCode !== 0) {
          announce(null);
          return;
        }
        const rawUntracked = untracked.exitCode === 0 || untracked.truncated ? untracked.stdout : '';
        const safeUntracked = untracked.truncated
          ? rawUntracked.slice(0, Math.max(0, rawUntracked.lastIndexOf('\0')))
          : rawUntracked;
        const untrackedPaths = safeUntracked.split('\0').filter(Boolean);
        const untrackedDiff = untrackedPaths
          .map((file) => `diff --git a/${file} b/${file}\nnew file (untracked)\n--- /dev/null\n+++ b/${file}`)
          .join('\n');
        const combined = untrackedPaths.length === 0
          ? git.stdout
          : `${[git.stdout.trimEnd(), untrackedDiff].filter(Boolean).join('\n')}\n`;
        announce(redactDiff(combined));
      }, () => announce(null)).finally(() => {
        this.pendingCodexTurnDiffs.delete(task);
      });
      this.pendingCodexTurnDiffs.add(task);
    }
  }

  private failCodexDispatch(dispatchId: string, failure: 'not_accepted' | 'unknown_acceptance', reason: string): void {
    const dispatch = this.host.store.getDispatchContext(dispatchId);
    if (!dispatch || !ACTIVE_DISPATCH_STATUSES.has(dispatch.status)) return;
    if (failure === 'unknown_acceptance') return; // submitCodexTurn has already parked and archived it.
    const label = this.headlessLabel(dispatch.assigneeHandle);
    this.host.store.recordCodexDeliveryFailure(dispatchId, failure);
    this.host.store.failDispatch(dispatchId, `${label} ${failure}`, {
      forceFailTask: true, summary: this.host.store.redactDispatchCredentials(reason),
    });
    this.cleanupCodexDispatch(dispatch, `${label} delivery ${failure}`);
    this.publishCodexStatus(dispatch, `${label} delivery: ${failure}`, reason, { acceptance: failure });
  }

  private cleanupCodexDispatch(dispatch: OrchestrationDispatchRecord, reason: string): void {
    this.host.approvals.cancelForDispatch(dispatch.id, reason);
    this.host.nativeQuestions.cancelForDispatch(dispatch.id, reason);
    this.host.waiters.cancel(`dispatch:${dispatch.id}`);
    this.host.waiters.notifyPrefix(`question:${dispatch.id}:`, 'status');
    this.host.store.cleanupDispatchBrief(dispatch.id);
    if (dispatch.reviewOfDispatchId || dispatch.reviewOfRunId) {
      this.host.store.updateDispatchReviewState(dispatch.id, { reviewStatus: 'rejected' });
      this.host.review.reconcileAnyReviewBatch(dispatch.id, { overrideVerdict: 'reject', failedReason: reason });
    }
  }

  private handleCodexExit(dispatchId: string, reason: string, exitCode: number | null): boolean {
    const dispatch = this.host.store.getDispatchContext(dispatchId);
    if (!dispatch?.promptSentAt || dispatch.stage === 'needs_reconciliation' || !ACTIVE_DISPATCH_STATUSES.has(dispatch.status)) return false;
    if (exitCode === 0 && dispatch.stage === 'awaiting_review') return false;
    const label = this.headlessLabel(dispatch.assigneeHandle);
    this.host.store.failDispatch(dispatch.id, dispatch.assigneeHandle.startsWith('codex-') ? 'Codex app-server exited' : `${label} exited`, {
      forceFailTask: true, summary: reason,
    });
    this.cleanupCodexDispatch(dispatch, reason);
    this.publishCodexStatus(dispatch, `${label} Worker exited before report_done`, reason, { exitCode });
    return true;
  }

  /** The agent a headless Worker runs, for coordinator-facing status text. */
  private headlessLabel(workerId: string): string {
    const driver = headlessWorkerDriver(workerId);
    return driver ? HEADLESS_DRIVER_LABELS[driver] : 'Codex';
  }

  private async submitCodexTurn(dispatch: OrchestrationDispatchRecord, session: AgentSessionDriver, prompt: string) {
    this.codexSubmitting.add(dispatch.id);
    const timeline = this.host.workerTimelines.get(dispatch.assigneeHandle);
    timeline?.beginTurn({ dispatchId: dispatch.id, prompt });
    try {
      const controls = this.headlessControls(dispatch);
      const result = await session.startTurn({
        turnKey: dispatch.id, prompt, effort: dispatch.effort ?? null, policy: controls.policy, network: controls.network,
      });
      if (result.status !== 'accepted') timeline?.endActiveTurn('failed', result.reason);
      if (result.status === 'unknown_acceptance') {
        this.host.store.recordCodexDeliveryFailure(dispatch.id, result.status);
        this.archiveCodexOutput(session, dispatch.id);
        this.host.archiveWorkerTimeline(dispatch.assigneeHandle, dispatch.id);
        const cwd = dispatch.worktreePath;
        if (cwd) {
          const diff = await runGitCommand(['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--'], {
            cwd, readOnly: true, timeoutMs: 3000, maxBytes: 128 * 1024,
          }).catch(() => null);
          const files = await runGitCommand(['ls-files', '--others', '--exclude-standard'], {
            cwd, readOnly: true, timeoutMs: 3000, maxBytes: 16 * 1024,
          }).catch(() => null);
          this.host.store.recordReconciliationDiff(dispatch.id, diff?.exitCode === 0
            ? session.redactText([diff.stdout, files?.stdout].filter(Boolean).join('\n')) : null);
        }
        await this.host.store.flushDurable();
        this.publishCodexStatus(dispatch, '接单结果需核对', result.reason, { acceptance: result.status });
      }
      if (result.status === 'accepted' && !session.alive) {
        this.handleCodexExit(dispatch.id, `${this.headlessLabel(dispatch.assigneeHandle)} disconnected after accepting the turn`, null);
      }
      return result;
    } finally {
      this.codexSubmitting.delete(dispatch.id);
    }
  }

  queueCodexMail(workerId: string, message?: OrchestrationMessageRecord): void {
    if (message) {
      const firewall = this.host.review.getReviewFirewallContext(workerId);
      if (firewall && this.host.review.isPostHiddenByReviewFirewall(message, firewall)) return;
    }
    const pending = this.codexMailbox.get(workerId) ?? { messages: [], opaque: false };
    if (!message) pending.opaque = true;
    else if (!pending.messages.some((entry) => entry.id === message.id)) pending.messages.push(message);
    this.codexMailbox.set(workerId, pending);
  }

  /** Inlines one or two short messages, like PTY direct delivery; anything else points the Worker at read_board. */
  private codexMailboxPrompt(pending: { messages: OrchestrationMessageRecord[]; opaque: boolean }) {
    const pointer = 'You have a new message from AhaStation. Use the Aha read_board tool to read unread messages for your role, then continue the current assignment.';
    const messages = pending.messages
      .map((message) => this.host.store.getMessageById(message.id) ?? message)
      .filter((message) => message.lifecycleRejectedReason === null && message.type !== 'heartbeat');
    const lookups = pending.opaque ? null : boardLookupCommands(messages);
    const notification = {
      prompt: lookups ? pointer + ' Fetch the referenced posts with ' + lookups + '.' : pointer,
      messages,
      inlined: false,
    };
    if (pending.opaque || messages.length === 0 || messages.length > 2) return notification;
    const rendered = this.host.store.redactDispatchCredentials(messages.map((message) => formatBoardPostForAgent(message)).join('\n\n'));
    if (rendered.length > 1_000) return notification;
    const prompt = `${rendered}\n\n(Full message above from AhaStation; no read_board call is needed for it. Continue the current assignment.)`;
    return { prompt, messages, inlined: true };
  }

  private acknowledgeCodexMail(workerId: string, messages: OrchestrationMessageRecord[]): void {
    this.host.store.markAsDeliveredForConsumer(messages.map((message) => message.id), workerId);
    const member = this.host.board.resolveBoardMemberForPane(workerId);
    const maxSeq = Math.max(0, ...messages
      .filter((message) => member && message.runId === member.runId && typeof message.boardSeq === 'number')
      .map((message) => message.boardSeq as number));
    if (member && maxSeq > 0) this.host.store.advanceMemberCursor(member.runId, member.memberKey, { lastDeliveredSeq: maxSeq });
  }

  deliverCodexMailbox(workerId: string): void {
    const session = this.codexWorkers.get(workerId);
    const pending = this.codexMailbox.get(workerId);
    if (!session?.alive || session.busy || !pending) return;
    this.codexMailbox.delete(workerId);
    const dispatch = this.host.store.getActiveDispatchForIdentity(workerId, null);
    if (!dispatch || dispatch.stage === 'needs_reconciliation' || this.codexSubmitting.has(dispatch.id)) {
      if (dispatch) this.codexMailbox.set(workerId, pending);
      return;
    }
    const member = this.host.board.resolveBoardMemberForPane(workerId);
    const unreadMessages = pending.messages.filter(
      (message) => !(member && message.runId === member.runId && this.host.store.wasBoardPostRead(message.id, member.memberKey))
    );
    if (!pending.opaque && unreadMessages.length === 0) return;
    const { prompt, messages, inlined } = this.codexMailboxPrompt({
      opaque: pending.opaque,
      messages: unreadMessages,
    });
    if (!pending.opaque && messages.length === 0) return;
    void this.submitCodexTurn(dispatch, session, prompt).then(async (outcome) => {
      if (outcome.status === 'accepted') {
        const member = this.host.board.resolveBoardMemberForPane(workerId);
        this.acknowledgeCodexMail(workerId, messages);
        if (member && inlined) this.host.store.recordBoardRead(member.runId, member.memberKey, messages.map(m => m.id));
        if (member && this.host.store.recordBoardReceipt(messages.map(m => m.id), member.memberKey, inlined ? 'delivered' : 'notified')) {
          this.host.emitChanged('board:delivery', member.runId);
        }
      } else {
        this.failCodexDispatch(dispatch.id, outcome.status, outcome.reason);
        await session.close();
      }
    }).catch((error) => console.warn(`[orchestration] ${this.headlessLabel(workerId)} mailbox delivery failed:`, error));
  }

  async followUpSettledWorker(
    settledDispatch: OrchestrationDispatchRecord,
    input: SettledWorkerFollowUpInput,
  ): Promise<OrchestrationSendResult> {
    return this.mutateWorkerResources(settledDispatch, async () => {
      const current = this.host.store.getDispatchContext(settledDispatch.id) ?? settledDispatch;
      this.assertReconciledForContinuation(current);
      if (!current.residentAfterIntegration || current.releasedAt) return this.startFollowUp(current, input);
      const next = await this.prepareNextWave(current);
      try {
        const result = await this.startFollowUp(current, input, next.replacement, next.wave, {
          wokenSession: next.wokenSession,
        });
        await next.commitWave();
        const started = result.followUp?.dispatch;
        if (started) {
          this.host.store.appendObservationFact({
            runId: started.runId, dispatchId: started.id, workerId: started.assigneeHandle, kind: 'wave_started',
            data: {
              branch: next.wave.branch, baseCommit: next.wave.baseCommit, worktreePath: next.wave.worktreePath,
              inPlace: !next.replacement, previousDispatchId: current.id,
            },
          });
        }
        return result;
      } catch (error) {
        const unknownAcceptance = error instanceof OrchestrationError && error.data?.acceptance === 'unknown_acceptance';
        if (unknownAcceptance) {
          // The new dispatch may already be executing on `next.wave.branch`; keep its ownership intact.
          await next.commitWave();
          if (next.replacement?.session.alive) await next.replacement.session.close(true);
          if (next.replacement) this.host.store.releaseResumeClaims(next.replacement.workerId);
        } else {
          await next.rollbackBeforeAcceptance();
        }
        throw error;
      }
    });
  }

  /**
   * Starts a resident Worker's next wave after integration. In its own worktree, once quiescent and
   * clean, it wakes/verifies the session first and switches to a fresh branch from the latest target
   * branch so the cwd (and native resume) stay the same. If the worktree is gone, a new one is placed
   * and a new conversation starts from a portable context while preserving model and effort.
   */
  private async prepareNextWave(settled: OrchestrationDispatchRecord): Promise<{
    wave: NextWavePlacement;
    wokenSession?: AgentSessionDriver;
    replacement?: Parameters<OrchestrationWorkerLifecycleService['startFollowUp']>[2];
    commitWave: () => Promise<void>;
    rollbackBeforeAcceptance: () => Promise<void>;
  }> {
    this.host.store.assertDispatchCapacity();
    const existingPaneId = settled.assigneePaneId ?? settled.assigneeHandle;
    if (this.host.retiringPanes.has(existingPaneId)) {
      throw new OrchestrationError('operation_rejected', 'This worker terminal is still closing. Retry once it exits.');
    }
    const marker = settled.residentAfterIntegration!;
    const repoRoot = settled.repoRootPath;
    if (!repoRoot) throw new OrchestrationError('operation_rejected', 'The resident Worker has no recorded repository.');
    const baseCommit = await resolveBranchRefOid(repoRoot, marker.targetBranch);
    if (!baseCommit) {
      throw new OrchestrationError('operation_rejected', `Cannot resolve ${marker.targetBranch} to start the next wave.`);
    }
    const role = this.host.delegation.resolveRoleNameForDispatch(settled) || 'worker';
    const slug = role.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'worker';
    const branch = `${WORKER_BRANCH_PREFIX}${slug}-${Date.now().toString(36).slice(-4)}-${randomUUID().slice(0, 4)}`;
    const commitWave = async () => {
      this.host.store.setDispatchResident(settled.id, null);
      await deleteOwnedWorkerBranch(repoRoot, settled.branch, marker.integratedBranchOid, { allowSquashCasDelete: true }).catch(() => false);
    };
    const cwd = settled.worktreePath;
    if (cwd && existsSync(cwd)) {
      const workerId = settled.assigneeHandle;
      let live = this.codexWorkers.get(workerId);
      if (live) {
        if (live.busy) {
          throw new OrchestrationError('operation_rejected', 'The Worker is still running a turn. Retry once it is idle.');
        }
        if (!live.alive) {
          if (!await this.waitForWorkerExit(workerId, live, 5_000)) {
            throw new OrchestrationError('operation_rejected', `${this.headlessLabel(workerId)} Worker is still shutting down. Retry once it exits.`);
          }
          live = undefined;
        }
      }
      if (!live) {
        const pid = this.lastWorkerPid.get(workerId);
        if (pid !== undefined && isProcessTreeAlive(pid)) {
          throw new OrchestrationError('operation_rejected',
            `Processes started by the previous wave (pid ${pid}) are still running in ${cwd}. The worktree was left as it is; stop them before starting the next wave.`,
            { code: 'writer_still_running', pid });
        }
      }
      this.host.store.assertNoConflictingResumeClaim(workerId, cwd, { allowOwnActive: Boolean(live) });

      // Workers leave their work uncommitted, so the worktree still holds what was integrated. Only
      // that exact quiescent snapshot may be replaced by the new base; anything written since stays put.
      const current = await captureWorkerSnapshotOid(cwd);
      if (current.snapshotOid !== marker.integratedSnapshotOid) {
        throw new OrchestrationError('operation_rejected',
          `${cwd} changed after it was integrated. Integrate or discard those changes before the next wave.`,
          { code: 'resident_worktree_changed' });
      }
      if (this.host.handoffQuiescenceMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.host.handoffQuiescenceMs));
        const second = await captureWorkerSnapshotOid(cwd);
        if (second.snapshotOid !== current.snapshotOid) {
          throw new OrchestrationError('operation_rejected',
            `Files in ${cwd} are still changing, so something from the previous wave may still be writing. The worktree was left as it is; retry once it is quiet.`,
            { code: 'worktree_still_changing', snapshotOids: [current.snapshotOid, second.snapshotOid] });
        }
      }

      const isHeadless = settled.executionMode === 'codex-app-server';
      let wokenSession: AgentSessionDriver | undefined;
      if (isHeadless) {
        if (this.host.store.getActiveDispatchForIdentity(workerId, null)) {
          throw new OrchestrationError('dispatch_inactive', `${this.headlessLabel(workerId)} Worker already has an active dispatch.`);
        }
        const activeSession = live ?? (wokenSession = await this.resumeDormantWorker(settled));
        if (!activeSession.alive || !await activeSession.waitForIdle(15_000) || !activeSession.alive) {
          if (wokenSession?.alive) await wokenSession.close(true);
          throw new OrchestrationError('dispatch_inactive', `${this.headlessLabel(workerId)} Worker is unavailable or still finishing its previous turn.`);
        }
      } else if (!this.host.isPaneAlive(existingPaneId) && !this.host.spawnWorkerPty) {
        throw new OrchestrationError(
          'dispatch_inactive',
          `Worker pane ${existingPaneId} is no longer alive and worker respawning is unavailable.`,
        );
      }

      try {
        for (const args of [['reset', '--hard', '--quiet'], ['clean', '-fd', '--quiet']]) {
          const cleared = await runGitCommand(args, { cwd, timeoutMs: 15_000 });
          if (cleared.exitCode !== 0) {
            throw new OrchestrationError('worktree_failed', `Could not clear the integrated wave in ${cwd}: ${cleared.stderr.trim()}`);
          }
        }
        const switched = await runGitCommand(['switch', '-c', branch, baseCommit], { cwd, timeoutMs: 15_000 });
        if (switched.exitCode !== 0) {
          throw new OrchestrationError('worktree_failed', `Could not start the next wave in ${cwd}: ${switched.stderr.trim()}`);
        }
        await assertWorkerWorktreeClean(cwd);
      } catch (error) {
        if (wokenSession?.alive) await wokenSession.close(true);
        throw error;
      }

      const rollbackBeforeAcceptance = async () => {
        if (wokenSession?.alive) await wokenSession.close(true);
        if (settled.branch) {
          const back = await runGitCommand(['switch', '--quiet', settled.branch], { cwd, timeoutMs: 15_000 });
          if (back.exitCode === 0) {
            await runGitCommand(['branch', '-D', branch], { cwd: repoRoot, timeoutMs: 15_000 }).catch(() => undefined);
            const snap = await captureWorkerSnapshotOid(cwd).catch(() => null);
            if (snap?.snapshotOid) {
              this.host.store.setDispatchResident(settled.id, { ...marker, integratedSnapshotOid: snap.snapshotOid });
            }
          }
        }
      };
      return {
        wave: { worktreePath: cwd, branch, baseCommit, ownsWorktree: true, ownsBranch: true, repoRootPath: repoRoot },
        wokenSession,
        commitWave,
        rollbackBeforeAcceptance,
      };
    }
    const driver = headlessWorkerDriver(settled.assigneeHandle);
    if (!driver) throw new OrchestrationError('operation_rejected', 'The resident Worker\'s Coding Agent is unknown.');
    const placement = await prepareWorkerWorktreePlacement({
      baseCwd: repoRoot, taskId: settled.taskId, name: slug, worktree: true, branch, baseBranch: baseCommit,
    });
    const controls = this.headlessControls(settled);
    const context = this.buildHandoffContext(settled, driver, driver, {
      instructions: `Your previous worktree is gone. You continue in ${placement.cwd}, a fresh worktree on ${marker.targetBranch}; your earlier changes are already integrated there.`,
      model: settled.model ?? null, effort: settled.effort ?? null,
    });
    let opened: { session: AgentSessionDriver; workerId: string; sessionId: string };
    try {
      opened = await this.openReplacementWorker(settled, driver, placement.cwd, controls, undefined, settled.model ?? null);
    } catch (error) {
      if (placement.ownsWorktree && placement.worktreePath) {
        await removeOwnedWorkerWorktree({ worktreePath: placement.worktreePath, repoRootPath: repoRoot, force: true }).catch(() => undefined);
      }
      if (placement.ownsBranch && placement.branch) {
        await deleteOwnedWorkerBranch(repoRoot, placement.branch, placement.baseCommit, { allowSquashCasDelete: true }).catch(() => false);
      }
      throw error;
    }
    const rollbackBeforeAcceptance = async () => {
      if (opened.session.alive) await opened.session.close(true);
      this.host.store.releaseResumeClaims(opened.workerId);
      if (placement.ownsWorktree && placement.worktreePath) {
        await removeOwnedWorkerWorktree({ worktreePath: placement.worktreePath, repoRootPath: repoRoot, force: true }).catch(() => undefined);
      }
      if (placement.ownsBranch && placement.branch) {
        await deleteOwnedWorkerBranch(repoRoot, placement.branch, placement.baseCommit, { allowSquashCasDelete: true }).catch(() => false);
      }
    };
    return {
      wave: {
        worktreePath: placement.worktreePath ?? placement.cwd, branch: placement.branch, baseCommit: placement.baseCommit,
        ownsWorktree: placement.ownsWorktree, ownsBranch: placement.ownsBranch, repoRootPath: placement.repoRootPath,
      },
      replacement: {
        session: opened.session, workerId: opened.workerId, cliId: driver, cwd: placement.cwd, context,
        model: settled.model ?? null, effort: settled.effort ?? null,
      },
      commitWave,
      rollbackBeforeAcceptance,
    };
  }

  /**
   * Starts a new headless Worker identity in `cwd` under a durable resume claim, for a handoff or a
   * replacement conversation. The claim is recorded before the agent process exists.
   */
  private async openReplacementWorker(
    source: OrchestrationDispatchRecord, driver: HeadlessWorkerDriver, cwd: string, controls: HeadlessWorkerControls,
    workerId = `${driver}-worker-${randomUUID()}`,
    model: string | null = null,
  ): Promise<{ session: AgentSessionDriver; workerId: string; sessionId: string }> {
    const claim = this.host.store.acquireResumeClaim({
      workerId, runId: source.runId, dispatchId: source.id, cwd, driver, providerSessionId: '',
    });
    try {
      await this.host.store.flushDurable();
      const network = controls.network && driverCapabilities(driver).network;
      const opened = await this.openCodexWorker(driver, cwd, model, { ...controls, network }, { workerId });
      if (!opened) throw new OrchestrationError('dispatch_inactive', `${HEADLESS_DRIVER_LABELS[driver]} could not start in ${cwd}.`);
      this.host.store.activateResumeClaim(claim.id, opened.session.pid ?? null);
      return { session: opened.session, workerId, sessionId: opened.sessionId };
    } catch (error) {
      this.host.store.releaseResumeClaims(workerId);
      throw error;
    }
  }

  /**
   * Hands a stopped or settled headless Worker's task to another Coding Agent, or to the same one
   * with a different model or effort, in the same worktree, keeping its uncommitted changes. The new
   * agent starts from a portable, redacted context and joins the task's author set, so reviews avoid
   * every agent that wrote it.
   */
  async handoffWorker(
    source: OrchestrationDispatchRecord,
    input: WorkerHandoffInput,
  ): Promise<OrchestrationSendResult & { handoffId: string; stoppedFirst: boolean }> {
    return this.mutateWorkerResources(source, () => this.startHandoff(source, input));
  }

  private async startHandoff(
    source: OrchestrationDispatchRecord,
    input: WorkerHandoffInput,
  ): Promise<OrchestrationSendResult & { handoffId: string; stoppedFirst: boolean }> {
    const reject = (message: string, data?: Record<string, unknown>): never => {
      throw new OrchestrationError('operation_rejected', message, data);
    };
    if (source.executionMode !== 'codex-app-server') reject('Only headless Workers can be handed to another Coding Agent.');
    if (source.releasedAt) reject(`Worker dispatch ${source.id} has been released.`);
    if (source.reviewOfDispatchId || source.reviewOfRunId) reject('Adversarial reviewers are one-shot and cannot be handed off.');
    this.assertReconciledForContinuation(source, 'be handed off');
    // A handoff out of an exhausted review is the lineage's one salvage attempt (decision 23).
    const isActive = ACTIVE_DISPATCH_STATUSES.has(source.status);
    const salvage = !isActive && atReviewRoundLimit(source);
    if (salvage && salvageHandoffUsed(source)) {
      reject('This task already used its salvage handoff and still did not pass review. Escalate the remaining findings to the person.',
        { code: 'salvage_exhausted', maxRounds: reviewRoundLimitFor(source) });
    }
    if (isActive && !input.stopIfActive) {
      reject('Stop the Worker (manage_worker action="stop") before handing its task to another Coding Agent, or pass stopIfActive=true.');
    }
    const fromCli = headlessWorkerDriver(source.assigneeHandle);
    if (!fromCli) reject('The Worker\'s Coding Agent is unknown.');
    const toCli = input.toCli?.trim() ? normalizeWorkerCliId(input.toCli) : fromCli!;
    const sameCli = toCli === fromCli;
    const requestedModel = input.model?.trim() || undefined;
    const requestedEffort = input.effort?.trim().toLowerCase() || undefined;
    // The same agent keeps whatever is not changed; another agent starts from its own defaults.
    const model = requestedModel ?? (sameCli ? source.model ?? null : null);
    const effort = requestedEffort ?? (sameCli ? source.effort ?? null : null);
    if (sameCli && model === (source.model ?? null) && effort === (source.effort ?? null)) {
      reject(`The Worker already runs on ${HEADLESS_DRIVER_LABELS[fromCli!]} with this model and effort; pass a different model or effort, or send it a follow-up instead.`);
    }
    const controls = this.headlessControls(source);
    const unsupported = headlessWorkerSupportError(toCli, controls.policy);
    if (unsupported) reject(unsupported.message, { code: unsupported.code, toCli, policy: controls.policy });
    const target = toCli as HeadlessWorkerDriver;
    const capabilities = driverCapabilities(target);
    if (requestedModel && !capabilities.models) {
      reject(`${HEADLESS_DRIVER_LABELS[target]} Workers cannot switch models from AhaStation.`, { code: 'model_unsupported', toCli: target });
    }
    if (effort && !capabilities.efforts) {
      reject(`${HEADLESS_DRIVER_LABELS[target]} Workers have no reasoning effort setting.`, { code: 'effort_unsupported', toCli: target });
    }
    resolveWorkerLaunchConfig({ cliId: target, model, effort });
    const currentSession = sameCli ? this.codexWorkers.get(source.assigneeHandle) : undefined;
    const live = currentSession?.models?.() ?? [];
    const selected = live.find(option => option.model === (model ?? currentSession?.effectiveModel));
    if (effort && selected && !selected.efforts.some(option => option.value === effort)) {
      reject(`Model ${selected.model} does not offer effort ${effort}.`, { code: 'effort_unsupported' });
    }
    if (requestedModel && !(sameCli && requestedModel === source.model)) {
      const roster = this.host.listCodingAgents(input.from).find(entry => entry.cliId === target);
      const models = live.length ? live.map(option => option.model)
        : roster?.availableModels?.length ? roster.availableModels
        : [...(roster?.presetModels ?? WORKER_LAUNCH_OPTION_CATALOG[target].seedModels), roster?.defaultModel, roster?.cliDefaultModel];
      if (!models.includes(requestedModel)) reject(`Unknown model "${requestedModel}" for ${target}.`, { code: 'model_unsupported' });
    }
    const run = this.host.store.requireRun(source.runId);
    const sessionRun = AGENT_SESSION_ID.test(run.coordinatorPaneId ?? '') || this.host.isActiveSessionCoordinator(input.from);
    const available = target === 'codex'
      ? Boolean(this.host.codexPilot && (sessionRun || this.host.codexPilot.enabled()))
      : Boolean(sessionRun && this.host.headlessWorkers && this.host.headlessWorkers.available?.(target) !== false);
    if (!available) reject(`${HEADLESS_DRIVER_LABELS[target]} cannot run a headless Worker for this run on this machine.`);
    const cwd = this.providerCwd(source);
    if (!cwd || !existsSync(cwd)) reject('The Worker\'s working directory no longer exists.');
    this.host.store.assertDispatchCapacity();

    if (isActive) {
      await this.stopWorker(source, { dispatchId: source.id, reason: `Stopped to hand off to ${HEADLESS_DRIVER_LABELS[target]}` }, new Set());
      source = this.host.store.getDispatchContext(source.id) ?? source;
    }
    const snapshotOid = await this.waitForWriteQuiescence(source, cwd!);
    const targetWorkerId = `${target}-worker-${randomUUID()}`;
    const context = this.buildHandoffContext(source, fromCli!, target, { ...input, model, effort, salvage });
    const handoff = this.host.store.createWorkerHandoff({
      runId: source.runId, sourceDispatchId: source.id, sourceWorkerId: source.assigneeHandle,
      fromCli: fromCli!, toCli: target, cwd: cwd!, targetWorkerId, snapshotOid, context,
      fromModel: source.model ?? null, fromEffort: source.effort ?? null, toModel: model, toEffort: effort,
    });
    let session: AgentSessionDriver | undefined;
    try {
      // The handoff record and the claim are durable before the new agent exists, so a crash leaves
      // a record a person can act on.
      const opened = await this.openReplacementWorker(source, target, cwd!, controls, targetWorkerId, model);
      session = opened.session;
      this.host.store.updateWorkerHandoff(handoff.id, { status: 'active', providerSessionId: opened.sessionId });
      await this.host.store.flushDurable();
      const result = await this.startFollowUp(source, {
        from: input.from, to: `dispatch:${source.id}`, type: 'status',
        subject: `Continue this task on ${HEADLESS_DRIVER_LABELS[target]}${formatModelEffort(model, effort, ' with ')}`,
        body: input.instructions?.trim() || undefined,
      }, { session, workerId: targetWorkerId, cliId: target, cwd: cwd!, context, model, effort, salvage }, undefined, {
        onDispatchCreated: (dispatchId) => {
          this.host.store.updateWorkerHandoff(handoff.id, { targetDispatchId: dispatchId });
          if (salvage) {
            this.host.store.appendObservationFact({
              runId: source.runId, dispatchId, workerId: targetWorkerId, kind: 'salvage_handoff',
              data: {
                sourceDispatchId: source.id, handoffId: handoff.id, fromCli: fromCli!, toCli: target,
                fromModel: source.model ?? null, toModel: model, toEffort: effort,
                reviewRound: source.reviewRound ?? 0, maxRounds: MAX_ADVERSARIAL_REVIEW_ROUNDS + 1,
                hostId: 'local', actor: input.from === 'user' ? 'person' : 'coordinator',
              },
            });
          }
        },
      });
      this.host.store.updateWorkerHandoff(handoff.id, { status: 'completed', targetDispatchId: result.followUp?.dispatch.id ?? null });
      this.host.emitChanged('worker:handed-off', source.runId);
      return { ...result, handoffId: handoff.id, stoppedFirst: isActive, ...(salvage ? { salvage: true } : {}) };
    } catch (error) {
      const unknownAcceptance = error instanceof OrchestrationError && error.data?.acceptance === 'unknown_acceptance';
      this.host.store.updateWorkerHandoff(handoff.id, {
        status: unknownAcceptance ? 'needs_attention' : 'failed',
        reason: error instanceof Error ? error.message : String(error),
      });
      if (session?.alive) await session.close(true);
      this.host.store.releaseResumeClaims(targetWorkerId);
      throw error;
    }
  }

  /**
   * Merges the latest target base into an idle implementation Worker's own worktree (PR 7C). The
   * merge is checked in memory first; only a clean result touches the worktree, and a conflict
   * leaves it byte for byte as it was and returns the files for the original Worker to resolve.
   * The snapshot moves, so the old review pass and host verification no longer count (red line 12).
   */
  async syncWorkerBase(source: OrchestrationDispatchRecord, input: WorkerBaseSyncInput): Promise<WorkerBaseSyncResult> {
    // Same lock order as workerIntegrate / runFinalizeIntegration (Run lock) and review starts (Run
    // lock, then review start lock), so the worktree and the Run branch never move under either.
    return this.host.integration.withRunIntegrationLock(source.runId, () =>
      this.host.review.withReviewStartLock(source.id, () =>
        this.mutateWorkerResources(source, () => this.syncWorkerBaseLocked(source, input))));
  }

  private async syncWorkerBaseLocked(source: OrchestrationDispatchRecord, input: WorkerBaseSyncInput): Promise<WorkerBaseSyncResult> {
    const reject = (message: string, code: string, data?: Record<string, unknown>): never => {
      throw new OrchestrationError('operation_rejected', message, { code, ...data });
    };
    const dispatch = this.host.store.getDispatchContext(source.id) ?? source;
    if (this.host.store.isReadOnly()) reject('Orchestration state is read-only; sync_base is disabled.', 'state_read_only');
    if (dispatch.reviewOfDispatchId || dispatch.reviewOfRunId) reject('Adversarial reviewers are one-shot and have no base to sync.', 'reviewer_not_syncable');
    if (dispatch.releasedAt) reject(`Worker dispatch ${dispatch.id} has been released.`, 'worker_released');
    const cwd = dispatch.worktreePath ?? '';
    if (!dispatch.ownsWorktree || !cwd) reject('sync_base needs a Worker that owns an isolated worktree.', 'no_isolated_worktree');
    if (!existsSync(cwd)) reject(`The Worker's worktree ${cwd} no longer exists.`, 'worktree_missing');
    this.assertReconciledForContinuation(dispatch, 'sync its base');
    if (dispatch.integrationStatus === 'merged') reject('This Worker is already integrated; its next wave starts from the latest base.', 'already_integrated');
    if ((dispatch.reviewStatus ?? 'none') === 'pending') {
      reject('A review of the current snapshot is still running. Wait for its verdict before syncing the base.', 'review_pending');
    }
    const workerId = dispatch.assigneeHandle;
    const live = this.codexWorkers.get(workerId);
    if (ACTIVE_DISPATCH_STATUSES.has(dispatch.status) || live?.busy || this.codexSubmitting.has(dispatch.id)) {
      reject('The Worker is still running a turn. Sync its base once it is idle.', 'worker_active');
    }
    if (!live?.alive) {
      const pid = this.lastWorkerPid.get(workerId);
      if (pid !== undefined && isProcessTreeAlive(pid)) {
        reject(`Processes started by the Worker (pid ${pid}) are still running in ${cwd}. The worktree was left as it is.`, 'writer_still_running', { pid });
      }
    }
    this.host.store.assertNoConflictingResumeClaim(workerId, cwd, { allowOwnActive: Boolean(live?.alive) });
    const run = this.host.store.requireRun(dispatch.runId);
    if (run.integrationIntent) reject('A Git delivery of this Run is still being reconciled. Retry once it is settled.', 'integration_intent_pending');
    const repoRoot = await resolveMainRepoRoot(cwd, dispatch.repoRootPath);
    if (!repoRoot) return reject(`Cannot find the main repository of ${cwd}.`, 'repository_missing');
    const target = await this.resolveSyncTarget(run, repoRoot);

    const first = await captureWorkerSnapshotOid(cwd);
    const headCommit = first.headCommit ?? '';
    const snapshotOid = first.snapshotOid ?? '';
    if (!snapshotOid || !headCommit) reject(`${cwd} is not a Git worktree.`, 'not_a_worktree');
    if (this.host.handoffQuiescenceMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.host.handoffQuiescenceMs));
      const second = await captureWorkerSnapshotOid(cwd);
      if (second.snapshotOid !== snapshotOid) {
        reject(`Files in ${cwd} are still changing. The worktree was left as it is; retry once it is quiet.`, 'worktree_still_changing');
      }
    }
    const preview = await previewWorkerBaseSync({
      worktreePath: cwd, headCommit, snapshotOid, targetCommit: target.commit,
      pendingConflicts: this.pendingBaseSyncConflicts(dispatch),
    });
    const role = this.host.delegation.resolveRoleNameForDispatch(dispatch) || dispatch.id;
    const actor = input.from === 'user' ? 'person' as const : 'coordinator' as const;
    const previousBaseCommit = dispatch.baseCommit ?? null;
    const reviewInvalidated = dispatch.reviewStatus === 'passed';
    const common = {
      dispatchId: dispatch.id, targetRef: target.ref, targetCommit: target.commit,
      previousBaseCommit, previousSnapshotOid: snapshotOid,
      conflictFiles: preview.conflictFiles, ignoredCollisionFiles: preview.ignoredCollisionFiles,
      resolvedFiles: preview.resolvedFiles, ...(preview.reason ? { reason: preview.reason } : {}),
    };
    if (preview.status === 'up_to_date') {
      return {
        ...common, status: 'up_to_date', snapshotOid, changedFiles: [],
        reviewInvalidated: false, verificationInvalidated: false,
        recommendedNextStep: `Already on ${target.ref}; continue with review or integrate_worker(role="@${role}").`,
      };
    }
    const fact = (status: string, extra: Record<string, string | number | boolean | null>) => this.host.store.appendObservationFact({
      runId: dispatch.runId, dispatchId: dispatch.id, workerId, kind: 'base_sync',
      data: {
        status, targetRef: target.ref, targetCommit: target.commit, previousBaseCommit,
        previousSnapshotOid: snapshotOid, hostId: 'local', actor, ...extra,
      },
    });
    if (preview.status !== 'clean') {
      const files = [...preview.conflictFiles, ...preview.ignoredCollisionFiles];
      this.host.store.runMutation(() => {
        // Content conflicts accumulate per file until a sync succeeds; the next sync takes the
        // Worker's version of each against the target it was reported for.
        this.host.store.recordDispatchBaseSync(dispatch.id, {
          status: 'conflict', at: new Date().toISOString(), targetRef: target.ref, targetCommit: target.commit,
          previousBaseCommit, snapshotOid, previousSnapshotOid: null,
          conflictFiles: files.slice(0, 200), pendingConflicts: preview.pendingConflicts,
          hostId: 'local', actor,
        });
        fact(preview.status, { conflictFiles: files.slice(0, 20).join(', ') || null, conflictCount: files.length, reviewInvalidated });
      });
      await this.host.store.flushDurable();
      this.host.emitChanged('worker:base-sync-conflict', dispatch.runId);
      return {
        ...common, status: preview.status, snapshotOid, changedFiles: [],
        reviewInvalidated, verificationInvalidated: false,
        reworkInstruction: this.buildBaseSyncReworkInstruction(target, preview, input.reason),
        recommendedNextStep: `The worktree is unchanged. Hand the conflict list to @${role} with manage_worker(role="@${role}", action="sync_base", rework=true) or message_worker; after it reports, run sync_base again.`,
      };
    }

    // Hold the single-writer claim while the worktree is rewritten, unless the Worker's own live,
    // idle session already holds it (that session cannot start a turn while this lock is held).
    const claim = live?.alive ? null : this.host.store.acquireResumeClaim({
      workerId, runId: dispatch.runId, dispatchId: dispatch.id, cwd, driver: dispatch.cliId ?? 'unknown', providerSessionId: '',
    });
    let applied: { snapshotOid: string };
    try {
      if (claim) await this.host.store.flushDurable();
      applied = await applyWorkerBaseSync(cwd, preview);
    } finally {
      if (claim) this.host.store.releaseResumeClaims(workerId);
    }
    const lineage = new Set(this.host.store.listDispatchAncestorIds(dispatch.id));
    const verificationInvalidated = this.host.store.listVerifications({ runId: dispatch.runId, scope: 'worker' })
      .some((r) => r.dispatchId !== null && lineage.has(r.dispatchId));
    this.host.store.runMutation(() => {
      this.host.store.recordDispatchBaseSync(dispatch.id, {
        status: 'synced', at: new Date().toISOString(), targetRef: target.ref, targetCommit: target.commit,
        previousBaseCommit, snapshotOid: applied.snapshotOid, previousSnapshotOid: snapshotOid,
        conflictFiles: [], hostId: 'local', actor,
      });
      fact('synced', {
        snapshotOid: applied.snapshotOid, changedCount: preview.changedFiles.length,
        resolvedFiles: preview.resolvedFiles.slice(0, 20).join(', ') || null, reviewInvalidated, verificationInvalidated,
      });
    });
    await this.host.store.flushDurable();
    this.host.emitChanged('worker:base-synced', dispatch.runId);
    return {
      ...common, status: 'synced', snapshotOid: applied.snapshotOid, changedFiles: preview.changedFiles.slice(0, 200),
      reviewInvalidated, verificationInvalidated,
      recommendedNextStep: (this.host.store.getDispatchContext(dispatch.id)?.reviewRound ?? 0) > 0
        ? `Snapshot moved: a review was already started this wave, so pass a new one (delegate_task(reviewOf="@${role}")) before integrate_worker; host verification re-runs on the new snapshot.`
        : `Snapshot moved: inspect_worker_diff(role="@${role}") again, then review or integrate under the current policy; host verification re-runs on the new snapshot.`,
    };
  }

  /** The Run branch while it is live, otherwise the branch the Run integrates into. */
  private async resolveSyncTarget(run: OrchestrationRunRecord, repoRoot: string): Promise<{ ref: string; commit: string }> {
    if (this.host.integration.isRunIntegrationBranchLive(run) && run.integrationBranch &&
        (!run.integrationRepoRootPath || await isSameGitRepo(repoRoot, run.integrationRepoRootPath))) {
      const commit = await resolveBranchRefOid(repoRoot, run.integrationBranch);
      if (!commit) throw new OrchestrationError('operation_rejected', `Cannot resolve the Run branch ${run.integrationBranch}.`, { code: 'target_unresolved' });
      return { ref: run.integrationBranch, commit };
    }
    const branch = run.integrationBaseBranch?.trim() ||
      (await resolveTargetSymbolicRef(repoRoot))?.replace(/^refs\/heads\//, '') || '';
    const commit = branch ? await resolveBranchRefOid(repoRoot, branch) : null;
    if (!commit) {
      throw new OrchestrationError('operation_rejected',
        'The Run has no target branch to sync with (the main repository is on a detached HEAD). Check out the target branch first.',
        { code: 'target_unresolved' });
    }
    return { ref: branch, commit };
  }

  /** Files handed to the Worker by the nearest earlier sync in this wave, unless a sync succeeded since. */
  private pendingBaseSyncConflicts(dispatch: OrchestrationDispatchRecord): PendingBaseSyncConflict[] {
    for (const id of this.host.store.listDispatchAncestorIds(dispatch.id)) {
      const ancestor = this.host.store.getDispatchContext(id);
      if (!ancestor) continue;
      if (ancestor.id !== dispatch.id &&
          (ancestor.integrationStatus === 'merged' || ancestor.worktreePath !== dispatch.worktreePath)) return [];
      const sync = ancestor.baseSync;
      if (!sync) continue;
      return sync.status === 'conflict' ? (sync.pendingConflicts ?? []) : [];
    }
    return [];
  }

  private buildBaseSyncReworkInstruction(
    target: { ref: string; commit: string },
    preview: { status: string; conflictFiles: string[]; ignoredCollisionFiles: string[]; mergeBase: string | null; unresolvedFiles: string[]; reason?: string },
    note?: string,
  ): string {
    const files = preview.conflictFiles.slice(0, 40);
    const base = preview.mergeBase ? preview.mergeBase.slice(0, 12) : 'HEAD';
    const target12 = target.commit.slice(0, 12);
    return [
      `Syncing your worktree with the latest ${target.ref} (${target12}) stopped before touching anything: ${preview.status === 'conflict' ? 'your changes conflict with it' : `the merge could not be verified (${preview.reason ?? 'unknown reason'})`}. Your worktree is exactly as you left it.`,
      ...(preview.unresolvedFiles.length ? ['', 'These files were reported last time and have not changed since; they still need your resolution.'] : []),
      ...(files.length ? ['', 'Conflicting files:', ...files.map((f) => `- ${f}`),
        ...(preview.conflictFiles.length > files.length ? [`- … ${preview.conflictFiles.length - files.length} more`] : [])] : []),
      ...(preview.ignoredCollisionFiles.length
        ? ['', 'Ignored local files the base would overwrite (move or delete them; they are not tracked):', ...preview.ignoredCollisionFiles.slice(0, 20).map((f) => `- ${f}`)]
        : []),
      '',
      'Bring the base changes into each listed file on top of your own work, keeping both intents:',
      `- what the base changed: git diff ${base} ${target12} -- <file>`,
      `- the base version: git show ${target12}:<file>`,
      'Edit the files only. Do not run git commands that write (merge, rebase, reset, stash, checkout, commit).',
      'When every listed file holds both the base changes and yours, call report_done. The coordinator then runs sync_base again; the host keeps your version of these files and merges everything else.',
      ...(note?.trim() ? ['', '### Coordinator note', note.trim().slice(0, 2_000)] : []),
    ].join('\n');
  }

  /**
   * Single-writer check before another agent takes the worktree: the old agent's process tree is
   * gone and two snapshots `handoffQuiescenceMs` apart agree. Anything else leaves the worktree as
   * it is and refuses the handoff.
   */
  private async waitForWriteQuiescence(source: OrchestrationDispatchRecord, cwd: string): Promise<string> {
    const workerId = source.assigneeHandle;
    const live = this.codexWorkers.get(workerId);
    if (live) {
      if (live.busy && !await live.waitForIdle(15_000)) {
        throw new OrchestrationError('operation_rejected', 'The Worker is still running a turn; stop it first.');
      }
      this.dormantClosing.add(workerId);
      await live.close(true);
      if (!await this.waitForWorkerExit(workerId, live, 5_000)) {
        throw new OrchestrationError('operation_rejected', 'The Worker is still shutting down. Retry once it exits.');
      }
    }
    const pid = this.lastWorkerPid.get(workerId);
    if (pid !== undefined && isProcessTreeAlive(pid)) {
      throw new OrchestrationError('operation_rejected',
        `Processes started by the previous agent (pid ${pid}) are still running in ${cwd}. The worktree was left as it is; stop them before handing off.`,
        { code: 'writer_still_running', pid });
    }
    const first = await captureWorkerSnapshotOid(cwd);
    if (!first.snapshotOid) {
      throw new OrchestrationError('operation_rejected', `Cannot verify that ${cwd} stopped changing: it is not a Git worktree.`);
    }
    await new Promise((resolve) => setTimeout(resolve, this.host.handoffQuiescenceMs));
    const second = await captureWorkerSnapshotOid(cwd);
    if (second.snapshotOid !== first.snapshotOid) {
      throw new OrchestrationError('operation_rejected',
        `Files in ${cwd} are still changing, so something from the previous agent may still be writing. The worktree was left as it is; retry once it is quiet.`,
        { code: 'worktree_still_changing', snapshotOids: [first.snapshotOid, second.snapshotOid] });
    }
    return first.snapshotOid;
  }

  /**
   * What the new agent needs to continue: the task, what the previous agent reported, its last
   * output, and up to five pitfall lines so it does not walk into the same dead ends.
   */
  private buildHandoffContext(
    source: OrchestrationDispatchRecord, fromCli: HeadlessWorkerDriver, toCli: HeadlessWorkerDriver,
    input: { instructions?: string; notes?: readonly string[]; model: string | null; effort: string | null; salvage?: boolean },
  ): string {
    const lineage = this.host.store.listDispatchAncestorIds(source.id);
    const redact = (text: string) => this.host.store.redactDispatchCredentials(text);
    const timelineSnapshot = this.host.workerTimelines.get(source.assigneeHandle)?.snapshot() ??
      lineage.map((id) => this.host.store.getArchivedTimeline(id)).find(Boolean) ?? null;
    const timelineDigest = curateHandoffTimeline(timelineSnapshot, {
      redact: (text) => this.redactToolOutput(text), dispatchIds: new Set(lineage), cwd: source.worktreePath ?? source.providerCwd ?? null,
    });
    const findings = input.salvage
      ? (source.reviewFindings ?? []).slice(0, 8).map((f) =>
        `- [${f.severity}] ${f.title.replace(/\s+/g, ' ').trim().slice(0, 200)}${f.location ? ` (${f.location.slice(0, 120)})` : ''}`)
      : [];
    // A headless Worker reports under its own id, so its latest report is looked up by dispatch.
    const lastReport = lineage.map((id) => this.host.store.findLatestWorkerDoneMessage(id)).find(Boolean);
    const messages = [...new Map([
      ...lineage.flatMap((id) => this.host.store.listMessages({ runId: source.runId, fromHandle: `dispatch:${id}`, limit: 20 })),
      ...(lastReport ? [lastReport] : []),
    ].map((message) => [message.id, message])).values()]
      .filter((message) => message.type === 'worker_done' || message.type === 'status' || message.type === 'escalation')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-4);
    const reports = messages
      .map((message) => `- ${message.subject}${message.body?.trim() ? `\n  ${message.body.trim().slice(0, 1_200).replace(/\n/g, '\n  ')}` : ''}`);
    const lastText = source.codexTurn?.finalText?.trim().slice(-2_000);
    const lastFailure = source.failureSummary?.trim() || source.lastFailureReason?.trim();
    const pitfalls = [
      ...(input.notes ?? []),
      ...(lastReport?.artifacts?.uncertainties ?? []).map((item) => `Unsure: ${item}`),
      ...(lastFailure ? [`Last failure: ${lastFailure}`] : []),
    ].map((line) => line.replace(/\s+/g, ' ').trim().slice(0, 240)).filter(Boolean).slice(0, 5);
    const text = [
      fromCli === toCli && input.model === (source.model ?? null) && input.effort === (source.effort ?? null)
        ? `You are continuing this task on ${HEADLESS_DRIVER_LABELS[toCli]}.`
        : fromCli === toCli
        ? `You are continuing this task on ${HEADLESS_DRIVER_LABELS[toCli]}${formatModelEffort(input.model, input.effort, ' with ')}; the previous attempt ran${formatModelEffort(source.model ?? null, source.effort ?? null, ' with ') || ' with the default model and effort'}.`
        : `You are taking over this task from ${HEADLESS_DRIVER_LABELS[fromCli]}; you now run on ${HEADLESS_DRIVER_LABELS[toCli]}${formatModelEffort(input.model, input.effort, ' with ')}.`,
      'The worktree still holds the previous agent\'s uncommitted changes. Inspect them (git status, git diff) before editing, and keep the work that is correct.',
      ...(input.salvage ? [
        '',
        `### Salvage attempt`,
        `Review rejected this task ${source.reviewRound ?? MAX_ADVERSARIAL_REVIEW_ROUNDS} times. You get one more rework and review round; if it fails again, a person decides. Fix the findings below at their root, then report_done.`,
        ...findings,
      ] : []),
      ...(input.instructions?.trim() ? ['', '### Handoff Instructions', input.instructions.trim()] : []),
      ...(pitfalls.length ? ['', '### Pitfall Notes (ruled out, stuck points, open risks; do not repeat these dead ends)', ...pitfalls.map((line) => `- ${line}`)] : []),
      ...(timelineDigest ? ['', '### From the previous agent\'s timeline (host-curated)', timelineDigest] : []),
      ...(reports.length ? ['', '### What the previous agent reported', ...reports] : []),
      ...(lastText ? ['', '### The previous agent\'s last output', lastText] : []),
    ].join('\n');
    return redact(text).slice(0, 12_000);
  }

  private async startFollowUp(
    settledDispatch: OrchestrationDispatchRecord,
    input: SettledWorkerFollowUpInput,
    handoff?: {
      session: AgentSessionDriver;
      workerId: string;
      cliId: HeadlessWorkerDriver;
      cwd: string;
      context: string;
      model?: string | null;
      effort?: string | null;
      /** A salvage handoff: the lineage gets one review round beyond the regular limit. */
      salvage?: boolean;
    },
    wave?: NextWavePlacement,
    options?: {
      wokenSession?: AgentSessionDriver;
      onDispatchCreated?: (dispatchId: string) => void;
    },
  ): Promise<OrchestrationSendResult> {
    if (settledDispatch.releasedAt) {
      throw new OrchestrationError(
        'dispatch_inactive',
        `Worker dispatch ${settledDispatch.id} has already been released; start a new worker with worker-start.`
      );
    }
    this.assertReconciledForContinuation(settledDispatch);

    const from = input.from?.trim() || 'coordinator';
    const run = this.host.store.requireRun(settledDispatch.runId);
    if (run.status !== 'active') {
      this.host.store.updateRunStatus(run.id, 'active');
    }
    const prevTask = this.host.store.getTask(settledDispatch.taskId);
    const followUpInstructions = [
      input.subject,
      ...(input.body?.trim() ? ['', input.body.trim()] : []),
    ].join('\n');

    const existingPaneId = settledDispatch.assigneePaneId ?? settledDispatch.assigneeHandle;
    if (this.host.retiringPanes.has(existingPaneId)) {
      throw new OrchestrationError('operation_rejected', 'This worker terminal is still closing. Retry once it exits.');
    }
    const isHeadless = settledDispatch.executionMode === 'codex-app-server';
    let session = handoff
      ? handoff.session
      : options?.wokenSession ?? (isHeadless ? this.codexWorkers.get(existingPaneId) : undefined);
    if (!handoff && isHeadless && !session?.alive && !this.host.store.getActiveDispatchForIdentity(existingPaneId, null)) {
      // A closing process still owns the Worker's identity until its exit handler has run.
      if (session && !await this.waitForWorkerExit(existingPaneId, session, 5_000)) {
        throw new OrchestrationError('operation_rejected', `${this.headlessLabel(existingPaneId)} Worker is still shutting down. Retry once it exits.`);
      }
      session = await this.resumeDormantWorker(settledDispatch);
    }
    if (isHeadless && (!session?.alive || !await session.waitForIdle(15_000) || !session.alive ||
        this.host.store.getActiveDispatchForIdentity(handoff?.workerId ?? existingPaneId, null))) {
      throw new OrchestrationError('dispatch_inactive', `${this.headlessLabel(existingPaneId)} Worker is unavailable or still finishing its previous turn.`);
    }
    const canReuseLivePane = !handoff &&
      Boolean(existingPaneId) &&
      this.host.isPaneAlive(existingPaneId) &&
      !this.host.store.getActiveDispatchForIdentity(existingPaneId, existingPaneId);

    const originalDispatchId = this.host.store.listDispatchAncestorIds(settledDispatch.id).at(-1);
    const originalDispatch = originalDispatchId ? this.host.store.getDispatchContext(originalDispatchId) : undefined;
    const originalTask = originalDispatch ? this.host.store.getTask(originalDispatch.taskId) : prevTask;
    const followUpSpec = !canReuseLivePane && originalTask
      ? [
        '### Follow-up Instructions', followUpInstructions,
        '### Original Task', originalTask.spec,
      ].join('\n\n')
      : followUpInstructions;
    const followUpTask = this.host.store.createTask({
      singleShot: true,
      runId: settledDispatch.runId,
      spec: followUpSpec,
      taskContext: prevTask?.taskContext ?? originalTask?.taskContext,
      taskTitle: 'Follow-up: ' + input.subject.slice(0, 80),
      priority: input.priority ?? prevTask?.priority ?? 'normal',
      worktreePath: wave?.worktreePath ?? settledDispatch.worktreePath ?? prevTask?.worktreePath ?? null,
    });

    let targetPtyId: string;
    let reusedPane = false;
    let spawnedNewPane = false;

    if (handoff) {
      targetPtyId = handoff.workerId;
    } else if (canReuseLivePane) {
      targetPtyId = existingPaneId;
      reusedPane = !session;
    } else {
      if (!this.host.spawnWorkerPty) {
        throw new OrchestrationError(
          'dispatch_inactive',
          `Worker pane ${existingPaneId} is no longer alive and worker respawning is unavailable.`
        );
      }
      const launch = resolveWorkerLaunchConfig({
        cliId: settledDispatch.cliId ?? 'claude',
        model: settledDispatch.model,
        effort: settledDispatch.effort,
      });
      const respawnSandboxedCodex = settledDispatch.readOnly === true && launch.cliId === 'codex';
      const spawned = await this.host.spawnWorkerPty({
        runId: settledDispatch.runId,
        task: followUpTask,
        cliId: launch.cliId,
        cwd: settledDispatch.worktreePath ?? undefined,
        extraArgs: respawnSandboxedCodex
          ? [...launch.extraArgs, '--sandbox', 'read-only', '--ask-for-approval', 'on-request']
          : launch.extraArgs,
      });
      if (!spawned) {
        throw new OrchestrationError(
          'terminal_unavailable',
          `Failed to respawn worker terminal for follow-up on ${settledDispatch.id}.`
        );
      }
      targetPtyId = spawned.ptyId;
      spawnedNewPane = true;
      this.host.exitedPanes.delete(targetPtyId);
    }

    const nextGeneration = (settledDispatch.processGeneration ?? 1) + 1;
    const controls = handoff ? this.codexWorkerControls.get(handoff.workerId) ?? this.headlessControls(settledDispatch)
      : session ? this.headlessControls(settledDispatch) : null;
    const sessionCwd = handoff?.cwd ?? this.providerCwd(settledDispatch);
    const priorAuthors = settledDispatch.authorCliIds ?? (settledDispatch.cliId ? [normalizeWorkerCliId(settledDispatch.cliId)] : []);
    // A new wave is new work: its author set starts over with whoever writes it.
    const authorCliIds = wave ? [handoff?.cliId ?? priorAuthors.at(-1) ?? ''].filter(Boolean)
      : handoff ? [...new Set([...priorAuthors, handoff.cliId])] : settledDispatch.authorCliIds;
    const followUpIsReviewer = Boolean(settledDispatch.reviewOfDispatchId || settledDispatch.reviewOfRunId);
    const followUpReadOnly = session
      ? (controls !== null
          ? controls.policy === 'read-only'
          : settledDispatch.workerPolicy === 'read-only')
      : canReuseLivePane
        ? settledDispatch.readOnly === true
        : settledDispatch.readOnly === true && normalizeWorkerCliId(settledDispatch.cliId ?? 'claude') === 'codex';
    const followUpReadOnlyIntent =
      followUpReadOnly ||
      followUpIsReviewer ||
      (controls === null && (settledDispatch.taskKind === 'research' || settledDispatch.taskKind === 'review'));
    const priorWasEnforcedReadOnly =
      followUpIsReviewer ||
      settledDispatch.isDetachedReviewWorktree === true ||
      (settledDispatch.workerPolicy !== undefined
        ? settledDispatch.workerPolicy === 'read-only'
        : typeof settledDispatch.readOnly === 'boolean'
          ? settledDispatch.readOnly
          : settledDispatch.executionMode === 'codex-app-server' &&
            (settledDispatch.taskKind === 'research' || settledDispatch.taskKind === 'review'));
    const followUpHadWriteAccess =
      !wave &&
      !settledDispatch.releasedAt &&
      settledDispatch.integrationStatus !== 'merged' &&
      (settledDispatch.hadWriteAccess === true || !priorWasEnforcedReadOnly);
    let nextCtx: OrchestrationDispatchRecord;
    try {
      nextCtx = this.host.store.createDispatchContext({
        taskId: followUpTask.id,
        taskKind: settledDispatch.taskKind,
        assigneeHandle: targetPtyId,
        assigneePaneId: session ? null : targetPtyId,
        ...(session?.sessionId ? {
          providerSessionId: session.sessionId,
          ...(sessionCwd ? { providerCwd: sessionCwd } : {}),
        } : {}),
        ...(authorCliIds?.length ? { authorCliIds } : {}),
        ...(controls ? {
          workerPolicy: controls.policy, workerNetwork: controls.network, allowSubWorkers: controls.allowSubWorkers,
        } : {}),
        readOnly: followUpReadOnly,
        ...(followUpHadWriteAccess ? { hadWriteAccess: true } : {}),
        creator: from,
        creatorRunId: settledDispatch.runId,
        creatorDispatchId: settledDispatch.creatorDispatchId ?? null,
        parentPaneId: settledDispatch.parentPaneId ?? null,
        worktreePath: wave ? wave.worktreePath : settledDispatch.worktreePath ?? null,
        branch: wave ? wave.branch : settledDispatch.branch ?? null,
        baseCommit: wave ? wave.baseCommit : settledDispatch.baseCommit ?? null,
        repoRootPath: wave ? wave.repoRootPath : settledDispatch.repoRootPath ?? null,
        ownsWorktree: wave ? wave.ownsWorktree : Boolean(settledDispatch.ownsWorktree),
        ownsBranch: wave ? wave.ownsBranch : Boolean(settledDispatch.ownsBranch),
        reviewRound: wave ? 0 : (settledDispatch.reviewRound ?? 0),
        ...(wave ? {} : handoff?.salvage ? { reviewRoundLimit: MAX_ADVERSARIAL_REVIEW_ROUNDS + 1 }
          : settledDispatch.reviewRoundLimit ? { reviewRoundLimit: settledDispatch.reviewRoundLimit } : {}),
        ownsPane: spawnedNewPane ? true : Boolean(settledDispatch.ownsPane),
        cliId: handoff ? handoff.cliId : settledDispatch.cliId ?? null,
        model: handoff ? handoff.model ?? null : settledDispatch.model ?? null,
        effort: handoff ? handoff.effort ?? null : settledDispatch.effort ?? null,
        processGeneration: nextGeneration,
        followUpOfDispatchId: settledDispatch.id,
        retained: Boolean(settledDispatch.retained),
        maxDepth: Math.max(this.host.maxDepth, settledDispatch.depth),
      });
    } catch (error) {
      if (spawnedNewPane) {
        if (await this.rollbackWorkerResources(targetPtyId)) this.host.markPtyExited(targetPtyId);
      }
      throw error;
    }

    this.host.store.transferCustodyToFollowUp(settledDispatch.id, nextCtx.id);
    options?.onDispatchCreated?.(nextCtx.id);

    if (spawnedNewPane) {
      this.host.emitPaneSpawned({
        ptyId: targetPtyId,
        runId: settledDispatch.runId,
        taskId: followUpTask.id,
        dispatchId: nextCtx.id,
        parentPaneId: settledDispatch.parentPaneId ?? null,
        cwd: settledDispatch.worktreePath ?? undefined,
        worktreePath: settledDispatch.worktreePath ?? null,
        branch: settledDispatch.branch ?? null,
        cliId: settledDispatch.cliId ?? undefined,
        ownsWorktree: Boolean(nextCtx.ownsWorktree),
        ownsPane: true,
        displayName: followUpTask.displayName ?? null,
        taskTitle: followUpTask.taskTitle,
      });
    }

    const payloadString =
      input.payload === undefined || input.payload === null
        ? null
        : typeof input.payload === 'string'
          ? input.payload
          : JSON.stringify(input.payload);

    const followUpRole = this.host.delegation.resolveRoleNameForDispatch(settledDispatch) || null;
    const followUpFromRole =
      input.fromRole?.trim().replace(/^@+/, '').toLowerCase() ||
      (from === 'user' ? 'user' : 'coordinator');
    const msg =
      input.existingMessage ??
      this.host.store.insertMessage({
        runId: settledDispatch.runId,
        from,
        to: `dispatch:${nextCtx.id}`,
        type: input.type ?? 'status',
        priority: input.priority ?? 'normal',
        subject: input.subject,
        body: input.body,
        payload: payloadString,
        threadId: input.threadId,
        fromRole: followUpFromRole,
        mentions:
          input.mentions && input.mentions.length > 0
            ? input.mentions
            : followUpRole
              ? [followUpRole.toLowerCase()]
              : undefined,
        refs: input.refs,
        kind: input.kind ?? 'post',
      });
    this.host.store.linkFollowUpMessage(nextCtx.id, msg.id);
    if (!input.existingMessage) {
      this.host.store.markAsReadAndDelivered([msg.id]);
    }
    const coordinatorHandle = this.host.resolveActiveParentMailbox(nextCtx);
    const followUpMcpEnabled = nextCtx.cliId
      ? (this.host.isMcpEnabledForCliDep?.(nextCtx.cliId) ?? false)
      : false;
    const preamble = this.host.buildWorkerDispatchBrief({
      taskId: followUpTask.id,
      dispatchId: nextCtx.id,
      runId: settledDispatch.runId,
      taskSpec: handoff ? `${followUpTask.spec}\n\n### Handoff Context\n${handoff.context}` : followUpTask.spec,
      taskContext: !handoff && (reusedPane || session) ? null : followUpTask.taskContext,
      coordinatorHandle,
      workerHandle: targetPtyId,
      worktreePath: nextCtx.worktreePath,
      branch: nextCtx.branch,
      canDispatchSubWorkers: (!session || controls?.allowSubWorkers === true) && nextCtx.depth < this.host.maxDepth,
      isFollowUp: !handoff && (reusedPane || Boolean(session)),
      previousDispatchId: settledDispatch.id,
      mcpEnabled: Boolean(session) || followUpMcpEnabled,
      headless: Boolean(session),
      leaveUncommitted: controls !== null && controls.policy !== 'read-only',
      role: followUpRole,
      reviewer: followUpIsReviewer,
      readOnly: followUpReadOnly,
      readOnlyIntent: followUpReadOnlyIntent,
    });

    if (session) {
      const outcome = await this.submitCodexTurn(nextCtx, session, preamble);
      if (outcome.status !== 'accepted') {
        this.failCodexDispatch(nextCtx.id, outcome.status, outcome.reason);
        if (outcome.status === 'not_accepted') {
          this.host.store.revertUnacceptedFollowUp(settledDispatch.id, nextCtx.id);
        }
        await session.close();
        throw new OrchestrationError('prompt_delivery_failed', `${this.headlessLabel(targetPtyId)} follow-up delivery failed.`, {
          dispatchId: nextCtx.id, acceptance: outcome.status,
        });
      }
      if (followUpRole) this.host.store.recordBoardRead(settledDispatch.runId, followUpRole.toLowerCase(), [msg.id]);
      this.host.emitChanged('worker:follow-up', settledDispatch.runId);
      return {
        message: exposeMessage(msg),
        followUp: {
          reactivated: true, previousDispatchId: settledDispatch.id,
          dispatch: this.host.store.getDispatchContext(nextCtx.id)!,
          task: this.host.store.requireTask(followUpTask.id), reusedPane: false,
        },
      };
    }

    const delivery = await this.host.deliverAndObserveDispatchTurn(nextCtx.id, {
      ptyId: targetPtyId,
      prompt: preamble,
      submit: true,
    });
    if (!delivery.ok) {
      const reason = delivery.error ?? `Failed to deliver follow-up prompt to ${targetPtyId}`;
      this.host.store.failDispatch(nextCtx.id, reason);
      if (spawnedNewPane && await this.rollbackWorkerResources(targetPtyId)) {
        this.host.spawnedWorkerPanes.delete(targetPtyId);
        this.host.spawnedWorkerMeta.delete(targetPtyId);
        this.host.markPtyExited(targetPtyId);
        this.host.emitPaneClosed({
          ptyId: targetPtyId,
          runId: settledDispatch.runId,
          taskId: followUpTask.id,
          dispatchId: nextCtx.id,
        });
      }
      this.host.emitChanged('dispatch:failed', settledDispatch.runId);
      throw new OrchestrationError('prompt_delivery_failed', reason, {
        dispatchId: nextCtx.id,
        previousDispatchId: settledDispatch.id,
      });
    }

    if (!delivery.promptDeferred && followUpRole) {
      this.host.store.recordBoardRead(settledDispatch.runId, followUpRole.toLowerCase(), [msg.id]);
    }
    this.host.store.updateDispatchObservation(nextCtx.id, delivery.startObservation, {
      reason: delivery.observationReason ?? null,
      refreshHeartbeat:
        delivery.startObservation === 'observed' ||
        delivery.startObservation === 'queued' ||
        delivery.startObservation === 'permission',
      ...(delivery.promptDeferred ? {} : { promptSent: true }),
    });

    this.host.emitChanged('worker:follow-up', settledDispatch.runId);
    return {
      message: exposeMessage(msg),
      followUp: {
        reactivated: true,
        previousDispatchId: settledDispatch.id,
        dispatch: this.host.store.getDispatchContext(nextCtx.id)!,
        task: this.host.store.requireTask(followUpTask.id),
        reusedPane,
      },
    };
  }

  workerList(input: {
    runId?: string;
    status?: OrchestrationDispatchRecord['status'];
    includeSettled?: boolean;
  } = {}, callerPaneId?: string): {
    workers: OrchestrationWorkerSummary[];
    count: number;
  } {
    const includeSettled = input.includeSettled !== false;
    const firewall = callerPaneId !== undefined ? this.host.review.getReviewFirewallContext(callerPaneId) : null;
    const dispatches = this.host.store
      .listDispatches({
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.status ? { status: input.status } : {}),
      })
      .filter((d) => includeSettled || ACTIVE_DISPATCH_STATUSES.has(d.status))
      .filter(
        (d) =>
          !firewall ||
          (!firewall.targetDispatchIds.has(d.id) && !firewall.targetTaskIds.has(d.taskId)),
      );
    const workers = dispatches.map((d) => this.toWorkerSummary(d));
    return { workers, count: workers.length };
  }

  workerShow(input: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
  }, callerPaneId?: string): OrchestrationWorkerSummary {
    const dispatch = this.resolveTargetDispatch(input);
    if (callerPaneId !== undefined) {
      this.host.authorizeRunAccess(dispatch.runId, callerPaneId);
      this.host.review.assertNotFirewalledReviewRead(callerPaneId, dispatch, 'worker-show');
    }
    return this.toWorkerSummary(dispatch);
  }

  workerRead(input: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    cursor?: number;
    limit?: number;
    screen?: boolean;
  }, callerPaneId?: string): TerminalReadResult & { dispatchId: string; archived: boolean } {
    const dispatch = this.resolveTargetDispatch(input);
    if (callerPaneId !== undefined) {
      this.host.authorizeRunAccess(dispatch.runId, callerPaneId);
      this.host.review.assertNotFirewalledReviewRead(callerPaneId, dispatch, 'worker-read');
    }
    const paneId = dispatch.assigneePaneId ?? dispatch.assigneeHandle;
    const codex = this.codexWorkers.get(dispatch.assigneeHandle);
    const headlessRead = codex?.read(dispatch.id, input.cursor, input.limit, input.screen);
    if (headlessRead) {
      return {
        ...headlessRead, ptyId: dispatch.assigneeHandle, dispatchId: dispatch.id,
        text: this.host.store.redactDispatchCredentials(headlessRead.text),
        archived: !headlessRead.alive || Boolean(dispatch.releasedAt),
      };
    }

    if (dispatch.executionMode !== 'codex-app-server' && paneId && this.host.terminalTracker) {
      const liveRead = this.host.terminalTracker.readOutput(paneId, {
        cursor: input.cursor,
        limit: input.limit,
        screen: input.screen,
      });
      if (liveRead && (liveRead.alive || !dispatch.archivedOutput)) {
        return {
          ...liveRead,
          text: this.host.store.redactDispatchCredentials(liveRead.text),
          dispatchId: dispatch.id,
          archived: !liveRead.alive || Boolean(dispatch.releasedAt),
        };
      }
    }

    const archived = this.host.store.redactDispatchCredentials(dispatch.archivedOutput ?? '');
    if (input.screen) {
      return {
        ptyId: paneId ?? dispatch.id,
        dispatchId: dispatch.id,
        screen: true,
        text: archived,
        cursor: archived.length,
        nextCursor: archived.length,
        truncated: false,
        hasMore: false,
        alive: false,
        exitCode: null,
        archived: true,
      };
    }

    const limit = Math.max(1, Math.min(256_000, Math.floor(input.limit ?? 16_384)));
    const start = Math.min(
      archived.length,
      Math.max(0, typeof input.cursor === 'number' ? Math.floor(input.cursor) : 0)
    );
    const slice = archived.slice(start, start + limit);
    return {
      ptyId: paneId ?? dispatch.id,
      dispatchId: dispatch.id,
      screen: false,
      text: slice,
      cursor: start,
      nextCursor: start + slice.length,
      truncated: false,
      hasMore: start + slice.length < archived.length,
      alive: false,
      exitCode: null,
      archived: true,
    };
  }

  workerKeepOpen(input: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    keepOpen?: boolean;
  }): { dispatch: OrchestrationDispatchRecord; retained: boolean } {
    const target = this.resolveTargetDispatch(input);
    const retained = input.keepOpen ?? true;
    const updated = this.host.store.setDispatchRetained(target.id, retained);
    this.host.emitChanged('worker:retained', updated.runId);
    return { dispatch: updated, retained };
  }

  async confirmWorkerPaneClosed(ptyId: string): Promise<void> {
    try {
      if (!this.host.closeWorkerPty) {
        if (!this.host.isPaneAlive(ptyId)) return;
        throw new Error('Terminal termination is unavailable');
      }
      const result = await this.host.closeWorkerPty(ptyId);
      if (result === false) throw new Error('Terminal termination could not be confirmed');
      if (result && typeof result === 'object' && 'ok' in result && result.ok === false) {
        throw new Error('error' in result && typeof result.error === 'string'
          ? result.error
          : 'Terminal termination could not be confirmed');
      }
    } catch (error) {
      throw new OrchestrationError(
        'operation_rejected',
        `Could not close worker terminal ${ptyId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async rollbackWorkerResources(ptyId?: string, worktreePath?: string | null): Promise<boolean> {
    if (ptyId) {
      try {
        await this.confirmWorkerPaneClosed(ptyId);
      } catch (error) {
        console.warn('[orchestration] worker launch cleanup could not confirm terminal closure:', error);
        return false;
      }
    }
    if (worktreePath) {
      try {
        await removeOwnedWorkerWorktree({ worktreePath });
      } catch (error) {
        console.warn('[orchestration] worker launch cleanup retained its worktree:', error);
      }
    }
    return true;
  }

  async mutateWorkerResources<T>(
    dispatch: OrchestrationDispatchRecord,
    mutation: () => Promise<T>,
  ): Promise<T> {
    const lineage = new Set([dispatch.id]);
    let root = dispatch;
    while (root.followUpOfDispatchId && !lineage.has(root.followUpOfDispatchId)) {
      const parent = this.host.store.getDispatchContext(root.followUpOfDispatchId);
      if (!parent) break;
      root = parent;
      lineage.add(root.id);
    }
    if (this.workerMutations.has(root.id)) {
      throw new OrchestrationError('operation_rejected', 'Another operation is updating this worker. Retry after it finishes.');
    }
    this.workerMutations.add(root.id);
    try {
      return await mutation();
    } finally {
      this.workerMutations.delete(root.id);
    }
  }

  async workerRetire({ dispatchId }: { dispatchId: string }) {
    const d = this.host.store.getDispatchContext(dispatchId);
    if (!d) throw new OrchestrationError('operation_rejected', '找不到指定的 Worker');
    return this.mutateWorkerResources(d, () => {
      if (d.releasedAt) throw new OrchestrationError('operation_rejected', 'Worker 已释放');
      if (!d.residentAfterIntegration) throw new OrchestrationError('operation_rejected', '只有合入后常驻的 Worker 可以退休');
      if (ACTIVE_DISPATCH_STATUSES.has(d.status) || this.codexWorkers.get(d.assigneeHandle)?.busy || this.codexSubmitting.has(d.id)) {
        throw new OrchestrationError('operation_rejected', 'Worker 仍在执行任务，暂不能退休');
      }
      return this.releaseWorker(d, {}, undefined, true);
    });
  }

  async workerRelease(input: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    keepPane?: boolean;
    keepWorktree?: boolean;
    keepBranch?: boolean;
    expectedBranchOid?: string | null;
    force?: boolean;
  }): Promise<{
    dispatch: OrchestrationDispatchRecord;
    closedPane: boolean;
    removedWorktree: boolean;
    removedBranch?: boolean;
    worktreeError?: string;
  }> {
    const rawTarget = this.resolveTargetDispatch(input);
    const dispatch = this.host.store.resolveDispatchLineage(rawTarget.id) ?? rawTarget;
    return this.mutateWorkerResources(dispatch, () => this.releaseWorker(dispatch, input));
  }

  async releaseWorker(
    dispatch: OrchestrationDispatchRecord,
    input: Parameters<OrchestrationService['workerRelease']>[0],
    integratedSnapshotOid?: string,
    finalizeResident = false,
  ) {
    if (this.host.store.getDispatchContext(dispatch.id)?.residentAfterIntegration && !finalizeResident) throw new OrchestrationError('operation_rejected', 'Resident Worker is retained until run-finalize');
    if (ACTIVE_DISPATCH_STATUSES.has(dispatch.status)) {
      throw new OrchestrationError(
        'operation_rejected',
        `Worker dispatch ${dispatch.id} is still active (${dispatch.status}). Call worker-stop to abort an active worker or wait for it to finish.`
      );
    }
    if (dispatch.releasedAt && (!dispatch.ownsWorktree || input.keepWorktree)) {
      return { dispatch, closedPane: false, removedWorktree: false };
    }

    if (!input.force && !integratedSnapshotOid && this.host.store.hasUnreadReportFromDispatch(dispatch.id)) {
      throw new OrchestrationError(
        'operation_rejected',
        `Unread worker report mail remains from ${dispatch.id}. Run \`${this.host.cliCommand} orchestration check\` before releasing, or pass --force.`
      );
    }

    const paneId = dispatch.assigneePaneId ?? dispatch.assigneeHandle;
    if (paneId && this.host.terminalTracker) {
      const transcript = this.host.terminalTracker.readFullTranscript(paneId);
      if (transcript) {
        this.host.store.archiveDispatchOutput(dispatch.id, transcript);
      }
    }

    const repoRootPath =
      dispatch.repoRootPath ??
      (dispatch.parentPaneId
        ? this.host.terminalTracker?.getTerminal(dispatch.parentPaneId)?.cwd ??
          this.host.sessionCoordinator(dispatch.parentPaneId)?.cwd
        : undefined) ??
      this.host.getDefaultCwd?.() ??
      null;

    const codex = this.codexWorkers.get(dispatch.assigneeHandle);
    const shouldCloseCodex = codex && !input.keepPane &&
      (!dispatch.retained || Boolean(input.force) || Boolean(integratedSnapshotOid));
    let closedPane = false;
    const shouldClosePane =
      Boolean(dispatch.ownsPane) &&
      Boolean(paneId) &&
      this.host.isPaneAlive(paneId) &&
      !input.keepPane &&
      (!dispatch.retained || Boolean(input.force) || Boolean(integratedSnapshotOid));
    // A pane explicitly kept open continues to use its worktree.
    const canCleanResources = shouldClosePane || shouldCloseCodex || !this.host.isPaneAlive(paneId);
    const worktreeToRemove = dispatch.ownsWorktree && !input.keepWorktree && canCleanResources ? dispatch.worktreePath : null;
    const branchOnlyCleanup =
      !worktreeToRemove &&
      !input.keepWorktree &&
      !input.keepBranch &&
      !dispatch.isDetachedReviewWorktree &&
      canCleanResources &&
      Boolean(dispatch.worktreePath && repoRootPath) &&
      Boolean(dispatch.ownsBranch && dispatch.branch?.startsWith(WORKER_BRANCH_PREFIX)) &&
      Boolean(dispatch.integrationStatus === 'merged' || input.force);
    const forceRemoveWorktree = Boolean(input.force || dispatch.isDetachedReviewWorktree);
    if (worktreeToRemove && !forceRemoveWorktree && !integratedSnapshotOid) await assertWorkerWorktreeClean(worktreeToRemove);

    if (shouldCloseCodex) await codex.close(true);

    if (shouldClosePane && paneId) {
      await this.confirmWorkerPaneClosed(paneId);
      this.host.spawnedWorkerPanes.delete(paneId);
      this.host.spawnedWorkerMeta.delete(paneId);
      this.host.markPtyExited(paneId);
      this.host.store.markDispatchPaneClosed(dispatch.id);
      closedPane = true;
      this.host.emitPaneClosed({
        ptyId: paneId,
        runId: dispatch.runId,
        taskId: dispatch.taskId,
        dispatchId: dispatch.id,
      });
    }

    if (integratedSnapshotOid && dispatch.ownsWorktree) {
      const verified = worktreeToRemove && !this.host.isPaneAlive(paneId)
        ? await Promise.all([
            captureWorkerSnapshotOid(worktreeToRemove, { rejectStagedDivergence: false }),
            dispatch.ownsBranch && dispatch.branch?.startsWith(WORKER_BRANCH_PREFIX) && repoRootPath
              ? resolveBranchRefOid(repoRootPath, dispatch.branch)
              : Promise.resolve(null),
          ]).catch(() => null)
        : null;
      const snapAfterShutdown = verified?.[0] ?? null;
      const branchOidAfterShutdown = verified?.[1] ?? null;
      const snapshotStillMatches = Boolean(
        snapAfterShutdown &&
          snapAfterShutdown.snapshotOid === integratedSnapshotOid &&
          snapAfterShutdown.stagedDivergentFiles.length === 0,
      );
      const branchStillMatches =
        !input.expectedBranchOid ||
        !branchOidAfterShutdown ||
        branchOidAfterShutdown === input.expectedBranchOid;
      if (!verified || !snapshotStillMatches || !branchStillMatches) {
        this.host.emitChanged('worker:release-incomplete', dispatch.runId);
        return {
          dispatch: this.host.store.getDispatchContext(dispatch.id) ?? dispatch,
          closedPane,
          removedWorktree: false,
          removedBranch: false,
          worktreeError:
            'Worker workspace changed after shutdown or could not be verified; retained worktree and branch.',
        };
      }
    }

    let removedWorktree = false;
    let removedBranch = false;
    let worktreeError: string | undefined;
    const cleanupWorktreePath = worktreeToRemove ?? (branchOnlyCleanup ? dispatch.worktreePath : null);
    if (cleanupWorktreePath) {
      if (!repoRootPath) throw new OrchestrationError('worktree_failed', 'Missing cleanup repository');
      if (finalizeResident) this.host.store.setDispatchResident(dispatch.id, null);
      try {
        const shouldDeleteBranch =
          !input.keepBranch &&
          Boolean(dispatch.ownsBranch && dispatch.branch?.startsWith(WORKER_BRANCH_PREFIX)) &&
          Boolean(dispatch.integrationStatus === 'merged' || input.force) &&
          (!integratedSnapshotOid || Boolean(input.expectedBranchOid));
        const res = await this.host.cleanup.submit({
          kind: dispatch.isDetachedReviewWorktree ? 'review_worktree.cleanup' : 'worker.release',
          runId: dispatch.runId, dispatchId: dispatch.id, worktreePath: cleanupWorktreePath, repoRootPath,
          worktreeBranch: dispatch.isDetachedReviewWorktree ? null : dispatch.branch ?? null,
          deleteBranch: !dispatch.isDetachedReviewWorktree && shouldDeleteBranch,
          expectedBranchOid: input.expectedBranchOid ?? (shouldDeleteBranch ? await resolveBranchRefOid(repoRootPath, dispatch.branch) : undefined) ?? undefined,
          expectedReviewHead: dispatch.isDetachedReviewWorktree ? dispatch.reviewSnapshotOid ?? undefined : undefined,
          allowUnmerged: Boolean(input.force || integratedSnapshotOid),
        }, forceRemoveWorktree || Boolean(integratedSnapshotOid), Boolean(input.force));
        removedWorktree = worktreeToRemove ? res.removed : false;
        removedBranch = res.removedBranch;
        if (worktreeToRemove && !res.removed) {
          worktreeError = `Worktree was not removed: ${worktreeToRemove}`;
        }
      } catch (error) {
        if (!dispatch.isDetachedReviewWorktree) throw error;
        worktreeError = String(error);
      }
    }

    for (const id of this.host.store.listDispatchAncestorIds(dispatch.id)) this.host.store.cleanupDispatchBrief(id);
    if (worktreeToRemove && !removedWorktree) {
      // Do NOT mark releasedAt when worktree deletion failed so cleanup remains retryable and honest.
      this.host.emitChanged('worker:release-incomplete', dispatch.runId);
      return {
        dispatch: this.host.store.getDispatchContext(dispatch.id) ?? dispatch,
        closedPane,
        removedWorktree: false,
        removedBranch,
        worktreeError,
      };
    }

    const released = this.host.store.markDispatchReleased(dispatch.id, {
      keepPane: !closedPane,
      keepWorktree: !removedWorktree,
      ...(removedBranch ? { keepBranch: false } : {}),
    });
    this.host.emitChanged('worker:released', released.runId);
    return { dispatch: released, closedPane, removedWorktree, removedBranch };
  }

  async workerStop(
    input: {
      dispatchId?: string;
      worker?: string;
      taskId?: string;
      reason?: string;
      removeWorktree?: boolean;
      force?: boolean;
    },
    visitedDispatchIds = new Set<string>()
  ): Promise<{
    dispatch: OrchestrationDispatchRecord;
    closedPane: boolean;
    removedWorktree: boolean;
    stoppedHelperIds: string[];
  }> {
    const rawTarget = this.resolveTargetDispatch(input);
    const dispatch = this.host.store.resolveDispatchLineage(rawTarget.id) ?? rawTarget;
    return this.mutateWorkerResources(dispatch, () => this.stopWorker(dispatch, input, visitedDispatchIds));
  }

  private async stopWorker(
    dispatch: OrchestrationDispatchRecord,
    input: Parameters<OrchestrationService['workerStop']>[0],
    visitedDispatchIds: Set<string>,
  ) {
    if (input.removeWorktree && dispatch.ownsWorktree && dispatch.worktreePath && !input.force) {
      await assertWorkerWorktreeClean(dispatch.worktreePath);
    }
    if (dispatch.executionMode === 'codex-app-server') {
      this.cancelPendingWorkerSteer(dispatch.assigneeHandle, 'Worker 已停止，引导未发送');
    }
    visitedDispatchIds.add(dispatch.id);
    const paneId = dispatch.assigneePaneId ?? dispatch.assigneeHandle;

    const lineageIds = new Set(this.host.store.listDispatchAncestorIds(dispatch.id));

    const stoppedHelperIds: string[] = [];
    const childSeedDispatches = this.host.store
      .listDispatches({ runId: dispatch.runId })
      .filter((child) => Boolean(child.creatorDispatchId && lineageIds.has(child.creatorDispatchId)));

    for (const seed of childSeedDispatches) {
      const child = this.host.store.resolveDispatchLineage(seed.id) ?? seed;
      if (visitedDispatchIds.has(child.id) || child.releasedAt) continue;
      if (child.retained && !input.force) continue;
      if (!ACTIVE_DISPATCH_STATUSES.has(child.status) && !child.ownsPane &&
          !this.codexWorkers.has(child.assigneeHandle)) continue;
      const childStopped = await this.workerStop(
        {
          dispatchId: child.id,
          reason: input.reason?.trim() || `Parent worker ${dispatch.id} stopped`,
          removeWorktree: input.removeWorktree,
          force: input.force,
        },
        visitedDispatchIds
      );
      stoppedHelperIds.push(child.id, ...childStopped.stoppedHelperIds);
    }

    const headless = dispatch.executionMode === 'codex-app-server';
    const codex = this.codexWorkers.get(dispatch.assigneeHandle);
    const shouldClosePane = !headless && Boolean(paneId && (dispatch.ownsPane || input.force));
    if (shouldClosePane) await this.confirmWorkerPaneClosed(paneId);

    this.host.approvals.cancelForDispatch(dispatch.id, input.reason || 'Worker stopped');
    this.host.nativeQuestions.cancelForDispatch(dispatch.id, input.reason || 'Worker stopped');
    if (!headless && paneId) {
      this.host.turnStopMonitor.cancelForPane(paneId);
      if (this.host.terminalTracker) {
        const transcript = this.host.terminalTracker.readFullTranscript(paneId);
        if (transcript) {
          this.host.store.archiveDispatchOutput(dispatch.id, transcript);
        }
      }
    }

    let settled = dispatch;
    if (ACTIVE_DISPATCH_STATUSES.has(dispatch.status)) {
      this.host.store.deleteDeferredDispatchPrompt(dispatch.id);
      this.host.waiters.cancel(`dispatch:${dispatch.id}`);
      this.host.waiters.notifyPrefix(`question:${dispatch.id}:`, 'status');
      settled = this.host.store.failDispatch(dispatch.id, 'worker_stopped', {
        forceFailTask: true,
        summary: input.reason?.trim() || 'Worker stopped by coordinator',
      });
      if (dispatch.reviewOfDispatchId || dispatch.reviewOfRunId) {
        this.host.store.updateDispatchReviewState(dispatch.id, { reviewStatus: 'rejected' });
        this.host.review.reconcileAnyReviewBatch(dispatch.id, {
          overrideVerdict: 'reject',
          failedReason: 'Reviewer stopped before completing verification',
        });
      }
    } else {
      this.host.store.updateDispatchStage(dispatch.id, 'stopped');
      settled = this.host.store.getDispatchContext(dispatch.id) ?? settled;
    }

    if (codex) {
      this.host.archiveWorkerTimeline(dispatch.assigneeHandle, dispatch.id);
      await codex.close(true);
    }

    let closedPane = false;
    if (shouldClosePane) {
      this.host.spawnedWorkerPanes.delete(paneId);
      this.host.spawnedWorkerMeta.delete(paneId);
      this.host.markPtyExited(paneId);
      this.host.store.markDispatchPaneClosed(settled.id);
      closedPane = true;
      this.host.emitPaneClosed({
        ptyId: paneId,
        runId: dispatch.runId,
        taskId: dispatch.taskId,
        dispatchId: dispatch.id,
      });
    }

    const repoRootPath =
      dispatch.repoRootPath ??
      (dispatch.parentPaneId
        ? this.host.terminalTracker?.getTerminal(dispatch.parentPaneId)?.cwd ??
          this.host.sessionCoordinator(dispatch.parentPaneId)?.cwd
        : undefined) ??
      this.host.getDefaultCwd?.() ??
      null;

    let removedWorktree = false;
    if (input.removeWorktree && dispatch.ownsWorktree && dispatch.worktreePath) {
      this.host.store.setDispatchResident(settled.id, null);
      if (repoRootPath && !this.host.isPaneAlive(paneId)) {
        const res = await this.host.cleanup.submit({
          kind: dispatch.isDetachedReviewWorktree ? 'review_worktree.cleanup' : 'worker.stop_worktree',
          runId: settled.runId,
          dispatchId: settled.id,
          worktreePath: dispatch.worktreePath,
          repoRootPath,
          worktreeBranch: dispatch.isDetachedReviewWorktree ? null : dispatch.branch ?? null,
          deleteBranch: false,
          expectedReviewHead: dispatch.isDetachedReviewWorktree ? dispatch.reviewSnapshotOid ?? undefined : undefined,
        }, Boolean(input.force || dispatch.isDetachedReviewWorktree), Boolean(input.force));
        removedWorktree = res.removed;
      } else {
        const res = await removeOwnedWorkerWorktree({
          worktreePath: dispatch.worktreePath,
          repoRootPath,
          force: input.force,
        });
        removedWorktree = res.removed;
        if (removedWorktree) {
          this.host.store.markDispatchWorktreeRemoved(settled.id);
        }
      }
    }

    for (const id of lineageIds) this.host.store.cleanupDispatchBrief(id);
    this.host.emitChanged('worker:stopped', settled.runId);
    return {
      dispatch: this.host.store.getDispatchContext(settled.id) ?? settled,
      closedPane,
      removedWorktree,
      stoppedHelperIds,
    };
  }

  workerAbandon(input: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    reason?: string;
  }): {
    dispatch: OrchestrationDispatchRecord;
    task: OrchestrationTaskRecord;
    warning: string;
  } {
    const rawTarget = this.resolveTargetDispatch(input);
    const dispatch = this.host.store.resolveDispatchLineage(rawTarget.id) ?? rawTarget;
    const paneId = dispatch.assigneePaneId ?? dispatch.assigneeHandle;
    const headless = dispatch.executionMode === 'codex-app-server';
    const codex = headless ? this.codexWorkers.get(dispatch.assigneeHandle) : undefined;
    if (codex) this.archiveCodexOutput(codex, dispatch.id);

    this.host.approvals.cancelForDispatch(dispatch.id, input.reason || 'Worker abandoned');
    this.host.nativeQuestions.cancelForDispatch(dispatch.id, input.reason || 'Worker abandoned');
    if (codex) this.host.archiveWorkerTimeline(dispatch.assigneeHandle, dispatch.id);
    if (!headless && paneId) {
      this.host.turnStopMonitor.cancelForPane(paneId);
      if (this.host.terminalTracker) {
        const transcript = this.host.terminalTracker.readFullTranscript(paneId);
        if (transcript) {
          this.host.store.archiveDispatchOutput(dispatch.id, transcript);
        }
      }
    }

    let settled = dispatch;
    if (ACTIVE_DISPATCH_STATUSES.has(dispatch.status)) {
      this.host.store.deleteDeferredDispatchPrompt(dispatch.id);
      this.host.waiters.cancel(`dispatch:${dispatch.id}`);
      this.host.waiters.notifyPrefix(`question:${dispatch.id}:`, 'status');
      settled = this.host.store.failDispatch(dispatch.id, 'abandoned', {
        forceFailTask: true,
        summary: input.reason?.trim() || 'Worker dispatch abandoned by coordinator',
      });
      if (dispatch.reviewOfDispatchId || dispatch.reviewOfRunId) {
        this.host.store.updateDispatchReviewState(dispatch.id, { reviewStatus: 'rejected' });
        this.host.review.reconcileAnyReviewBatch(dispatch.id, {
          overrideVerdict: 'reject',
          failedReason: 'Reviewer dispatch abandoned before completing verification',
        });
      }
    }
    if (codex) void codex.close(true);
    const warning = headless
      ? 'Dispatch abandoned; its headless Codex session has been retired.'
      : 'Dispatch abandoned in orchestration state without killing any external process; use worker-stop to terminate the PTY.';
    this.host.emitChanged('worker:abandoned', settled.runId);
    return {
      dispatch: this.host.store.getDispatchContext(settled.id) ?? settled,
      task: this.host.store.requireTask(settled.taskId),
      warning,
    };
  }

  /** Timeline and captured diff are arbitrary tool output: strip dispatch credentials, common secret shapes and bare 64-hex tokens. */
  private redactToolOutput(text: string): string {
    return redactVerificationOutput(this.host.store.redactDispatchCredentials(text))
      .replace(/\b[a-f0-9]{64}\b/gi, '<redacted>');
  }

  /** Whether a dispatch had an unknown-result turn (either awaiting reconciliation or already reconciled). */
  isUnknownResultAttempt(dispatch: OrchestrationDispatchRecord): boolean {
    return dispatch.stage === 'needs_reconciliation' ||
      dispatch.codexDeliveryFailure === 'unknown_acceptance' ||
      Boolean(dispatch.reconciliation);
  }

  /** A turn whose result is unknown, not yet given a verdict: the host never resends it. */
  needsReconciliationVerdict(dispatch: OrchestrationDispatchRecord): boolean {
    return !dispatch.reconciliation &&
      (dispatch.stage === 'needs_reconciliation' || dispatch.codexDeliveryFailure === 'unknown_acceptance');
  }

  /** Guards follow-up messaging and handoffs from touching an unreconciled or non-`continue` attempt. */
  assertReconciledForContinuation(dispatch: OrchestrationDispatchRecord, verb = 'continue this task'): void {
    if (this.needsReconciliationVerdict(dispatch) ||
        (dispatch.reconciliation && dispatch.reconciliation.verdict !== 'continue')) {
      throw new OrchestrationError(
        'operation_rejected',
        dispatch.reconciliation
          ? `This Worker's unknown-result turn was reconciled as ${dispatch.reconciliation.verdict}; it cannot ${verb}.`
          : 'This Worker\'s last turn has an unknown result. Check the evidence (reconcile_worker action="inspect") and record a verdict (reconcile_worker action="decide") before another agent continues the task.',
        { code: 'needs_reconciliation' },
      );
    }
  }

  private assertCanRestartReconciled(dispatch: OrchestrationDispatchRecord): void {
    if (dispatch.reviewOfDispatchId || dispatch.reviewOfRunId) {
      throw new OrchestrationError(
        'operation_rejected',
        'Adversarial reviewers are one-shot and cannot be restarted with verdict="restart"; record verdict="abandon" and start a fresh delegate_task(reviewOf=...).',
        { code: 'reviewer_not_restartable' },
      );
    }
    if (this.host.store.getLatestDispatchForTask(dispatch.taskId)?.id !== dispatch.id) {
      throw new OrchestrationError('operation_rejected', '请先停止旧派发。每次待核对派发只能重试一次。', { code: 'already_retried' });
    }
    if (!dispatch.repoRootPath || !dispatch.baseCommit) {
      throw new OrchestrationError(
        'operation_rejected',
        '无法确认独立工作树的基线，不能使用 restart；请改判 continue / abandon 或由人工核对。',
        { code: 'restart_base_unavailable' },
      );
    }
  }

  /**
   * Read-only evidence check of an unknown-result turn: the Worker's timeline, the diff captured
   * when delivery failed, and the worktree as it is now. Records the inspection so a verdict can
   * cite it; nothing in the worktree or the dispatch changes.
   */
  async inspectReconciliation(dispatch: OrchestrationDispatchRecord, from: string): Promise<{ evidenceId: string; snapshotOid: string | null; evidence: string }> {
    if (!this.needsReconciliationVerdict(dispatch)) {
      throw new OrchestrationError('operation_rejected', `Worker dispatch ${dispatch.id} has no unknown-result turn to reconcile.`, { code: 'not_reconcilable' });
    }
    const redact = (text: string) => this.host.store.redactDispatchCredentials(text);
    const cwd = dispatch.worktreePath ?? dispatch.providerCwd ?? null;
    const snapshot = cwd && existsSync(cwd)
      ? await captureWorkerSnapshotOid(cwd, { rejectStagedDivergence: false }).catch(() => null)
      : null;
    const timeline = this.host.workerTimelines.get(dispatch.assigneeHandle)?.snapshot() ?? this.host.store.getArchivedTimeline(dispatch.id);
    const turns = (timeline?.turns ?? []).filter((turn) => turn.dispatchId === dispatch.id);
    const lastTurn = turns.at(-1);
    const digest = curateHandoffTimeline(timeline, {
      redact: (text) => this.redactToolOutput(text), dispatchIds: new Set([dispatch.id]), cwd, maxChars: 1_500,
    });
    const rawDiff = dispatch.reconciliationDiff?.trim() ?? '';
    const diff = rawDiff ? this.redactToolOutput(rawDiff) : '';
    const dirty = (snapshot?.dirtyFiles ?? []).map((path) => path.replace(/\\/g, '/'));
    const evidenceId = `rinsp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const evidence = [
      `Evidence ${evidenceId} for dispatch ${dispatch.id} (stage ${dispatch.stage}${dispatch.codexDeliveryFailure ? `, delivery ${dispatch.codexDeliveryFailure}` : ''}).`,
      lastTurn
        ? `Timeline: ${turns.length} turn(s); last turn ${lastTurn.status}${lastTurn.stopReason ? ` (${lastTurn.stopReason})` : ''}, ${lastTurn.items.length} item(s).`
        : 'Timeline: no turn of this dispatch was recorded.',
      ...(digest ? [digest] : []),
      cwd
        ? snapshot?.snapshotOid
          ? `Worktree now: snapshot ${snapshot.snapshotOid.slice(0, 12)}, ${dirty.length} uncommitted path(s)${dirty.length ? `: ${dirty.slice(0, 20).join(', ')}` : ''}.`
          : 'Worktree now: missing or not a Git worktree.'
        : 'Worktree: none.',
      diff ? `Diff captured when delivery failed (${diff.split('\n').length} line(s)):\n${diff.slice(0, 2_000)}` : 'No diff was captured when delivery failed.',
    ].join('\n');
    this.host.store.appendObservationFact({
      runId: dispatch.runId, dispatchId: dispatch.id, workerId: dispatch.assigneeHandle, kind: 'reconciliation_inspected',
      data: {
        evidenceId, snapshotOid: snapshot?.snapshotOid ?? null, dirtyFiles: dirty.length,
        turns: turns.length, lastTurnStatus: lastTurn?.status ?? null, capturedDiff: diff.length > 0,
        hostId: 'local', actor: from === 'user' ? 'person' : 'coordinator',
      },
    });
    await this.host.store.flushDurable();
    return { evidenceId, snapshotOid: snapshot?.snapshotOid ?? null, evidence: redact(evidence) };
  }

  /**
   * Records the verdict on an unknown-result turn after an evidence check, once: `continue` keeps
   * the worktree for a follow-up or handoff, `restart` stops the attempt and retries the task once
   * from its verified base, `abandon` stops it for good. The old turn is never resent.
   */
  async reconcileWorker(
    dispatch: OrchestrationDispatchRecord,
    input: { from: string; verdict: OrchestrationReconciliationVerdict; evidenceId?: string; summary?: string },
  ): Promise<Record<string, unknown>> {
    const verdict = input.verdict;
    if (verdict !== 'continue' && verdict !== 'restart' && verdict !== 'abandon') {
      throw new OrchestrationError('invalid_argument', 'verdict must be continue, restart or abandon.');
    }
    const summary = this.host.store.redactDispatchCredentials(input.summary?.replace(/\s+/g, ' ').trim() ?? '');
    const recorded = await this.mutateWorkerResources(dispatch, async () => {
      const current = this.host.store.getDispatchContext(dispatch.id) ?? dispatch;
      if (current.reconciliation) {
        throw new OrchestrationError('operation_rejected', `Dispatch ${current.id} was already reconciled (${current.reconciliation.verdict}).`,
          { code: 'already_reconciled', verdict: current.reconciliation.verdict });
      }
      if (!this.needsReconciliationVerdict(current)) {
        throw new OrchestrationError('operation_rejected', `Worker dispatch ${current.id} has no unknown-result turn to reconcile.`, { code: 'not_reconcilable' });
      }
      const inspected = this.host.store.listObservationFacts({ runId: current.runId, dispatchId: current.id })
        .filter((fact) => fact.kind === 'reconciliation_inspected').at(-1);
      if (!inspected || !input.evidenceId?.trim() || inspected.data.evidenceId !== input.evidenceId.trim()) {
        throw new OrchestrationError('operation_rejected',
          'Check the evidence first: reconcile_worker(action="inspect") reads the timeline, the captured diff and the worktree, then pass its evidenceId with the verdict.',
          { code: 'reconciliation_evidence_required' });
      }
      if (summary.length < 10) {
        throw new OrchestrationError('invalid_argument', 'Give the verdict a short evidence summary (reason): what the timeline, diff and worktree showed.');
      }
      if (verdict === 'restart') {
        this.assertCanRestartReconciled(current);
        this.host.store.assertDispatchCapacity();
      }
      const cwd = current.worktreePath ?? current.providerCwd ?? null;
      const now = cwd && existsSync(cwd)
        ? await captureWorkerSnapshotOid(cwd, { rejectStagedDivergence: false }).catch(() => null)
        : null;
      if ((now?.snapshotOid ?? null) !== (inspected.data.snapshotOid ?? null)) {
        throw new OrchestrationError('operation_rejected', 'The worktree changed since the evidence check; inspect again before deciding.',
          { code: 'reconciliation_evidence_stale' });
      }
      if (ACTIVE_DISPATCH_STATUSES.has(current.status) || this.codexWorkers.get(current.assigneeHandle)?.alive) {
        await this.stopWorker(current, { dispatchId: current.id, reason: `Reconciled: ${verdict}` }, new Set());
      }
      const actor = input.from === 'user' ? 'person' as const : 'coordinator' as const;
      let saved!: OrchestrationDispatchRecord;
      this.host.store.runMutation(() => {
        saved = this.host.store.recordDispatchReconciliation(current.id, {
          verdict, evidenceId: input.evidenceId!.trim(), snapshotOid: now?.snapshotOid ?? null, summary, actor, hostId: 'local',
        });
        this.host.store.appendObservationFact({
          runId: current.runId, dispatchId: current.id, workerId: current.assigneeHandle, kind: 'reconciliation_verdict',
          data: { verdict, evidenceId: input.evidenceId!.trim(), snapshotOid: now?.snapshotOid ?? null, summary, hostId: 'local', actor },
        });
        const role = this.host.delegation.resolveRoleNameForDispatch(current) || current.id;
        this.host.store.insertMessage({
          runId: current.runId, from: input.from, to: `run:${current.runId}`, type: 'status',
          subject: `核对结论 @${role}：${verdict === 'continue' ? '继续' : verdict === 'restart' ? '重启' : '放弃'}`,
          body: `${summary}\n（证据 ${input.evidenceId!.trim()}，快照 ${now?.snapshotOid?.slice(0, 12) ?? '无'}；原回合未重发）`,
          kind: 'update',
        });
      });
      await this.host.store.flushDurable();
      this.host.emitChanged('worker:reconciled', current.runId);
      return saved;
    });
    if (verdict !== 'restart') {
      return {
        action: 'reconcile', verdict, dispatch: recorded,
        nextStep: verdict === 'continue'
          ? 'Continue in the same worktree with message_worker, or hand it off with manage_worker(action="handoff").'
          : 'The attempt is stopped. Release it with manage_worker(action="release", force=true) once nothing in the worktree is needed.',
      };
    }
    const restarted = await this.workerStart({
      from: input.from, runId: recorded.runId, retryOfDispatchId: recorded.id,
      ...(recorded.readOnly ? { readOnly: true } : {}),
      ...(recorded.workerPolicy ? { policy: recorded.workerPolicy } : {}),
      ...(typeof recorded.workerNetwork === 'boolean' ? { network: recorded.workerNetwork } : {}),
      ...(recorded.allowSubWorkers ? { allowSubWorkers: true } : {}),
      ...(recorded.cliId ? { cliId: recorded.cliId } : {}),
      ...(recorded.model ? { model: recorded.model } : {}),
      ...(recorded.effort ? { effort: recorded.effort } : {}),
    });
    return { action: 'reconcile', verdict, dispatch: recorded, restartedDispatch: restarted.dispatch };
  }
  hasCodexWorkers(): boolean {
    return this.codexWorkers.size > 0;
  }

  /** Closes every headless Worker session and waits for in-flight turn diffs. */
  async closeAllCodexWorkers(): Promise<void> {
    await Promise.all([
      ...[...this.codexWorkers.values()].map((codex) => codex.close(true)),
      ...this.pendingCodexTurnDiffs,
    ]);
  }
}
