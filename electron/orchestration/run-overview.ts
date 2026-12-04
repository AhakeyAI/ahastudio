import { parseBoardScreenshots, type BoardScreenshotRef } from './board-assets.js';
import { ACTIVE_DISPATCH_STATUSES } from './orchestration-lifecycle-graph.js';
import type {
  OrchestrationDispatchRecord,
  OrchestrationDispatchStage,
  OrchestrationMessageRecord,
  OrchestrationObservationFact,
  OrchestrationObservationFactKind,
  OrchestrationSnapshot,
  OrchestrationVerificationRecord,
  OrchestrationWorkerHandoff,
} from './orchestration-types.js';

/** A verification record's state as shown next to review; `stale` = configuration or head changed since. */
export type RunOverviewVerificationStatus = OrchestrationVerificationRecord['status'] | 'none' | 'stale';

export interface RunOverviewVerification {
  status: RunOverviewVerificationStatus;
  verificationId: string | null;
  snapshotOid: string | null;
  failed: string[];
}

export type RunOverviewLifecycle = 'working' | 'standby' | 'retired';
/** Why a standby member can be reached again: a dormant conversation, a live process, or a terminal. */
export type RunOverviewStandby = 'dormant' | 'process' | 'terminal' | 'offline';

export interface RunOverviewMember {
  dispatchId: string;
  taskId: string;
  role: string;
  cliId: string | null;
  model: string | null;
  branch: string | null;
  stage: OrchestrationDispatchStage | null;
  lifecycle: RunOverviewLifecycle;
  standby: RunOverviewStandby | null;
  resident: boolean;
  failed: boolean;
  reviewer: boolean;
  canRetire: boolean;
  canRelease: boolean;
  lastPostSeq: number | null;
}

export interface RunOverviewThread {
  skipReviewReason?: string;
  reviewDecisionActor?: 'coordinator' | 'person';
  taskId: string;
  title: string;
  role: string | null;
  dispatchId: string | null;
  taskStatus: string;
  stage: OrchestrationDispatchStage | null;
  reviewStatus: string;
  reviewRound: number | null;
  reviewerRoles: string[];
  integrationStatus: string;
  integratedTargetBranch?: string | null;
  verification: RunOverviewVerification;
  blockers: { approvals: number; questions: number; gates: number };
  lastPostSeq: number | null;
  screenshots: number;
  updatedAt: string;
}

export interface RunOverviewVisualPost {
  boardSeq: number;
  role: string;
  subject: string;
  createdAt: string;
  shots: BoardScreenshotRef[];
}

export interface RunOverviewFact {
  seq: number;
  kind: OrchestrationObservationFactKind;
  at: string;
  dispatchId: string | null;
  role: string | null;
  data: Record<string, string | number | boolean | null>;
}

export interface OrchestrationRunOverview {
  runId: string;
  objective: string;
  status: string;
  integrationStatus: string | null;
  headSeq: number;
  generatedAt: string;
  counts: Record<RunOverviewLifecycle, number>;
  members: RunOverviewMember[];
  threads: RunOverviewThread[];
  visuals: RunOverviewVisualPost[];
  cleanupAttention: NonNullable<OrchestrationSnapshot['cleanupAttention']>;
  handoffAttention: Array<Pick<OrchestrationWorkerHandoff, 'id' | 'sourceDispatchId' | 'fromCli' | 'toCli' | 'cwd' | 'reason' | 'updatedAt'>>;
  facts: RunOverviewFact[];
  runVerification: RunOverviewVerification;
}

export const MAX_OVERVIEW_VISUAL_POSTS = 40;
export const MAX_OVERVIEW_FACTS = 30;

const isReviewer = (d: OrchestrationDispatchRecord) => Boolean(d.reviewOfDispatchId || d.reviewOfRunId);
const lower = (value: string | null | undefined) => (value ?? '').toLowerCase();

function lineageHeads(dispatches: readonly OrchestrationDispatchRecord[]): OrchestrationDispatchRecord[] {
  const superseded = new Set(dispatches.map((d) => d.followUpOfDispatchId).filter(Boolean));
  return dispatches.filter((d) => !superseded.has(d.id));
}

function threadTitle(task: OrchestrationSnapshot['tasks'][number]): string {
  const title = task.taskTitle?.trim() || task.displayName?.trim();
  if (title) return title.slice(0, 120);
  const line = task.spec.split(/\r?\n/).find((l) => l.trim())?.trim() ?? task.id;
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

function summarizeVerification(
  records: readonly OrchestrationVerificationRecord[],
  currentConfigHash: ((repoRootPath: string) => string | null) | undefined,
  expectedSnapshotOid: string | null,
  /** A `sync_base` replaced every snapshot recorded up to `at` with `snapshotOid` (red line 12). */
  synced: { at: string; snapshotOid: string } | null = null,
): RunOverviewVerification {
  const latest = [...records].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
  if (!latest) return { status: 'none', verificationId: null, snapshotOid: null, failed: [] };
  const settled = latest.status !== 'queued' && latest.status !== 'running';
  const stale = (settled && ((currentConfigHash && currentConfigHash(latest.repoRootPath) !== latest.configHash) ||
    (expectedSnapshotOid !== null && expectedSnapshotOid !== latest.snapshotOid))) ||
    // Queued or running checks of a replaced snapshot are stale too; equal timestamps count as before.
    (synced !== null && latest.snapshotOid !== synced.snapshotOid && latest.createdAt <= synced.at);
  return {
    status: stale ? 'stale' : latest.status,
    verificationId: latest.id,
    snapshotOid: latest.snapshotOid,
    failed: latest.results.filter((r) => r.required && (r.timedOut || r.exitCode !== 0)).map((r) => r.name),
  };
}

/**
 * The run's delivery overview, derived entirely from the store snapshot, board and fact log so
 * any client (desktop, future remote) renders the same states without re-deriving them.
 */
export function buildRunOverview(input: {
  runId: string;
  snapshot: OrchestrationSnapshot;
  posts: readonly OrchestrationMessageRecord[];
  handoffs: readonly OrchestrationWorkerHandoff[];
  facts: readonly OrchestrationObservationFact[];
  verifications?: readonly OrchestrationVerificationRecord[];
  currentConfigHash?: (repoRootPath: string) => string | null;
  roleOf: (dispatch: OrchestrationDispatchRecord) => string;
  isPaneAlive: (paneId: string) => boolean;
  now: string;
}): OrchestrationRunOverview | null {
  const { snapshot, runId } = input;
  const run = snapshot.runs.find((r) => r.id === runId);
  if (!run) return null;
  const followUpTaskIds = new Set(
    snapshot.tasks.filter((t) => t.runId === runId && t.taskTitle?.startsWith('Follow-up: ')).map((t) => t.id),
  );
  const isRevertedUnacceptedFollowUp = (d: OrchestrationDispatchRecord) =>
    d.codexDeliveryFailure === 'not_accepted' &&
    Boolean(d.releasedAt) &&
    !d.followUpOfDispatchId &&
    followUpTaskIds.has(d.taskId);
  const dispatches = snapshot.dispatches.filter((d) => d.runId === runId && !isRevertedUnacceptedFollowUp(d));
  const roleByDispatch = new Map(dispatches.map((d) => [d.id, input.roleOf(d) || d.id]));
  const lastSeqByRole = new Map<string, number>();
  const lastSeqByHandle = new Map<string, number>();
  let headSeq = 0;
  for (const post of input.posts) {
    const seq = post.boardSeq ?? 0;
    headSeq = Math.max(headSeq, seq);
    if (post.fromRole) lastSeqByRole.set(lower(post.fromRole), Math.max(seq, lastSeqByRole.get(lower(post.fromRole)) ?? 0));
    lastSeqByHandle.set(post.fromHandle, Math.max(seq, lastSeqByHandle.get(post.fromHandle) ?? 0));
  }
  const lastPostSeqOf = (d: OrchestrationDispatchRecord) =>
    lastSeqByHandle.get(d.assigneeHandle) ?? lastSeqByRole.get(lower(roleByDispatch.get(d.id))) ?? null;

  const members = lineageHeads(dispatches).map((d): RunOverviewMember => {
    const live = d.headlessLive;
    const resident = Boolean(d.residentAfterIntegration);
    let lifecycle: RunOverviewLifecycle = 'standby';
    if (d.releasedAt) lifecycle = 'retired';
    else if (ACTIVE_DISPATCH_STATUSES.has(d.status) || live?.busy) lifecycle = 'working';
    let standby: RunOverviewStandby | null = null;
    if (lifecycle === 'standby') {
      if (d.executionMode === 'codex-app-server') standby = live?.dormant ? 'dormant' : live?.alive ? 'process' : 'offline';
      else standby = input.isPaneAlive(d.assigneePaneId ?? d.assigneeHandle) ? 'terminal' : 'offline';
    }
    return {
      dispatchId: d.id,
      taskId: d.taskId,
      role: roleByDispatch.get(d.id)!,
      cliId: d.cliId ?? null,
      model: d.model ?? null,
      branch: d.branch ?? null,
      stage: d.stage ?? null,
      lifecycle,
      standby,
      resident,
      failed: d.status === 'failed' || d.status === 'circuit_broken',
      reviewer: isReviewer(d),
      canRetire: lifecycle === 'standby' && resident,
      canRelease: lifecycle === 'standby' && !resident,
      lastPostSeq: lastPostSeqOf(d),
    };
  });
  const order: Record<RunOverviewLifecycle, number> = { working: 0, standby: 1, retired: 2 };
  members.sort((a, b) => order[a.lifecycle] - order[b.lifecycle] || (b.lastPostSeq ?? 0) - (a.lastPostSeq ?? 0) || a.role.localeCompare(b.role));

  const screenshotsByHandle = new Map<string, number>();
  const visuals: RunOverviewVisualPost[] = [];
  for (const post of input.posts) {
    if (typeof post.boardSeq !== 'number') continue;
    const shots = parseBoardScreenshots(post.boardSeq, post.body);
    if (!shots.length) continue;
    screenshotsByHandle.set(post.fromHandle, (screenshotsByHandle.get(post.fromHandle) ?? 0) + shots.length);
    visuals.push({ boardSeq: post.boardSeq, role: post.fromRole ?? post.fromHandle, subject: post.subject, createdAt: post.createdAt, shots });
  }
  visuals.sort((a, b) => a.boardSeq - b.boardSeq);

  const approvals = (snapshot.openApprovals ?? []).filter((a) => a.runId === runId && a.status === 'pending');
  const nativeQuestions = (snapshot.openNativeQuestions ?? []).filter((q) => q.runId === runId && q.status === 'pending');
  const questions = snapshot.questions.filter((q) => q.runId === runId && q.status === 'pending');
  const gates = snapshot.gates.filter((g) => g.runId === runId && g.status === 'pending');
  const threads = snapshot.tasks
    .filter((task) => task.runId === runId)
    .flatMap((task): RunOverviewThread[] => {
      const own = dispatches.filter((d) => d.taskId === task.id);
      if (own.length === 0 && followUpTaskIds.has(task.id)) return [];
      if (own.length && own.every(isReviewer)) return [];
      const ids = new Set(own.map((d) => d.id));
      const heads = lineageHeads(own.filter((d) => !isReviewer(d)));
      const head = heads.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
      const reviewers = dispatches.filter((d) => d.reviewOfDispatchId && ids.has(d.reviewOfDispatchId));
      const lastPostSeq = own.reduce<number | null>((max, d) => {
        const seq = lastPostSeqOf(d);
        return seq !== null && (max === null || seq > max) ? seq : max;
      }, null);
      return [{
        taskId: task.id,
        title: threadTitle(task),
        role: head ? roleByDispatch.get(head.id)! : null,
        dispatchId: head?.id ?? null,
        taskStatus: task.status,
        stage: head?.stage ?? null,
        ...(head?.reviewDecision ? { skipReviewReason: head.reviewDecision.reason, reviewDecisionActor: head.reviewDecision.actor } : {}),
        reviewStatus: head?.reviewStatus ?? 'none',
        reviewRound: head?.reviewRound ?? null,
        reviewerRoles: [...new Set(reviewers.map((d) => lower(roleByDispatch.get(d.id))))],
        integrationStatus: head?.integrationStatus ?? 'none',
        integratedTargetBranch: head?.integratedTargetBranch ?? null,
        verification: summarizeVerification(
          (input.verifications ?? []).filter((r) => r.scope === 'worker' && r.dispatchId !== null && ids.has(r.dispatchId)),
          // A sync_base moved the snapshot after these records ran (red line 12).
          input.currentConfigHash, null, head?.baseSync?.status === 'synced' ? head.baseSync : null),
        blockers: {
          approvals: approvals.filter((a) => a.dispatchId && ids.has(a.dispatchId)).length,
          questions: questions.filter((q) => ids.has(q.dispatchId)).length + nativeQuestions.filter((q) => ids.has(q.dispatchId)).length,
          gates: gates.filter((g) => g.taskId === task.id).length,
        },
        lastPostSeq,
        screenshots: own.reduce((sum, d) => sum + (screenshotsByHandle.get(d.assigneeHandle) ?? 0), 0),
        updatedAt: task.updatedAt,
      }];
    });
  const blocked = (t: RunOverviewThread) => t.blockers.approvals + t.blockers.questions + t.blockers.gates > 0;
  const threadRank = (t: RunOverviewThread) => (blocked(t) ? 0 : t.taskStatus === 'completed' || t.taskStatus === 'failed' ? 2 : 1);
  threads.sort((a, b) => threadRank(a) - threadRank(b) || b.updatedAt.localeCompare(a.updatedAt));

  const counts: Record<RunOverviewLifecycle, number> = { working: 0, standby: 0, retired: 0 };
  const runVerifications = (input.verifications ?? []).filter((r) => r.runId === runId);
  const runVerification = summarizeVerification(
    runVerifications.filter((r) => r.scope === 'run'), input.currentConfigHash, run.integrationHeadCommit ?? null);
  for (const member of members) counts[member.lifecycle] += 1;
  return {
    runId,
    objective: run.objective,
    status: run.status,
    integrationStatus: run.integrationStatus ?? null,
    headSeq,
    generatedAt: input.now,
    counts,
    members,
    threads,
    visuals: visuals.slice(-MAX_OVERVIEW_VISUAL_POSTS),
    cleanupAttention: (snapshot.cleanupAttention ?? []).filter((entry) => entry.runId === runId),
    handoffAttention: input.handoffs
      .filter((h) => h.runId === runId && h.status === 'needs_attention')
      .map(({ id, sourceDispatchId, fromCli, toCli, cwd, reason, updatedAt }) => ({ id, sourceDispatchId, fromCli, toCli, cwd, reason, updatedAt })),
    runVerification,
    facts: input.facts
      .filter((fact) => fact.runId === runId)
      .slice(-MAX_OVERVIEW_FACTS)
      .reverse()
      .map((fact) => ({
        seq: fact.seq,
        kind: fact.kind,
        at: fact.at,
        dispatchId: fact.dispatchId,
        role: fact.dispatchId ? roleByDispatch.get(fact.dispatchId) ?? null : null,
        data: { ...fact.data },
      })),
  };
}
