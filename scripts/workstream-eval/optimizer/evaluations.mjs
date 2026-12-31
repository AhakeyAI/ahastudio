/**
 * Runs a candidate on tasks once, records every attempt, and reuses what is recorded when a run resumes.
 *
 * Ported from AutoSaddler V3 (`cdaab12`) `src/autosaddler/v3/foundation/evaluations.py` and `core/attempts.py`.
 * MIT License, Copyright (c) 2026.
 */
import { canonicalJson, checkEvaluation, cost, hexOf, isValid, sha256Digest } from './records.mjs';

const ARTIFACT_PREFIX = { train: 'evaluations', development: 'quarantine/dev' };

/** `repetitions` is a number per split: AutoSaddler has one for both, but a final ranking deserves more than a gate. */
export class EvaluationRunner {
  constructor({ store, evaluator, repetitions, runInvocationId }) {
    if (!(repetitions.train >= 1) || !(repetitions.development >= 1)) throw new Error('Evaluation repetitions must be positive');
    Object.assign(this, { store, evaluator, repetitions, runInvocationId });
  }

  async ensure({ operation, candidate, cases, purpose, iteration }) {
    const completed = this.store.find('EvaluationCompleted', operation);
    if (completed) {
      this.recordBudget(operation, completed.payload.evaluation);
      return completed.payload.evaluation;
    }
    const split = cases[0]?.split;
    if (!split || cases.some((item) => item.split !== split)) {
      throw new Error('Evaluation cases must be a non-empty single split');
    }
    this.store.append('EvaluationStarted', operation, {
      candidate_id: candidate.candidate_id,
      case_ids: cases.map((item) => item.case_id),
      split,
      purpose,
      iteration,
    });
    const evaluationId = sha256Digest(operation);
    const directory = `${ARTIFACT_PREFIX[split]}/${hexOf(evaluationId)}`;
    const observations = await this.evaluator.evaluate(candidate, cases, {
      operation,
      iteration,
      purpose,
      split,
      repetitions: this.repetitions[split],
      artifactDir: this.store.resolve(directory),
      attempts: new AttemptLog({ store: this.store, evaluationOperation: operation, candidate }),
    });
    const evaluation = checkEvaluation({
      evaluation_id: evaluationId,
      candidate_id: candidate.candidate_id,
      split,
      purpose,
      iteration,
      requested_case_ids: cases.map((item) => item.case_id),
      observations,
      artifact_dir: { uri: directory, kind: 'evaluation-directory', sha256: null, bytes: null },
    });
    const artifact = this.store.writeJson(`${directory}/evaluation.json`, evaluation, 'evaluation');
    this.store.append('EvaluationCompleted', operation, { evaluation, artifact });
    this.recordBudget(operation, evaluation);
    return evaluation;
  }

  recordBudget(operation, evaluation) {
    this.store.append('BudgetUpdated', `${operation}:budget`, {
      source: 'evaluation',
      logical_operation_id: operation,
      attempted_rollouts: evaluation.observations.reduce((sum, item) => sum + item.attempts, 0),
      valid_rollouts: evaluation.observations.filter(isValid).length,
    });
  }
}

/** The attempts of one evaluation. A finished attempt is never run again; an interrupted one is closed and retried. */
class AttemptLog {
  constructor({ store, evaluationOperation, candidate }) {
    this.store = store;
    this.base = { evaluation_operation_id: evaluationOperation, candidate_id: candidate.candidate_id };
    this.startedAt = new Map();
  }

  completed(caseId, repetition) {
    return this.matching('EvaluationAttemptCompleted', caseId, repetition).at(-1)?.payload.observation ?? null;
  }

  start(caseId, repetition) {
    const starts = this.matching('EvaluationAttemptStarted', caseId, repetition);
    for (const { operation_id: id } of starts) {
      if (!this.store.find('EvaluationAttemptCompleted', id) && !this.store.find('EvaluationAttemptFailed', id)) {
        this.fail(id, 'interrupted', cost());
      }
    }
    const payload = { ...this.base, case_id: caseId, repetition, attempt_number: starts.length + 1 };
    const id = sha256Digest(canonicalJson(payload));
    this.store.append('EvaluationAttemptStarted', id, payload);
    this.startedAt.set(id, performance.now());
    return { id, number: payload.attempt_number };
  }

  complete(id, observation, spent) {
    this.close('EvaluationAttemptCompleted', id, { observation, cost: spent });
  }

  fail(id, errorKind, spent) {
    this.close('EvaluationAttemptFailed', id, { error_kind: errorKind, cost: spent });
  }

  close(eventType, id, fields) {
    const started = this.store.find('EvaluationAttemptStarted', id);
    if (!started) throw new Error(`Evaluation attempt was not started: ${id}`);
    const since = this.startedAt.get(id);
    this.store.append(eventType, id, {
      ...started.payload,
      ...fields,
      wall_seconds: since === undefined ? 0 : (performance.now() - since) / 1000,
      wall_seconds_incomplete: since === undefined,
    });
  }

  matching(eventType, caseId, repetition) {
    return this.store
      .ofType(eventType)
      .filter(
        ({ payload }) =>
          payload.evaluation_operation_id === this.base.evaluation_operation_id &&
          payload.candidate_id === this.base.candidate_id &&
          payload.case_id === caseId &&
          payload.repetition === repetition,
      );
  }
}
