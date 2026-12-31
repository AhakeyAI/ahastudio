/**
 * The steps of one optimization iteration, and what the optimizer remembers between iterations.
 *
 * Ported from AutoSaddler V3 (`cdaab12`) `src/autosaddler/v3/components/shared.py`. MIT License, Copyright (c) 2026.
 * Step order, operation IDs, event payloads and the wording of recorded reasons follow it, so a run's log can be
 * compared with AutoSaddler's own (see `tests/workstream-optimizer-parity.test.mjs`). `StrictImprovementGate` adds one
 * option AutoSaddler does not have, `confirm`.
 */
import { aggregateScore, canonicalJson, ContractError, isObject, isValid, sha256Digest } from './records.mjs';
import { developmentEvaluations } from './run-store.mjs';
import { SessionRetriesExhausted } from './sessions.mjs';

/** Scores the starting text on the development tasks once, when the run starts. */
export class SeedDevelopmentEvaluation {
  async run({ store, evaluations, scenario, op }) {
    const state = store.state();
    await evaluations.ensure({
      operation: op('seed', 'development'),
      candidate: state.candidates[state.acceptedCandidateIds[0]],
      cases: scenario.developmentCases,
      purpose: 'development',
      iteration: 0,
    });
  }
}

/** An agent picks which accepted version to improve, or combines several. It does not see the training batch. */
export class AgentParentSelection {
  async run(iteration, { store, sessions, scenario, op }) {
    const state = store.state();
    const accepted = state.acceptedCandidateIds;
    const sourceOptions = {};
    for (const candidateId of accepted) {
      for (const unit of state.candidates[candidateId].change?.changed_units ?? []) {
        (sourceOptions[unit] ??= []).push(candidateId);
      }
    }
    const context = {
      iteration: iteration.number,
      candidate_ids: accepted,
      component_source_options: sourceOptions,
      ...(iteration.batch ? { train_case_ids: caseIds(iteration.batch) } : {}),
    };
    const result = await sessions.ensure({
      operation: op('iteration', iteration.number, 'evolve'),
      spec: scenario.promptPack.session('evolve', context),
      validate: (answer) => reasonOf(() => selectionPlan(answer, accepted), { withName: false }),
      metrics: { stage: 'proposal.selection', iteration: iteration.number },
    });
    const plan = selectionPlan(result, accepted);
    iteration.selection = plan;
    iteration.base = state.candidates[plan.parents[0]];
    iteration.working = iteration.base;
    if (!Object.keys(plan.selections).length) return;
    const operation = op('iteration', iteration.number, 'composition');
    const recorded = store.find('CandidateFinalized', operation);
    if (recorded) {
      iteration.working = recorded.payload.candidate;
      return;
    }
    const composed = scenario.harness.compose(plan);
    iteration.working = state.candidates[composed.candidate_id] ?? composed;
    store.append('CandidateFinalized', operation, {
      iteration: iteration.number,
      kind: 'composition',
      candidate: iteration.working,
    });
  }
}

/** Draws the iteration's training tasks. */
export class PolicyBatch {
  constructor(policy) {
    this.policy = policy;
  }

  async run(iteration, { store, scenario, op }) {
    const operation = op('iteration', iteration.number, 'batch');
    const recorded =
      store.find('BatchSampled', operation) ??
      store.append('BatchSampled', operation, {
        iteration: iteration.number,
        ...this.policy.select(scenario.trainCases, iteration.number),
      });
    iteration.batch = recorded.payload.case_ids.map((caseId) =>
      scenario.trainCases.find((item) => item.case_id === caseId),
    );
  }
}

/** Runs the working version on the batch, and ends the iteration when nothing fails: there is nothing to learn from. */
export class MinibatchRun {
  async run(iteration, { evaluations, scenario, op }) {
    const evaluation = await evaluations.ensure({
      operation: op('iteration', iteration.number, 'train-before'),
      candidate: iteration.working,
      cases: iteration.batch,
      purpose: 'train_before',
      iteration: iteration.number,
    });
    iteration.evaluated.push(iteration.working);
    iteration.before = evaluation;
    if (evaluation.observations.every((item) => item.disposition === 'success')) {
      iteration.exitEarly({
        label: 'no_training_failures',
        accepted: false,
        resulting: iteration.base,
        details: {
          selection_parent_ids: iteration.selection.parents,
          component_sources: iteration.selection.selections,
        },
      });
      return;
    }
    iteration.evidence = scenario.evidenceBuilder.build(evaluation);
  }
}

/** An agent reads the failures, explains them, and proposes one change to the working version. */
export class FailureDrivenPatch {
  constructor({ checkPatch = () => null } = {}) {
    // Says why a proposed text breaks the scenario's editing rules, so the session is retried instead of the whole
    // iteration being thrown away.
    this.checkPatch = checkPatch;
  }

  async run(iteration, { store, sessions, scenario, op }) {
    const { number, working } = iteration;
    const operation = op('iteration', number, 'candidate');
    const diagnosisOperation = op('iteration', number, 'diagnose-patch');
    const rejected = store.find('MutationRejected', operation);
    if (rejected) {
      exitRejected(iteration, rejected.payload.verification_failure);
      return;
    }
    const reject = (reason) => {
      store.append('MutationRejected', operation, {
        iteration: number,
        parent_ids: iteration.selection.parents,
        batch_case_ids: caseIds(iteration.batch),
        diagnosis_operation_id: diagnosisOperation,
        verification_failure: reason,
      });
      exitRejected(iteration, reason);
    };
    const spec = scenario.promptPack.session('diagnose_patch', {
      iteration: number,
      candidate_ids: [working.candidate_id],
      train_case_ids: caseIds(iteration.batch),
      evidence: iteration.evidence,
    });
    let diagnosis;
    try {
      diagnosis = await sessions.ensure({
        operation: diagnosisOperation,
        spec,
        validate: (answer) => this.checkPatch(working, answer.structured_output),
        metrics: { stage: 'proposal.patch', iteration: number, candidate_id: working.candidate_id },
      });
    } catch (error) {
      if (!(error instanceof SessionRetriesExhausted)) throw error;
      reject(`diagnosis session failed after retries: ${error.message}`);
      return;
    }
    let child = store.find('CandidateFinalized', operation)?.payload.candidate;
    if (!child) {
      try {
        child = scenario.harness.mutate(working, diagnosis.structured_output.updates);
      } catch (error) {
        if (!(error instanceof ContractError)) throw error;
        reject(`${error.name}: ${error.message}`);
        return;
      }
      store.append('CandidateFinalized', operation, { iteration: number, candidate: child });
    }
    iteration.child = child;
    iteration.diagnosis = diagnosis;
  }
}

function exitRejected(iteration, reason) {
  iteration.exitEarly({
    label: 'mutation_rejected',
    accepted: false,
    resulting: iteration.base,
    details: { batch_case_ids: caseIds(iteration.batch), verification_failure: reason },
  });
}

/**
 * Runs the changed version on the same batch and keeps it only if it scores strictly higher.
 *
 * With `confirm`, a change that passes must also score strictly higher when both versions run the batch again. An
 * agent does not answer a task the same way twice, so with only a few repetitions an unchanged text can look better by
 * luck, and AutoSaddler's single comparison would keep it.
 */
export class StrictImprovementGate {
  constructor(acceptance, { confirm = false } = {}) {
    this.acceptance = acceptance;
    this.confirm = confirm;
  }

  async run(iteration, { store, evaluations, op }) {
    const { number, working, child } = iteration;
    const evaluate = (stage, candidate, purpose) =>
      evaluations.ensure({
        operation: op('iteration', number, stage),
        candidate,
        cases: iteration.batch,
        purpose,
        iteration: number,
      });
    iteration.after = await evaluate('train-after', child, 'train_after');
    iteration.evaluated.push(child);
    const operation = op('iteration', number, 'acceptance');
    let decided = store.find('AcceptanceDecided', operation);
    if (!decided) {
      let verdict = this.acceptance.compare(iteration.before, iteration.after);
      let confirmation = null;
      if (this.confirm && verdict.accepted) {
        const repeatedBefore = await evaluate('train-before-confirm', working, 'train_before');
        const repeatedAfter = await evaluate('train-after-confirm', child, 'train_after');
        confirmation = this.acceptance.compare(repeatedBefore, repeatedAfter);
        if (!confirmation.accepted) {
          verdict = { ...verdict, accepted: false, reason: 'the improvement did not repeat' };
        }
      }
      decided = store.append('AcceptanceDecided', operation, {
        iteration: number,
        parent_candidate_id: working.candidate_id,
        parent_ids: iteration.selection.parents,
        child_candidate_id: child.candidate_id,
        verdict,
        ...(confirmation ? { confirmation } : {}),
      });
    }
    iteration.verdict = decided.payload.verdict;
    const { accepted } = iteration.verdict;
    iteration.finish({
      label: accepted ? 'accepted' : 'declined',
      accepted,
      resulting: accepted ? child : iteration.base,
    });
  }
}

/** Scores a kept version on the development tasks, which the optimizing agent never sees. */
export class DevelopmentOnAccept {
  constructor(policy) {
    this.policy = policy;
  }

  async run(iteration, { store, evaluations, scenario, op }) {
    const { number, child } = iteration;
    const operation = op('iteration', number, 'development-gate');
    const decided =
      store.find('DevelopmentGateDecided', operation) ??
      store.append('DevelopmentGateDecided', operation, {
        iteration: number,
        candidate_id: child.candidate_id,
        ...this.policy.decide(iteration.verdict),
      });
    iteration.development = decided.payload.evaluate
      ? await evaluations.ensure({
          operation: op('iteration', number, 'development'),
          candidate: child,
          cases: scenario.developmentCases,
          purpose: 'development',
          iteration: number,
        })
      : null;
  }
}

/** Records every evaluated change, and adds the kept ones to the versions later iterations may start from. */
export class AcceptedPool {
  async update(iteration, { store, op }) {
    if (!iteration.verdict) return;
    store.append('EvolutionRecorded', op('iteration', iteration.number, 'evolution'), {
      iteration: iteration.number,
      candidate_id: iteration.child.candidate_id,
      parent_ids: iteration.child.parent_ids,
      accepted: iteration.verdict.accepted,
      train_before_evaluation_id: iteration.before.evaluation_id,
      train_after_evaluation_id: iteration.after.evaluation_id,
      development_aggregate: iteration.development ? aggregateScore(iteration.development) : null,
    });
  }
}

const REFLECTION_CONTEXT_KEYS = [
  'parent_candidate_id',
  'working_parent_candidate_id',
  'selection_parent_ids',
  'component_sources',
  'selection_rationale',
  'train_before_aggregate',
  'train_after_aggregate',
  'train_before_case_scores',
  'train_after_case_scores',
  'accepted_by_minibatch_gate',
  'parent_development_aggregate',
  'candidate_development_aggregate',
  'changed_components',
  'updates',
  'diagnosis',
  'acceptance_reason',
];

/** Before the next iteration, an agent writes down what a tried change taught. Later sessions read those lessons. */
export class Reflection {
  deferredHandlers = { reflect: (...args) => this.reflect(...args) };

  async update(iteration, { store, op }) {
    if (!iteration.verdict) return;
    const { number, child, working, selection, verdict, before, after, development, diagnosis } = iteration;
    const base = store.state().candidates[selection.parents[0]];
    const updates = diagnosis.structured_output.updates;
    store.append('DeferredWorkScheduled', op('iteration', number, 'deferred-reflect'), {
      obligation_id: sha256Digest(
        canonicalJson({ iteration: number, candidate_id: child.candidate_id, kind: 'reflect' }),
      ),
      owning_iteration: number,
      candidate_id: child.candidate_id,
      parent_candidate_id: base.candidate_id,
      working_parent_candidate_id: working.candidate_id,
      selection_parent_ids: selection.parents,
      component_sources: selection.selections,
      selection_rationale: selection.rationale,
      session_kind: 'reflect',
      train_case_ids: caseIds(iteration.batch),
      train_before_aggregate: aggregateScore(before),
      train_after_aggregate: aggregateScore(after),
      train_before_case_scores: caseScores(before),
      train_after_case_scores: caseScores(after),
      accepted_by_minibatch_gate: verdict.accepted,
      parent_development_aggregate: latestDevelopmentAggregate(store, base.candidate_id),
      candidate_development_aggregate: development ? aggregateScore(development) : null,
      changed_components: child.change?.changed_units ?? [],
      updates: updates ?? {},
      diagnosis: typeof diagnosis.structured_output.diagnosis === 'string' ? diagnosis.structured_output.diagnosis : '',
      patch_phase: 'diagnosis-patch',
      acceptance_reason: verdict.reason,
    });
  }

  async reflect(obligationId, obligation, { store, sessions, scenario, op }) {
    const { candidate_id, owning_iteration, train_case_ids } = obligation;
    const context = {
      iteration: owning_iteration,
      candidate_ids: [candidate_id],
      train_case_ids,
      ...Object.fromEntries(REFLECTION_CONTEXT_KEYS.map((key) => [key, obligation[key]])),
    };
    let result;
    try {
      result = await sessions.ensure({
        operation: op('deferred', obligationId, 'reflect'),
        spec: scenario.promptPack.session('reflect', context),
        validate: (answer) => reasonOf(() => lessonsOf(answer, train_case_ids)),
        metrics: { stage: 'proposal.reflection', iteration: owning_iteration, candidate_id },
      });
    } catch (error) {
      if (!(error instanceof SessionRetriesExhausted)) throw error;
      store.append('DeferredWorkAbandoned', op('deferred', obligationId, 'abandon'), {
        obligation_id: obligationId,
        candidate_id,
        reason: error.message,
      });
      return;
    }
    store.append('ExtensionStateChanged', op('deferred', obligationId, 'lessons'), {
      namespace: 'autosaddler.lessons',
      schema_version: 'autosaddler-lessons/v1',
      candidate_id,
      owning_iteration,
      lessons: lessonsOf(result, train_case_ids),
    });
    store.append('DeferredWorkCompleted', op('deferred', obligationId, 'complete'), {
      obligation_id: obligationId,
      candidate_id,
    });
  }
}

/** Returns the accepted version with the best development score. */
export class BestOnDevelopment {
  constructor(ranking) {
    this.ranking = ranking;
  }

  select({ store }) {
    const state = store.state();
    return this.ranking.select(
      state.acceptedCandidateIds.flatMap((candidateId) => {
        const evaluation = developmentEvaluations(state, candidateId).at(-1);
        return evaluation ? [{ candidate: state.candidates[candidateId], evaluation }] : [];
      }),
    );
  }
}

export function selectionPlan(result, allowed) {
  const output = result.structured_output;
  const parents = output.parent_ids;
  if (!Array.isArray(parents) || !parents.length || parents.some((id) => typeof id !== 'string')) {
    throw new ContractError('evolution parent_ids must be a non-empty list of strings', 'TypeError');
  }
  if (new Set(parents).size !== parents.length || parents.some((id) => !allowed.includes(id))) {
    throw new ContractError('Evolution session must select unique accepted parents');
  }
  const sources = output.component_sources ?? {};
  if (!isObject(sources) || Object.values(sources).some((id) => typeof id !== 'string')) {
    throw new ContractError('Evolution component_sources must map component IDs to candidate IDs', 'TypeError');
  }
  const selections = Object.fromEntries(Object.entries(sources).filter(([, id]) => id !== parents[0]));
  const sourceIds = new Set(Object.values(selections));
  if ([...sourceIds].some((id) => !parents.includes(id))) {
    throw new ContractError('Every composition source must be declared in parent_ids');
  }
  if (parents.slice(1).some((id) => !sourceIds.has(id))) {
    throw new ContractError('Every additional composition parent must supply a component');
  }
  const rationale = output.rationale ?? 'Selected an accepted parent without composition.';
  if (typeof rationale !== 'string' || !rationale) {
    throw new ContractError('Evolution rationale must be a non-empty string', 'TypeError');
  }
  return { parents, selections, rationale };
}

function lessonsOf(result, trainCaseIds) {
  const lessons = result.structured_output.lessons;
  if (!Array.isArray(lessons)) throw new ContractError("Session output 'lessons' must be a list", 'TypeError');
  for (const [index, lesson] of lessons.entries()) {
    if (!isObject(lesson)) throw new ContractError(`Reflection lesson ${index} must be an object`, 'TypeError');
    const cited = lesson.evidence_case_ids;
    if (!Array.isArray(cited) || cited.some((caseId) => typeof caseId !== 'string')) {
      throw new ContractError(`Reflection lesson ${index} evidence_case_ids must be strings`, 'TypeError');
    }
    const unknown = [...new Set(cited)].filter((caseId) => !trainCaseIds.includes(caseId)).sort();
    if (unknown.length) {
      const quoted = unknown.map((caseId) => `'${caseId}'`).join(', ');
      throw new ContractError(`Reflection lesson ${index} references non-training case IDs: [${quoted}]`);
    }
  }
  return lessons;
}

function reasonOf(check, { withName = true } = {}) {
  try {
    check();
    return null;
  } catch (error) {
    if (!(error instanceof ContractError)) throw error;
    return withName ? `${error.name}: ${error.message}` : error.message;
  }
}

const caseIds = (cases) => cases.map((item) => item.case_id);

const latestDevelopmentAggregate = (store, candidateId) => {
  const evaluation = developmentEvaluations(store.state(), candidateId).at(-1);
  return evaluation ? aggregateScore(evaluation) : null;
};

function caseScores(evaluation) {
  return Object.fromEntries(
    evaluation.requested_case_ids.map((caseId) => {
      const scores = evaluation.observations
        .filter((item) => item.case_id === caseId && isValid(item))
        .map((item) => item.score);
      if (!scores.length) throw new Error(`Evaluation has no valid scores for case ${caseId}`);
      return [caseId, scores.reduce((sum, score) => sum + score, 0) / scores.length];
    }),
  );
}
