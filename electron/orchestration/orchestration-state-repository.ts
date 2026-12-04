import { randomUUID } from 'node:crypto';
import {
  VersionedSnapshotRepository,
  type SnapshotHydrationMode,
  type SnapshotPersistenceTestHook,
  type SnapshotPersistenceTestPoint,
} from '../persistence/versioned-snapshot-repository.js';
import {
  ORCHESTRATION_STATE_MIGRATIONS,
  ORCHESTRATION_STATE_VERSION,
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

export type OrchestrationPersistenceTestPoint = SnapshotPersistenceTestPoint;

/** The crash harness can fence queued writes and await only their cancellation, not flush them. */
export type OrchestrationPersistenceTestHook = SnapshotPersistenceTestHook;

/**
 * Owns the snapshot writer and the mutation/durability contract. `persist()` only schedules an
 * async coalesced write; `flushDurable()` is the explicit "on disk" confirmation for crash-sensitive
 * boundaries.
 */
export class OrchestrationStateRepository {
  readonly state = new OrchestrationStoreState();
  private readonly repo: VersionedSnapshotRepository<OrchestrationPersistedState>;

  constructor(
    readonly resolveFile?: () => string,
    schema: { version?: number; migrations?: Readonly<Record<number, OrchestrationStateMigration>> } = {},
    persistenceTestHook?: OrchestrationPersistenceTestHook,
  ) {
    this.repo = new VersionedSnapshotRepository<OrchestrationPersistedState>({
      resolveFile,
      version: schema.version ?? ORCHESTRATION_STATE_VERSION,
      migrations: schema.migrations ?? ORCHESTRATION_STATE_MIGRATIONS,
      exportSnapshot: () => exportOrchestrationState(this.state),
      resetState: () => clearOrchestrationStoreState(this.state),
      backupDirName: 'orchestration-state-backups',
      backupFilePrefix: 'orchestration-state-',
      logPrefix: '[orchestration]',
      migrationLabel: 'orchestration state',
      unreadableMessage: 'Orchestration snapshot and its backups are unreadable; original files preserved',
      createReadOnlyError: (info) =>
        new OrchestrationError(
          'state_read_only',
          'Orchestration state is read-only; changes cannot be made durable.',
          info,
        ),
      persistenceTestHook,
    });
  }

  isReadOnly(): boolean {
    return this.repo.isReadOnly();
  }

  getPersistenceHealth(): OrchestrationPersistenceHealth {
    return this.repo.getPersistenceHealth();
  }

  onPersistenceHealthChange(listener: (health: OrchestrationPersistenceHealth) => void): () => void {
    return this.repo.onPersistenceHealthChange(listener);
  }

  persist(): void {
    this.repo.persist();
  }

  /** Runs a synchronous multi-entity change and schedules one write at the outermost exit; no rollback on throw. */
  runMutation<T>(fn: () => T): T {
    return this.repo.runMutation(fn);
  }

  /** Resolves once every committed change is on disk; a failed async write is retried synchronously and its error rethrown. */
  flushDurable(): Promise<void> {
    return this.repo.flushDurable();
  }

  flushSync(): void {
    this.repo.flushSync();
  }

  close(): void {
    this.repo.close();
  }

  /** Loads the primary snapshot, falling back to the backup and retained generations newest-first. */
  load(hydrate: (parsed: Partial<OrchestrationPersistedState>, mode: SnapshotHydrationMode) => void): string | null {
    return this.repo.load(hydrate);
  }
}
