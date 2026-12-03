import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { AtomicSnapshotWriter } from '../persistence/atomic-snapshot-writer.js';
import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js';
import {
  ORCHESTRATION_STATE_MIGRATIONS,
  ORCHESTRATION_STATE_VERSION,
  migrateOrchestrationState,
  type OrchestrationStateMigration,
} from './orchestration-state-migrations.js';
import { OrchestrationError } from './orchestration-types.js';
import { cloneTaskContext } from './worker-brief-context.js';
import { ACTIVE_DISPATCH_STATUSES } from './orchestration-lifecycle-graph.js';
import { mapTimelineStrings } from './worker-timeline.js';
import { listActiveDeferredPrompts, redactDispatchCredentialText, toDeferredPromptTemplate } from './orchestration-security-store.js';
import type { OrchestrationCleanupOutboxEntry } from './cleanup-outbox.js';
import type {
  OrchestrationCoordinatorRunRecord,
  OrchestrationDeliveryRecord,
  OrchestrationDispatchRecord,
  OrchestrationDispatchStage,
  OrchestrationGateRecord,
  OrchestrationMemberCursor,
  OrchestrationMessageRecord,
  OrchestrationPersistedState,
  OrchestrationRequestReceipt,
  OrchestrationQuestionRecord,
  OrchestrationRunRecord,
  OrchestrationTaskRecord,
  OrchestrationResumeClaim,
  OrchestrationWorkerHandoff,
  OrchestrationObservationFact,
  OrchestrationVerificationRecord,
  OrchestrationPersistenceHealth,
  OrchestrationPersistenceStatus,
} from './orchestration-types.js';

export interface DeferredDispatchPrompt {
  ptyId: string;
  prompt: string;
  submit: boolean;
}

/** In-memory orchestration state shared by every sub-store. */
export class OrchestrationStoreState {
  requestReceipts: OrchestrationRequestReceipt[] = [];
  nextSequence = 1;
  currentRunByConsumer = new Map<string, string>();
  runs = new Map<string, OrchestrationRunRecord>();
  tasks = new Map<string, OrchestrationTaskRecord>();
  dispatches = new Map<string, OrchestrationDispatchRecord>();
  gates = new Map<string, OrchestrationGateRecord>();
  messages = new Map<string, OrchestrationMessageRecord>();
  messageOrder: string[] = [];
  deliveries = new Map<string, OrchestrationDeliveryRecord>();
  readonly boardReadersByMessageId = new Map<string, Set<string>>();
  consumerReadByMessageId = new Map<string, Set<string>>();
  consumerDeliveredByMessageId = new Map<string, Set<string>>();
  questions = new Map<string, OrchestrationQuestionRecord>();
  coordinatorRuns = new Map<string, OrchestrationCoordinatorRunRecord>();
  dispatchCapabilities = new Map<string, string>();
  readonly deferredPrompts = new Map<string, DeferredDispatchPrompt>();
  nextBoardSeqByRun = new Map<string, number>();
  memberCursorsByRun = new Map<string, Map<string, OrchestrationMemberCursor>>();
  resumeClaims = new Map<string, OrchestrationResumeClaim>();
  workerHandoffs = new Map<string, OrchestrationWorkerHandoff>();
  cleanupOutbox: import('./cleanup-outbox.js').OrchestrationCleanupOutboxEntry[] = [];
  observationFacts: OrchestrationObservationFact[] = [];
  nextObservationFactSeq = 1;
  verifications = new Map<string, OrchestrationVerificationRecord>();
}

export function emptyPersistedState(): OrchestrationPersistedState {
  return {
    version: 1,
    nextSequence: 1,
    currentRunByConsumer: {},
    runs: [],
    tasks: [],
    dispatches: [],
    gates: [],
    messages: [],
    deliveries: [],
    consumerReadByMessageId: {},
    consumerDeliveredByMessageId: {},
    questions: [],
    coordinatorRuns: [],
    capabilities: {},
    nextBoardSeqByRun: {},
    memberCursorsByRun: {},
  };
}

export function cloneMessageRecord(msg: OrchestrationMessageRecord): OrchestrationMessageRecord {
  return {
    ...msg,
    ...(msg.receipts ? { receipts: { ...msg.receipts } } : {}),
    ...(msg.mentions ? { mentions: [...msg.mentions] } : {}),
    ...(msg.refs ? { refs: [...msg.refs] } : {}),
    ...(msg.artifacts
      ? {
          artifacts: {
            ...msg.artifacts,
            ...(msg.artifacts.changedFiles ? { changedFiles: [...msg.artifacts.changedFiles] } : {}),
            ...(msg.artifacts.uncertainties ? { uncertainties: [...msg.artifacts.uncertainties] } : {}),
          },
        }
      : {}),
  };
}

export function cloneRunRecord(run: OrchestrationRunRecord): OrchestrationRunRecord {
  return {
    ...run,
    ...(run.reviewDecision ? { reviewDecision: { ...run.reviewDecision } } : {}),
    ...(run.finalizedBatches ? { finalizedBatches: run.finalizedBatches.map(batch => ({ ...batch, members: { ...batch.members } })) } : {}),
    ...(run.integrationIntent ? { integrationIntent: { ...run.integrationIntent, ...(run.integrationIntent.reviewDecision ? { reviewDecision: { ...run.integrationIntent.reviewDecision } } : {}), members: run.integrationIntent.members ? { ...run.integrationIntent.members } : undefined } } : {}),
    ...(run.runReviewFindings
      ? { runReviewFindings: run.runReviewFindings.map((f) => ({ ...f })) }
      : {}),
  };
}

export function cloneTaskRecord(task: OrchestrationTaskRecord): OrchestrationTaskRecord {
  const clonedContext = cloneTaskContext(task.taskContext);
  return {
    ...task,
    deps: [...task.deps],
    ...(task.codeDeps ? { codeDeps: [...task.codeDeps] } : {}),
    ...(task.queuedLaunch ? { queuedLaunch: { ...task.queuedLaunch } } : {}),
    ...(task.workerLaunchIntent ? { workerLaunchIntent: { ...task.workerLaunchIntent } } : {}),
    ...(clonedContext ? { taskContext: clonedContext } : {}),
  };
}

export function generatePrefixedId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

type SnapshotHydrationMode = 'normal' | 'backup' | 'readonly';

export function hydrateOrchestrationState(
  state: OrchestrationStoreState,
  parsed: Partial<OrchestrationPersistedState>,
  now: string,
  mode: SnapshotHydrationMode = 'normal',
): void {
  state.requestReceipts = (parsed.requestReceipts ?? []).map(receipt => ({ ...receipt }));
  state.nextSequence = typeof parsed.nextSequence === 'number' && parsed.nextSequence > 0
    ? parsed.nextSequence
    : 1;
  state.currentRunByConsumer.clear();
  if (parsed.currentRunByConsumer && typeof parsed.currentRunByConsumer === 'object') {
    for (const [k, v] of Object.entries(parsed.currentRunByConsumer)) {
      if (typeof v === 'string') {
        state.currentRunByConsumer.set(k, v);
      }
    }
  }

  state.runs.clear();
  for (const run of parsed.runs ?? []) {
    if (run && typeof run.id === 'string') {
      state.runs.set(run.id, cloneRunRecord(run));
    }
  }

  state.tasks.clear();
  for (const task of parsed.tasks ?? []) {
    if (task && typeof task.id === 'string') {
      const normalizedContext = cloneTaskContext(task.taskContext);
      state.tasks.set(task.id, {
        ...task,
        deps: [...(task.deps ?? [])],
        ...(normalizedContext ? { taskContext: normalizedContext } : {}),
      });
    }
  }

  state.dispatches.clear();
  for (const dispatch of parsed.dispatches ?? []) {
    if (dispatch && typeof dispatch.id === 'string') {
      let defaultStage: OrchestrationDispatchStage = 'starting';
      if (dispatch.releasedAt) defaultStage = 'released';
      else if (dispatch.status === 'completed') defaultStage = 'done';
      else if (dispatch.status === 'failed' || dispatch.status === 'circuit_broken') {
        defaultStage = dispatch.lastFailureReason === 'worker_stopped' ? 'stopped' : 'failed';
      } else if (dispatch.startObservation === 'permission') defaultStage = 'waiting_permission';
      else if (dispatch.startObservation === 'observed') defaultStage = 'working';
      const { readOnly: rawReadOnly, hadWriteAccess: rawHadWriteAccess, ...dispatchRest } = dispatch;
      state.dispatches.set(dispatch.id, {
        ...dispatchRest,
        ...(typeof rawReadOnly === 'boolean' ? { readOnly: rawReadOnly } : {}),
        ...(rawHadWriteAccess === true ? { hadWriteAccess: true } : {}),
        ...(dispatch.reviewDecision ? { reviewDecision: { ...dispatch.reviewDecision } } : {}),
        creatorDispatchId: dispatch.creatorDispatchId ?? null,
        parentPaneId: dispatch.parentPaneId ?? null,
        worktreePath: dispatch.worktreePath ?? null,
        branch: dispatch.branch ?? null,
        ownsWorktree: dispatch.ownsWorktree ?? false,
        ownsPane: dispatch.ownsPane ?? false,
        cliId: dispatch.cliId ?? null,
        model: dispatch.model ?? null,
        effort: dispatch.effort ?? null,
        processGeneration: dispatch.processGeneration ?? 1,
        stage: dispatch.stage ?? defaultStage,
        turnStopReportedGeneration: dispatch.turnStopReportedGeneration ?? null,
        followUpOfDispatchId: dispatch.followUpOfDispatchId ?? null,
        retained: dispatch.retained ?? false,
        releasedAt: dispatch.releasedAt ?? null,
        archivedOutput: dispatch.archivedOutput ?? null,
        startObservation: dispatch.startObservation ?? 'pending',
        startObservationReason: dispatch.startObservationReason ?? null,
        turnStartedAt: dispatch.turnStartedAt ?? null,
        promptSentAt: dispatch.promptSentAt ?? null,
        queuedWorkingBaseline: dispatch.queuedWorkingBaseline ?? null,
        staleWarningAt: dispatch.staleWarningAt ?? null,
      });
    }
  }

  state.gates.clear();
  for (const gate of parsed.gates ?? []) {
    if (gate && typeof gate.id === 'string') {
      state.gates.set(gate.id, { ...gate, options: [...(gate.options ?? [])] });
    }
  }

  state.nextBoardSeqByRun.clear();
  if (parsed.nextBoardSeqByRun && typeof parsed.nextBoardSeqByRun === 'object') {
    for (const [runId, nextSeq] of Object.entries(parsed.nextBoardSeqByRun)) {
      if (typeof nextSeq === 'number' && Number.isInteger(nextSeq) && nextSeq > 0) {
        state.nextBoardSeqByRun.set(runId, nextSeq);
      }
    }
  }

  state.memberCursorsByRun.clear();
  if (parsed.memberCursorsByRun && typeof parsed.memberCursorsByRun === 'object') {
    for (const [runId, byMember] of Object.entries(parsed.memberCursorsByRun)) {
      if (!byMember || typeof byMember !== 'object') continue;
      const memberMap = new Map<string, OrchestrationMemberCursor>();
      for (const [memberKey, rawCursor] of Object.entries(byMember)) {
        if (!rawCursor || typeof rawCursor !== 'object') continue;
        memberMap.set(memberKey, {
          ...(typeof rawCursor.lastMentionReadSeq === 'number' && Number.isSafeInteger(rawCursor.lastMentionReadSeq) && rawCursor.lastMentionReadSeq > 0
            ? { lastMentionReadSeq: rawCursor.lastMentionReadSeq } : {}),
          lastReadSeq:
            typeof rawCursor.lastReadSeq === 'number' && Number.isFinite(rawCursor.lastReadSeq)
              ? Math.max(0, Math.floor(rawCursor.lastReadSeq))
              : 0,
          lastPostSeq:
            typeof rawCursor.lastPostSeq === 'number' && Number.isFinite(rawCursor.lastPostSeq)
              ? Math.max(0, Math.floor(rawCursor.lastPostSeq))
              : 0,
          lastDeliveredSeq:
            typeof rawCursor.lastDeliveredSeq === 'number' &&
            Number.isFinite(rawCursor.lastDeliveredSeq)
              ? Math.max(0, Math.floor(rawCursor.lastDeliveredSeq))
              : 0,
        });
      }
      if (memberMap.size > 0) {
        state.memberCursorsByRun.set(runId, memberMap);
      }
    }
  }

  state.messages.clear();
  state.messageOrder = [];
  const sortedMsgs = [...(parsed.messages ?? [])].sort((a, b) => a.seq - b.seq);
  for (const msg of sortedMsgs) {
    if (msg && typeof msg.id === 'string') {
      const cloned = cloneMessageRecord(msg);
      if (cloned.type !== 'heartbeat') {
        if (
          typeof cloned.boardSeq === 'number' &&
          Number.isInteger(cloned.boardSeq) &&
          cloned.boardSeq > 0
        ) {
          const curNext = state.nextBoardSeqByRun.get(cloned.runId) ?? 1;
          if (cloned.boardSeq >= curNext) {
            state.nextBoardSeqByRun.set(cloned.runId, cloned.boardSeq + 1);
          }
        } else {
          const assigned = state.nextBoardSeqByRun.get(cloned.runId) ?? 1;
          cloned.boardSeq = assigned;
          state.nextBoardSeqByRun.set(cloned.runId, assigned + 1);
        }
      }
      state.messages.set(cloned.id, cloned);
      state.messageOrder.push(cloned.id);
      if (cloned.seq >= state.nextSequence) {
        state.nextSequence = cloned.seq + 1;
      }
    }
  }

  state.deliveries.clear();
  for (const delivery of parsed.deliveries ?? []) {
    if (delivery && typeof delivery.id === 'string') {
      state.deliveries.set(delivery.id, { ...delivery, messageIds: [...(delivery.messageIds ?? [])] });
    }
  }

  state.boardReadersByMessageId.clear();
  for (const [id, roles] of Object.entries(parsed.boardReadersByMessageId ?? {})) {
    if (state.messages.has(id) && Array.isArray(roles)) {
      const normalized = roles
        .filter((role): role is string => typeof role === 'string')
        .map((role) => role.trim().replace(/^@+/, '').toLowerCase())
        .filter(Boolean);
      if (normalized.length > 0) {
        state.boardReadersByMessageId.set(id, new Set(normalized));
      }
    }
  }
  state.consumerReadByMessageId.clear();
  for (const [msgId, consumers] of Object.entries(parsed.consumerReadByMessageId ?? {})) {
    if (Array.isArray(consumers) && consumers.length > 0) {
      state.consumerReadByMessageId.set(
        msgId,
        new Set(consumers.filter((c): c is string => typeof c === 'string' && c.length > 0))
      );
    }
  }

  state.consumerDeliveredByMessageId.clear();
  for (const [msgId, consumers] of Object.entries(parsed.consumerDeliveredByMessageId ?? {})) {
    if (Array.isArray(consumers) && consumers.length > 0) {
      state.consumerDeliveredByMessageId.set(
        msgId,
        new Set(consumers.filter((c): c is string => typeof c === 'string' && c.length > 0))
      );
    }
  }

  state.questions.clear();
  for (const q of parsed.questions ?? []) {
    if (q && typeof q.messageId === 'string') {
      state.questions.set(q.messageId, { ...q, options: [...(q.options ?? [])] });
    }
  }

  state.coordinatorRuns.clear();
  for (const cr of parsed.coordinatorRuns ?? []) {
    if (cr && typeof cr.id === 'string') {
      // After process restart, previously running coordinator loops are no longer executing.
      const recovered = cr.status === 'running' || cr.status === 'paused'
        ? { ...cr, status: 'stopped' as const, endedAt: cr.endedAt ?? now }
        : { ...cr };
      state.coordinatorRuns.set(cr.id, recovered);
    }
  }

  state.dispatchCapabilities.clear();
  for (const [dispatchId, capability] of Object.entries(parsed.capabilities ?? {})) {
    if (typeof capability === 'string' && capability) {
      state.dispatchCapabilities.set(dispatchId, capability);
    }
  }
  for (const dispatch of state.dispatches.values()) {
    if (dispatch.archivedOutput) dispatch.archivedOutput = redactDispatchCredentialText(state.dispatchCapabilities, dispatch.archivedOutput);
    if (dispatch.archivedTimeline) {
      dispatch.archivedTimeline = mapTimelineStrings(dispatch.archivedTimeline, (text) => redactDispatchCredentialText(state.dispatchCapabilities, text));
    }
    delete dispatch.hasArchivedTimeline;
  }
  state.resumeClaims.clear();
  for (const claim of parsed.resumeClaims ?? []) {
    if (claim && typeof claim.id === 'string' && typeof claim.workerId === 'string' && typeof claim.cwd === 'string') {
      // The process that held it belonged to an earlier app run; it stays fenced until that process is gone.
      state.resumeClaims.set(claim.id, { ...claim, status: 'stale', pid: Number.isSafeInteger(claim.pid) ? claim.pid : null });
    }
  }
  state.workerHandoffs.clear();
  for (const handoff of parsed.workerHandoffs ?? []) {
    if (!handoff || typeof handoff.id !== 'string' || typeof handoff.sourceDispatchId !== 'string') continue;
    // Older handoffs embedded private author notes in the successor's persisted task spec.
    const successor = handoff.targetDispatchId && state.dispatches.get(handoff.targetDispatchId);
    const task = successor && state.tasks.get(successor.taskId);
    if (task && typeof task.spec === 'string' && handoff.context) {
      task.spec = task.spec.replace(`### Handoff Context\n\n${handoff.context}\n\n### Original Task`, '### Original Task');
    }
    // A handoff cut off mid-way may have left a second agent running; a person decides what happens next.
    const interrupted = handoff.status === 'pending' || handoff.status === 'active';
    state.workerHandoffs.set(handoff.id, interrupted
      ? {
        ...handoff, status: 'needs_attention', announcedAt: null, updatedAt: now,
        reason: 'AhaStation stopped during this handoff. Check the worktree and the new agent before retrying.',
      }
      : { ...handoff });
  }
  const validCleanupStatuses = new Set(['pending', 'done', 'needs_attention', 'dismissed']);
  state.cleanupOutbox = Array.isArray(parsed.cleanupOutbox)
    ? parsed.cleanupOutbox
        .filter(
          (entry): entry is OrchestrationCleanupOutboxEntry =>
            Boolean(entry) &&
            typeof entry.id === 'string' &&
            typeof entry.kind === 'string' &&
            typeof entry.runId === 'string' &&
            typeof entry.repoRootPath === 'string' &&
            typeof entry.worktreePath === 'string' &&
            validCleanupStatuses.has(entry.status) &&
            typeof entry.attempts === 'number' &&
            Number.isFinite(entry.attempts),
        )
        .map((entry) => ({
          ...entry,
          worktreeBranch: typeof entry.worktreeBranch === 'string' ? entry.worktreeBranch : null,
          attempts: Math.max(0, Math.floor(entry.attempts)),
          createdAt: typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now(),
          updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
        }))
    : [];
  state.observationFacts = (parsed.observationFacts ?? []).filter(
    (fact) => fact && Number.isSafeInteger(fact.seq) && typeof fact.runId === 'string' && typeof fact.kind === 'string',
  ).map((fact) => ({ ...fact, data: { ...(fact.data ?? {}) } }));
  state.nextObservationFactSeq = Math.max(
    Number.isSafeInteger(parsed.nextObservationFactSeq) ? parsed.nextObservationFactSeq! : 1,
    ...state.observationFacts.map((fact) => fact.seq + 1),
  );
  state.verifications.clear();
  for (const record of parsed.verifications ?? []) {
    if (!record || typeof record.id !== 'string' || typeof record.runId !== 'string' ||
        typeof record.snapshotOid !== 'string' || typeof record.configHash !== 'string') continue;
    // The process that ran it is gone; the result is unknown and the record may be re-run.
    const interrupted = record.status === 'queued' || record.status === 'running';
    state.verifications.set(record.id, {
      ...record,
      results: Array.isArray(record.results) ? record.results.map((result) => ({ ...result })) : [],
      ...(interrupted ? {
        status: 'interrupted' as const, endedAt: now, announcedAt: null,
        error: 'AhaStation stopped while this verification was running. Run it again.',
      } : {}),
    });
  }
  state.deferredPrompts.clear();
  if (mode === 'readonly') return;
  for (const [id, prompt] of Object.entries(parsed.deferredDispatchPrompts ?? {})) {
    const dispatch = state.dispatches.get(id);
    if (dispatch && ACTIVE_DISPATCH_STATUSES.has(dispatch.status) &&
        prompt && typeof prompt.prompt === 'string' && typeof prompt.submit === 'boolean' &&
        (dispatch.assigneePaneId ?? dispatch.assigneeHandle) === prompt.ptyId) {
      if (mode === 'backup') {
        // A backup can predate delivery to a terminal that survived the restart.
        dispatch.stage = 'needs_reconciliation';
        dispatch.startObservationReason = 'The backup recorded a deferred prompt, but it may already have been delivered. Check the worker terminal before retrying.';
        dispatch.updatedAt = now;
      } else {
        state.deferredPrompts.set(id, { ...prompt, prompt: toDeferredPromptTemplate(state.dispatchCapabilities, id, prompt.prompt) });
      }
    }
  }
}

export function exportOrchestrationState(state: OrchestrationStoreState): OrchestrationPersistedState {
  return {
    version: 1,
    nextSequence: state.nextSequence,
    ...(state.requestReceipts.length ? { requestReceipts: state.requestReceipts } : {}),
    currentRunByConsumer: Object.fromEntries(state.currentRunByConsumer.entries()),
    runs: [...state.runs.values()],
    tasks: [...state.tasks.values()],
    dispatches: [...state.dispatches.values()],
    gates: [...state.gates.values()],
    messages: state.messageOrder
      .map((id) => state.messages.get(id))
      .filter((m): m is OrchestrationMessageRecord => m !== undefined),
    deliveries: [...state.deliveries.values()],
    boardReadersByMessageId: Object.fromEntries([...state.boardReadersByMessageId].map(([id, roles]) => [id, [...roles]])),
    consumerReadByMessageId: Object.fromEntries(
      [...state.consumerReadByMessageId.entries()].map(([k, v]) => [k, [...v]])
    ),
    consumerDeliveredByMessageId: Object.fromEntries(
      [...state.consumerDeliveredByMessageId.entries()].map(([k, v]) => [k, [...v]])
    ),
    questions: [...state.questions.values()],
    coordinatorRuns: [...state.coordinatorRuns.values()],
    capabilities: Object.fromEntries(state.dispatchCapabilities),
    deferredDispatchPrompts: Object.fromEntries(listActiveDeferredPrompts(state)),
    nextBoardSeqByRun: Object.fromEntries(state.nextBoardSeqByRun.entries()),
    memberCursorsByRun: exportMemberCursorsByRun(state),
    resumeClaims: [...state.resumeClaims.values()],
    workerHandoffs: [...state.workerHandoffs.values()],
    cleanupOutbox: state.cleanupOutbox.map((entry) => ({ ...entry })),
    observationFacts: state.observationFacts,
    nextObservationFactSeq: state.nextObservationFactSeq,
    verifications: [...state.verifications.values()],
  };
}

export function exportMemberCursorsByRun(
  state: OrchestrationStoreState,
  filterRunId?: string
): Record<string, Record<string, OrchestrationMemberCursor>> {
  const out: Record<string, Record<string, OrchestrationMemberCursor>> = {};
  for (const [runId, memberMap] of state.memberCursorsByRun.entries()) {
    if (filterRunId && runId !== filterRunId) continue;
    const entries: Record<string, OrchestrationMemberCursor> = {};
    for (const [memberKey, cursor] of memberMap.entries()) {
      entries[memberKey] = { ...cursor };
    }
    out[runId] = entries;
  }
  return out;
}

export function clearOrchestrationStoreState(state: OrchestrationStoreState): void {
  state.requestReceipts = [];
  state.nextSequence = 1;
  state.currentRunByConsumer.clear();
  state.runs.clear();
  state.tasks.clear();
  state.dispatches.clear();
  state.gates.clear();
  state.messages.clear();
  state.messageOrder = [];
  state.deliveries.clear();
  state.boardReadersByMessageId.clear();
  state.consumerReadByMessageId.clear();
  state.consumerDeliveredByMessageId.clear();
  state.questions.clear();
  state.coordinatorRuns.clear();
  state.dispatchCapabilities.clear();
  state.deferredPrompts.clear();
  state.nextBoardSeqByRun.clear();
  state.memberCursorsByRun.clear();
  state.resumeClaims.clear();
  state.workerHandoffs.clear();
  state.cleanupOutbox = [];
  state.observationFacts = [];
  state.nextObservationFactSeq = 1;
  state.verifications.clear();
}

export type OrchestrationPersistenceTestPoint = 'persist' | 'flushDurable:before' | 'flushDurable:after' | 'flushSync:before';

/** The crash harness can fence queued writes and await only their cancellation, not flush them. */
export type OrchestrationPersistenceTestHook = (
  point: OrchestrationPersistenceTestPoint,
  abandonPendingWrites: () => Promise<void>,
) => void;

function isThenable(value: unknown): boolean {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

/**
 * Owns the snapshot writer and the mutation/durability contract. `persist()` only schedules an
 * async coalesced write; `flushDurable()` is the explicit "on disk" confirmation for crash-sensitive
 * boundaries.
 */
export class OrchestrationStateRepository {
  readonly state = new OrchestrationStoreState();
  private writer: AtomicSnapshotWriter | null = null;
  private mutationDepth = 0;
  private persistRequested = false;
  private observedWrite: Promise<void> | null = null;
  private writeFailed = false;
  private writeFailureDetail: string | null = null;
  private readOnly = false;
  private readOnlyReason: 'newer_snapshot' | 'migration_failed' | 'state_unreadable' | undefined;
  private readOnlyHistoryAvailable = false;
  private snapshotVersion: number | undefined;
  private loadStatus: 'ok' | 'recovered_from_backup' | 'state_unreadable' = 'ok';
  private loadDetail: string | null = null;
  private readonly schemaVersion: number;
  private readonly migrations: Readonly<Record<number, OrchestrationStateMigration>>;
  private readonly healthListeners = new Set<(health: OrchestrationPersistenceHealth) => void>();
  private health: OrchestrationPersistenceHealth;

  constructor(
    readonly resolveFile?: () => string,
    schema: { version?: number; migrations?: Readonly<Record<number, OrchestrationStateMigration>> } = {},
    private readonly persistenceTestHook?: OrchestrationPersistenceTestHook,
  ) {
    this.schemaVersion = schema.version ?? ORCHESTRATION_STATE_VERSION;
    this.migrations = schema.migrations ?? ORCHESTRATION_STATE_MIGRATIONS;
    this.health = {
      status: 'ok',
      detail: null,
      supportedVersion: this.schemaVersion,
      since: null,
    };
  }

  private getWriter(): AtomicSnapshotWriter | null {
    if (!this.resolveFile || this.readOnly) return null;
    if (!this.writer) {
      this.writer = new AtomicSnapshotWriter(this.resolveFile, {
        skipUnchanged: true,
        backupSuffix: '.bak',
      });
    }
    return this.writer;
  }

  private readonly serialize = (): string => JSON.stringify({
    ...exportOrchestrationState(this.state),
    version: this.schemaVersion,
  });

  isReadOnly(): boolean {
    return this.readOnly;
  }

  getPersistenceHealth(): OrchestrationPersistenceHealth {
    return { ...this.health };
  }

  onPersistenceHealthChange(listener: (health: OrchestrationPersistenceHealth) => void): () => void {
    this.healthListeners.add(listener);
    return () => this.healthListeners.delete(listener);
  }

  private healthStatus(): OrchestrationPersistenceStatus {
    if (this.readOnly) return 'read_only';
    if (this.writeFailed) return 'write_failed';
    return this.loadStatus;
  }

  private healthDetail(): string | null {
    if (this.readOnly) return this.loadDetail;
    if (this.writeFailed) return this.writeFailureDetail;
    return this.loadDetail;
  }

  private updateHealth(): void {
    const status = this.healthStatus();
    const detail = this.healthDetail();
    const historyAvailable = this.readOnly ? this.readOnlyHistoryAvailable : undefined;
    const unchanged = this.health.status === status &&
      this.health.detail === detail &&
      this.health.readOnlyReason === this.readOnlyReason &&
      this.health.snapshotVersion === this.snapshotVersion &&
      this.health.supportedVersion === this.schemaVersion &&
      this.health.historyAvailable === historyAvailable;
    if (unchanged) return;
    this.health = {
      status,
      detail,
      ...(this.readOnlyReason ? { readOnlyReason: this.readOnlyReason } : {}),
      ...(this.snapshotVersion !== undefined ? { snapshotVersion: this.snapshotVersion } : {}),
      ...(historyAvailable !== undefined ? { historyAvailable } : {}),
      supportedVersion: this.schemaVersion,
      since: this.health.status === status ? this.health.since : new Date().toISOString(),
    };
    for (const listener of this.healthListeners) {
      try {
        listener(this.getPersistenceHealth());
      } catch (error) {
        console.warn('[orchestration] persistence health listener failed:', error);
      }
    }
  }

  private setLoadNotice(status: 'ok' | 'recovered_from_backup' | 'state_unreadable', detail: string | null): void {
    this.loadStatus = status;
    this.loadDetail = detail;
    this.updateHealth();
  }

  private setWriteFailure(error: unknown): void {
    this.writeFailed = true;
    this.writeFailureDetail = error instanceof Error ? error.message : String(error);
    this.updateHealth();
  }

  private clearWriteFailure(): void {
    if (!this.writeFailed) return;
    this.writeFailed = false;
    this.writeFailureDetail = null;
    this.updateHealth();
  }

  private enterReadOnly(reason: 'newer_snapshot' | 'migration_failed' | 'state_unreadable', detail: string, snapshotVersion?: number): void {
    this.readOnly = true;
    this.readOnlyReason = reason;
    this.snapshotVersion = snapshotVersion;
    this.loadDetail = detail;
    // migration_failed never hydrates anything; newer_snapshot flips this true once hydration succeeds.
    this.readOnlyHistoryAvailable = false;
    clearOrchestrationStoreState(this.state);
    this.writer?.close();
    this.writer = null;
    this.updateHealth();
  }

  private setReadOnlyHistoryAvailable(available: boolean, extraDetail?: string): void {
    this.readOnlyHistoryAvailable = available;
    if (extraDetail) this.loadDetail = `${this.loadDetail ?? ''}; ${extraDetail}`;
    this.updateHealth();
  }

  private firePersistenceTestHook(point: OrchestrationPersistenceTestPoint): void {
    this.persistenceTestHook?.(point, () => {
      this.writer?.close();
      return this.writer?.waitForPendingWrite() ?? Promise.resolve();
    });
  }

  persist(): void {
    if (this.readOnly) return;
    const writer = this.getWriter();
    if (!writer) return;
    if (this.mutationDepth > 0) {
      this.persistRequested = true;
      return;
    }
    if (this.persistenceTestHook) this.firePersistenceTestHook('persist');
    const pending = writer.write(this.serialize);
    if (pending === this.observedWrite) return;
    this.observedWrite = pending;
    pending.then(
      () => this.clearWriteFailure(),
      (error) => {
        this.setWriteFailure(error);
        console.error('[orchestration] failed to persist state:', error);
      },
    );
  }

  /** Runs a synchronous multi-entity change and schedules one write at the outermost exit; no rollback on throw. */
  runMutation<T>(fn: () => T): T {
    this.mutationDepth += 1;
    let result: T;
    try {
      result = fn();
    } finally {
      this.mutationDepth -= 1;
      if (this.mutationDepth === 0 && this.persistRequested) {
        this.persistRequested = false;
        this.persist();
      }
    }
    if (isThenable(result)) {
      throw new Error('runMutation callbacks must be synchronous');
    }
    return result;
  }

  /** Resolves once every committed change is on disk; a failed async write is retried synchronously and its error rethrown. */
  async flushDurable(): Promise<void> {
    if (this.readOnly) {
      throw new OrchestrationError(
        'state_read_only',
        'Orchestration state is read-only; changes cannot be made durable.',
        { reason: this.readOnlyReason, snapshotVersion: this.snapshotVersion, supportedVersion: this.schemaVersion },
      );
    }
    if (this.mutationDepth > 0) {
      throw new Error('flushDurable cannot run inside runMutation');
    }
    const writer = this.getWriter();
    if (!writer) return;
    if (this.persistenceTestHook) this.firePersistenceTestHook('flushDurable:before');
    try {
      await writer.waitForPendingWrite();
    } catch (error) {
      this.setWriteFailure(error);
    }
    if (this.writeFailed) this.flushSync();
    if (this.persistenceTestHook) this.firePersistenceTestHook('flushDurable:after');
  }

  flushSync(): void {
    if (this.readOnly) return;
    const writer = this.getWriter();
    if (!writer) return;
    if (this.persistenceTestHook) this.firePersistenceTestHook('flushSync:before');
    try {
      writer.writeSync(this.serialize);
      this.clearWriteFailure();
    } catch (error) {
      this.setWriteFailure(error);
      throw error;
    }
  }

  close(): void {
    this.flushSync();
    this.writer?.close();
  }

  /** Loads the primary snapshot, falling back to the backup and retained generations newest-first. */
  load(hydrate: (parsed: Partial<OrchestrationPersistedState>, mode: SnapshotHydrationMode) => void): string | null {
    const filePath = this.resolveFile?.();
    if (!filePath) {
      return null;
    }

    let foundSnapshot = false;
    for (const candidate of [filePath, `${filePath}.bak`, ...this.listGenerationalBackupCandidates(filePath)]) {
      let raw: string;
      try {
        raw = readFileSync(candidate, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        foundSnapshot = true;
        console.warn(`[orchestration] failed to read ${candidate}:`, error);
        continue;
      }
      foundSnapshot = true;
      if (!raw.trim()) {
        continue;
      }
      let parsed: Partial<OrchestrationPersistedState>;
      try {
        parsed = JSON.parse(raw) as Partial<OrchestrationPersistedState>;
      } catch (error) {
        console.warn(`[orchestration] failed to parse ${candidate}:`, error);
        continue;
      }
      const version = parsed?.version;
      if (!Number.isSafeInteger(version) || (version as number) <= 0) {
        console.warn(`[orchestration] unsupported snapshot version in ${candidate}`);
        continue;
      }
      const snapshotVersion = version as number;
      const mode = candidate === filePath ? 'normal' : 'backup';

      if (snapshotVersion > this.schemaVersion) {
        this.enterReadOnly(
          'newer_snapshot',
          `Snapshot ${candidate} has version ${snapshotVersion}; supported version is ${this.schemaVersion}`,
          snapshotVersion,
        );
        try {
          hydrate(parsed, 'readonly');
          this.setReadOnlyHistoryAvailable(true);
        } catch (error) {
          clearOrchestrationStoreState(this.state);
          console.warn(`[orchestration] failed to hydrate newer snapshot ${candidate} read-only:`, error);
          this.setReadOnlyHistoryAvailable(false, `History could not be read: ${error instanceof Error ? error.message : String(error)}`);
        }
        return null;
      }

      if (snapshotVersion < this.schemaVersion) {
        if (!this.copyVersionedSnapshot(filePath, snapshotVersion, raw)) {
          this.enterReadOnly(
            'migration_failed',
            `Failed to preserve version ${snapshotVersion} snapshot before migration`,
            snapshotVersion,
          );
          return null;
        }
        let migrated: Record<string, unknown>;
        try {
          migrated = migrateOrchestrationState(parsed as Record<string, unknown>, {
            currentVersion: this.schemaVersion,
            migrations: this.migrations,
          });
        } catch (error) {
          this.enterReadOnly(
            'migration_failed',
            error instanceof Error ? error.message : String(error),
            snapshotVersion,
          );
          return null;
        }
        try {
          hydrate(migrated as Partial<OrchestrationPersistedState>, mode);
        } catch (error) {
          this.enterReadOnly(
            'migration_failed',
            error instanceof Error ? error.message : String(error),
            snapshotVersion,
          );
          return null;
        }
        this.saveGenerationalBackup(filePath, raw);
        this.getWriter()?.primeCommittedContent(null);
        try {
          this.flushSync();
        } catch (error) {
          console.warn('[orchestration] failed to write migrated snapshot:', error);
        }
        return null;
      }

      try {
        hydrate(parsed, mode);
      } catch (error) {
        clearOrchestrationStoreState(this.state);
        console.warn(`[orchestration] failed to hydrate ${candidate}:`, error);
        continue;
      }
      this.getWriter()?.primeCommittedContent(raw);
      if (candidate === filePath) {
        this.saveGenerationalBackup(filePath, raw);
        return null;
      }
      const quarantined = this.quarantineUnreadablePrimary(filePath);
      const recovery = `Primary snapshot unreadable; recovered from ${candidate}` +
        (quarantined ? `; primary quarantined to ${quarantined}` : '');
      console.warn(`[orchestration] ${recovery}`);
      this.getWriter()?.primeCommittedContent(null);
      try {
        this.flushSync();
      } catch (error) {
        console.warn('[orchestration] failed to republish recovered snapshot:', error);
      }
      this.setLoadNotice('recovered_from_backup', recovery);
      this.saveGenerationalBackup(filePath, raw);
      return recovery;
    }

    if (foundSnapshot) {
      const recovery = 'Orchestration snapshot and its backups are unreadable; original files preserved';
      this.enterReadOnly('state_unreadable', recovery);
      return recovery;
    }
    return null;
  }

  private copyVersionedSnapshot(filePath: string, version: number, raw: string): boolean {
    try {
      const dir = dirname(filePath);
      const stem = basename(filePath).replace(/\.json$/i, '');
      let target = join(dir, `${stem}.v${version}.json`);
      if (existsSync(target)) {
        target = join(dir, `${stem}.v${version}-${Date.now()}.json`);
      }
      writeFileDurableSync(durableWriteTempPath(target), target, raw);
      return true;
    } catch (error) {
      console.warn('[orchestration] failed to preserve pre-migration snapshot:', error);
      return false;
    }
  }

  /** Retained generations newest-first; sortable timestamped names make lexicographic order chronological. */
  private listGenerationalBackupCandidates(filePath: string): string[] {
    try {
      const backupDir = join(dirname(filePath), 'orchestration-state-backups');
      return readdirSync(backupDir)
        .filter((name) => /^orchestration-state-.+\.json$/.test(name))
        .sort()
        .reverse()
        .map((name) => join(backupDir, name));
    } catch {
      return [];
    }
  }

  private saveGenerationalBackup(filePath: string, raw: string): void {
    try {
      const backupDir = join(dirname(filePath), 'orchestration-state-backups');
      mkdirSync(backupDir, { recursive: true });
      const names = readdirSync(backupDir)
        .filter((name) => /^orchestration-state-.+\.json$/.test(name))
        .sort();
      if (names.length > 0) {
        const newest = join(backupDir, names[names.length - 1]!);
        try {
          if (readFileSync(newest, 'utf8') === raw) return;
        } catch {
          // An unreadable newest backup does not block preserving this load.
        }
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let sequence = 1;
      const stampPrefix = `orchestration-state-${stamp}-`;
      for (const existing of names) {
        if (!existing.startsWith(stampPrefix) || !existing.endsWith('.json')) continue;
        const suffix = Number.parseInt(existing.slice(stampPrefix.length, -'.json'.length), 10);
        if (Number.isSafeInteger(suffix)) sequence = Math.max(sequence, suffix + 1);
      }
      let name = `orchestration-state-${stamp}-${String(sequence).padStart(4, '0')}.json`;
      while (existsSync(join(backupDir, name))) {
        sequence += 1;
        name = `orchestration-state-${stamp}-${String(sequence).padStart(4, '0')}.json`;
      }
      writeFileSync(join(backupDir, name), raw, 'utf8');
      const all = readdirSync(backupDir)
        .filter((entry) => /^orchestration-state-.+\.json$/.test(entry))
        .sort();
      for (const old of all.slice(0, Math.max(0, all.length - 5))) {
        try {
          unlinkSync(join(backupDir, old));
        } catch (error) {
          console.warn('[orchestration] failed to prune old state backup:', error);
        }
      }
    } catch (error) {
      console.warn('[orchestration] failed to save generational state backup:', error);
    }
  }

  private quarantineUnreadablePrimary(filePath: string): string | null {
    if (!existsSync(filePath)) {
      return null;
    }
    try {
      const target = `${filePath}.corrupt-${Date.now()}`;
      renameSync(filePath, target);
      return target;
    } catch (error) {
      console.warn('[orchestration] failed to quarantine unreadable snapshot:', error);
      return null;
    }
  }
}
