import { describeReviewPolicy, type EffectiveReviewPolicy, type ReviewPolicySetting } from './review-policy.js';
import type {
  OrchestrationDispatchStage,
  OrchestrationIntegrationStatus,
  OrchestrationReconciliationVerdict,
  OrchestrationReviewStatus,
} from './orchestration-types.js';

/** One Worker (the head of its follow-up lineage) as the Coordinator's wake-up summary shows it. */
export interface CoordinatorSituationWorker {
  role: string;
  cliId: string | null;
  model: string | null;
  effort: string | null;
  stage: OrchestrationDispatchStage;
  isReview: boolean;
  ownsWorktree: boolean;
  nativeQuestions: number;
  reviewStatus: OrchestrationReviewStatus;
  reviewRound: number;
  integrationStatus: OrchestrationIntegrationStatus;
  integratedTargetBranch: string | null;
  /** From the Worker's latest report; null before it reported a diff. */
  reviewTier: 'L0' | 'L1' | 'L2' | null;
  changedFileCount: number | null;
  /** Follow-ups to blocked, failed or rejected work in this integration wave. */
  reworkRounds: number;
  lastOutcome: string | null;
  openApprovals: number;
  openQuestions: number;
  limited: 'usageLimited' | 'budgetLimited' | null;
  uncertainties: readonly string[];
  /** Permission requests the unattended policy denied in a row since the Worker's last allowed one. */
  autoDenials?: number;
  /** The lineage already used its one salvage handoff after the review limit (decision 23). */
  salvageUsed?: boolean;
  /** Review round limit of the lineage when a salvage handoff raised it. */
  reviewRoundLimit?: number;
  /** Recorded verdict once an unknown-result turn was reconciled. */
  reconciledVerdict?: OrchestrationReconciliationVerdict;
}

export interface CoordinatorSituationEvent {
  seq: number;
  from: string;
  kind: string;
  text: string;
}

export interface CoordinatorSituationInput {
  headSeq: number;
  reviewPolicy: EffectiveReviewPolicy;
  /** The person's setting behind `reviewPolicy` (`auto` resolves per repository). */
  reviewPolicySetting?: ReviewPolicySetting;
  maxReviewRounds: number;
  /** The person enabled local auto-publish once every machine gate passed (decision 25). */
  autoPublish?: boolean;
  /** Consecutive auto-denials that flag a Worker; absent never flags. */
  autoDenyAlertThreshold?: number;
  /** The Run's isolated integration branch while it is live. */
  integrationBranch: string | null;
  publicationTarget: string | null;
  pendingProposals: number;
  events: readonly CoordinatorSituationEvent[];
  workers: readonly CoordinatorSituationWorker[];
}

export const COORDINATOR_SITUATION_MAX_CHARS = 2_400;
const MAX_EVENTS = 6;
const MAX_WORKERS = 10;

const RUNNING_STAGES = new Set<OrchestrationDispatchStage>(['starting', 'working', 'waiting_permission', 'waiting_input']);

function oneLine(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1).trimEnd()}…`;
}

function tag(worker: CoordinatorSituationWorker): string {
  const setup = [worker.cliId, worker.model, worker.effort].filter(Boolean).join('/');
  return `@${worker.role}${setup ? `(${setup})` : ''}`;
}

function deniedInARow(worker: CoordinatorSituationWorker, input: Pick<CoordinatorSituationInput, 'autoDenyAlertThreshold'>): boolean {
  const threshold = input.autoDenyAlertThreshold;
  return threshold !== undefined && threshold > 0 && (worker.autoDenials ?? 0) >= threshold &&
    RUNNING_STAGES.has(worker.stage);
}

function workerState(worker: CoordinatorSituationWorker): string {
  if (worker.stage === 'awaiting_review') return 'turn ended, awaiting confirmation';
  if (worker.isReview) return RUNNING_STAGES.has(worker.stage) ? 'reviewing' : worker.stage;
  if (worker.stage === 'needs_reconciliation') return 'result unknown';
  if (worker.reconciledVerdict === 'abandon') return 'abandoned';
  if (worker.reconciledVerdict === 'restart') return 'restarted';
  if (worker.openQuestions || worker.nativeQuestions) return 'asking';
  if (worker.openApprovals > 0) return 'waiting approval';
  if (worker.limited) return worker.limited === 'usageLimited' ? 'usage limited' : 'budget limited';
  if (RUNNING_STAGES.has(worker.stage)) return 'running';
  if (worker.stage === 'failed' || worker.stage === 'stopped') return worker.stage;
  if (worker.integrationStatus === 'merged') return 'integrated';
  if (worker.lastOutcome && worker.lastOutcome !== 'completed') return `settled (${worker.lastOutcome})`;
  return 'settled';
}

function reviewLimitAction(worker: CoordinatorSituationWorker, role: string): string {
  return worker.salvageUsed
    ? 'review limit reached after salvage: ask the person'
    : `review limit reached: one salvage manage_worker(role="${role}", action="handoff") to a stronger model or another CLI, else ask the person`;
}

/** The next step the host would accept for this Worker under the current review policy. */
export function nextCoordinatorAction(
  worker: CoordinatorSituationWorker,
  input: Pick<CoordinatorSituationInput, 'reviewPolicy' | 'maxReviewRounds' | 'autoDenyAlertThreshold'>,
): string {
  const role = `@${worker.role}`;
  const upgrade = `manage_worker(role="${role}", action="handoff", model/effort/agent)`;
  if (worker.stage === 'needs_reconciliation') {
    return `never resend: inspect evidence with reconcile_worker(role="${role}", action="inspect"), then reconcile_worker(action="decide", evidenceId, verdict="continue" | "restart" | "abandon", reason)`;
  }
  if (worker.reconciledVerdict === 'abandon') {
    return `abandoned after reconciliation: manage_worker(role="${role}", action="release", force=true) once nothing in the worktree is needed`;
  }
  if (worker.reconciledVerdict === 'restart') {
    return 'restarted on a new dispatch';
  }
  if (worker.nativeQuestions) return 'ask the person to answer the CLI question in the Worker session';
  if (deniedInARow(worker, input)) {
    return `steer it to a permitted approach with message_worker(role="${role}"), or ask the person for the permission`;
  }
  if (worker.openQuestions > 0) return `answer with message_worker(role="${role}", questionId=…)`;
  if (worker.openApprovals > 0) return `manage_worker(role="${role}", action="approve" | "deny")`;
  if (worker.stage === 'awaiting_review') return 'inspect the final output and confirm the result; report_done is still pending';
  if (worker.isReview) return RUNNING_STAGES.has(worker.stage) ? 'wait for its verdict' : 'none (one-shot reviewer)';
  if (worker.limited) return `continue elsewhere: ${upgrade} with stopIfActive=true`;
  if (RUNNING_STAGES.has(worker.stage)) return 'wait for report_done';
  if (worker.stage === 'failed' || worker.stage === 'stopped' ||
      worker.lastOutcome === 'blocked' || worker.lastOutcome === 'failed' || worker.lastOutcome === 'escalated') {
    return `rework with message_worker or ${upgrade}`;
  }
  if (worker.integrationStatus === 'merged') return 'none';
  // An exhausted review outranks the "release" advice: its findings are still unresolved.
  const reviewLimit = worker.reviewRoundLimit ?? input.maxReviewRounds;
  if (worker.reviewStatus === 'escalated' ||
      (worker.reviewStatus !== 'passed' && worker.reviewStatus !== 'pending' && worker.reviewRound >= reviewLimit)) {
    return reviewLimitAction(worker, role);
  }
  if (!worker.ownsWorktree) return `read the report, then manage_worker(role="${role}", action="release")`;
  if (worker.integrationStatus === 'conflict') {
    return `merge conflict with the base: manage_worker(role="${role}", action="sync_base") to merge the latest base, rework=true hands the conflict files back to the Worker`;
  }
  if (worker.changedFileCount === 0) return `no changes: manage_worker(role="${role}", action="release")`;
  switch (worker.reviewStatus) {
    case 'pending':
      return 'wait for the review';
    case 'passed':
      return `integrate_worker(role="${role}")`;
    case 'rejected':
      return `rework the findings via message_worker(role="${role}") or ${upgrade}, then re-review`;
    default:
      if (worker.reviewRound > 0) return `started review stays binding: delegate_task(reviewOf="${role}")`;
      if (worker.reviewTier === 'L0') return `integrate_worker(role="${role}") (L0, no review needed)`;
      if (input.reviewPolicy === 'coordinator') {
        return `review via delegate_task(reviewOf="${role}"), or integrate_worker with skipReviewReason + expectedSnapshotOid`;
      }
      return `needs review first: delegate_task(reviewOf="${role}")`;
  }
}

/**
 * The compact Run state appended to a Coordinator wake-up: what just happened, each Worker's state,
 * risk tier, rework count and self-reported doubts, and the next step the host would accept.
 */
export function formatCoordinatorSituation(input: CoordinatorSituationInput): string {
  const lines = [`[Run situation · board head #${input.headSeq} · review policy ${describeReviewPolicy(input.reviewPolicySetting ?? input.reviewPolicy, input.reviewPolicy)}${input.autoPublish ? ' · auto-publish on' : ''}]`];
  const events = input.events.slice(-MAX_EVENTS);
  if (events.length > 0) {
    lines.push(`New: ${events.map((e) => `#${e.seq} @${e.from.replace(/^@+/, '')} ${e.kind}: ${oneLine(e.text, 80)}`).join(' · ')}`);
  }
  const visible = input.workers.filter((w) => !w.isReview || !['done', 'failed', 'stopped', 'released'].includes(w.stage));
  const integrated = visible.filter((w) => !w.isReview && w.integrationStatus === 'merged' && !RUNNING_STAGES.has(w.stage));
  const open = visible.filter((w) => !integrated.includes(w));
  if (open.length > 0) lines.push('Workers:');
  for (const worker of open.slice(0, MAX_WORKERS)) {
    const facts = [
      workerState(worker),
      ...(deniedInARow(worker, input) ? [`auto-denied ${worker.autoDenials}x in a row (unattended)`] : []),
      ...(worker.isReview ? [] : [
        ...(worker.reviewTier ? [worker.reviewTier] : []),
        `review ${worker.reviewStatus} R${worker.reviewRound}/${worker.reviewRoundLimit ?? input.maxReviewRounds}`,
        `rework ${worker.reworkRounds}`,
      ]),
    ];
    lines.push(`- ${tag(worker)} ${facts.join(' · ')} → ${nextCoordinatorAction(worker, input)}`);
    if (worker.uncertainties.length > 0) {
      lines.push(`  unsure: ${oneLine(worker.uncertainties.slice(0, 3).join('; '), 200)}`);
    }
  }
  if (open.length > MAX_WORKERS) lines.push(`- … ${open.length - MAX_WORKERS} more (team_status)`);
  for (const target of new Set(integrated.map(w => w.integratedTargetBranch))) {
    const roles = integrated.filter(w => w.integratedTargetBranch === target).map(w => `@${w.role}`);
    lines.push(`Integrated into ${target ?? 'the target branch'}: ${roles.join(', ')}`);
  }
  if (input.pendingProposals > 0) lines.push(`Pending dispatch proposals: ${input.pendingProposals}`);
  const writers = visible.filter(w => !w.isReview && (w.ownsWorktree || w.integrationStatus === 'merged'));
  if (input.publicationTarget && input.integrationBranch && writers.length > 0 && writers.every(w => integrated.includes(w) && w.integratedTargetBranch === input.integrationBranch)) {
    // Keep the publication gate visible when the roster exceeds the wake-up budget.
    lines.splice(1, 0, input.autoPublish
      ? `All implementation Workers are on ${input.integrationBranch}: inspect_run_diff, then finalize_run_integration into ${input.publicationTarget} with the four-section brief (auto-publish: host gates decide, local merge only).`
      : `All implementation Workers are on ${input.integrationBranch}: inspect_run_diff, give the four-section brief, then ask the person to confirm finalize_run_integration into ${input.publicationTarget}.`);
  }
  const text = lines.join('\n');
  return text.length <= COORDINATOR_SITUATION_MAX_CHARS ? text : `${text.slice(0, COORDINATOR_SITUATION_MAX_CHARS - 1)}…`;
}
