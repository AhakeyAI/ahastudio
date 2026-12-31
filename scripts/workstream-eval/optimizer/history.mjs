/**
 * The record of the run so far, laid out as files the optimizing agent reads.
 *
 * Ported from AutoSaddler V3 (`cdaab12`) `src/autosaddler/v3/prompting/history.py`. MIT License, Copyright (c) 2026.
 * File names and fields are the ones AutoSaddler's prompts refer to. A candidate's file holds its whole text instead
 * of a diff, and the per-edge and per-case files are left out: a playbook is short enough to read whole.
 *
 * Unlike AutoSaddler's, a round also names the checks its runs failed before and after the change. With scores alone, a
 * change that fixed the failure and broke another check looks like one that did nothing, and gets the wrong lesson.
 */
import { aggregateScore, canonicalJson, hexOf, sha256Digest } from './records.mjs';
import { developmentEvaluations } from './run-store.mjs';

const ROOT = '.autosaddler/history';

export function historyFiles(store, harness, { train_case_ids: currentCaseIds = [] }) {
  const { events } = store;
  const state = store.state();
  const files = {};
  const write = (name, schema, value) => {
    const file = `${ROOT}/${name}.json`;
    files[file] = `${canonicalJson({ schema_version: `autosaddler-history-${schema}/v1`, ...value })}\n`;
    return file;
  };

  const statuses = Object.fromEntries(
    events
      .filter((event) => event.event_type === 'EvolutionRecorded')
      .map(({ payload }) => [payload.candidate_id, payload.accepted ? 'accepted' : 'declined']),
  );
  const candidates = Object.values(state.candidates).map((candidate) => {
    const id = candidate.candidate_id;
    const evaluation = developmentEvaluations(state, id).at(-1);
    const summary = {
      candidate_id: id,
      parent_ids: candidate.parent_ids,
      status: state.acceptedCandidateIds.includes(id) ? 'accepted' : (statuses[id] ?? 'proposed'),
      changed_units: candidate.change?.changed_units ?? [],
      development_aggregate: evaluation ? aggregateScore(evaluation) : null,
    };
    const detail = write(`candidates/${hexOf(id)}`, 'candidate', { ...summary, components: harness.load(id) });
    return { ...summary, detail_path: detail };
  });

  const iterations = iterationRecords(events);
  const iterationPaths = iterations.map((record) =>
    write(`iterations/${String(record.iteration).padStart(4, '0')}`, 'iteration', record),
  );
  const relevant = iterations.filter((record) => record.train_case_ids?.some((id) => currentCaseIds.includes(id)));
  const lessons = events
    .filter((event) => event.event_type === 'ExtensionStateChanged' && event.payload.namespace === 'autosaddler.lessons')
    .map(({ payload }) => ({
      candidate_id: payload.candidate_id,
      owning_iteration: payload.owning_iteration,
      lessons: payload.lessons,
    }));
  const lessonsPath = write('lessons', 'lessons', { records: lessons });
  const batchPath = write('current_batch', 'current-batch', {
    train_case_ids: currentCaseIds,
    relevant_iteration_ids: relevant.map((record) => record.iteration),
  });
  const summaryPath = write('summary', 'summary', {
    accepted_candidate_ids: state.acceptedCandidateIds,
    candidates,
    iteration_paths: iterationPaths,
    lessons_path: lessonsPath,
    current_batch_path: batchPath,
  });
  const listed = Object.entries(files).map(([file, text]) => [
    file,
    { sha256: sha256Digest(text), bytes: Buffer.byteLength(text) },
  ]);
  write('manifest', 'manifest', {
    through_sequence: events.length,
    entry_points: { summary: summaryPath, lessons: lessonsPath, current_batch: batchPath },
    omissions: 'none',
    files: Object.fromEntries(listed),
  });
  return files;
}

const REFLECTED_KEYS = [
  'candidate_id',
  'parent_candidate_id',
  'working_parent_candidate_id',
  'selection_rationale',
  'train_case_ids',
  'train_before_aggregate',
  'train_after_aggregate',
  'train_before_case_scores',
  'train_after_case_scores',
  'accepted_by_minibatch_gate',
  'parent_development_aggregate',
  'candidate_development_aggregate',
  'updates',
  'diagnosis',
  'acceptance_reason',
];

const STAGES = { train_before: 'failed_checks_before', train_after: 'failed_checks_after' };

export function iterationRecords(events) {
  const records = new Map();
  for (const { event_type: type, payload } of events) {
    const number = payload.owning_iteration ?? payload.iteration;
    let fields;
    if (type === 'EvaluationCompleted' && STAGES[payload.evaluation.purpose]) {
      const { iteration, purpose, observations } = payload.evaluation;
      const failed = { ...records.get(iteration)?.[STAGES[purpose]] };
      // A repeated measurement adds its runs to the first one's.
      for (const { case_id, metadata } of observations) {
        failed[case_id] = [...(failed[case_id] ?? []), metadata.failures];
      }
      records.set(iteration, { iteration, ...records.get(iteration), [STAGES[purpose]]: failed });
      continue;
    }
    if (type === 'BatchSampled') fields = { train_case_ids: payload.case_ids };
    else if (type === 'MutationRejected') {
      fields = { mutation_rejected: true, verification_failure: payload.verification_failure };
    } else if (type === 'AcceptanceDecided') {
      fields = { verdict: payload.verdict, ...(payload.confirmation ? { confirmation: payload.confirmation } : {}) };
    } else if (type === 'DeferredWorkScheduled') {
      fields = Object.fromEntries(REFLECTED_KEYS.map((key) => [key, payload[key]]));
    } else if (type === 'EvolutionRecorded') {
      fields = {
        candidate_id: payload.candidate_id,
        accepted: payload.accepted,
        development_aggregate: payload.development_aggregate,
      };
    } else if (type === 'IterationCompleted') {
      fields = { outcome: payload.outcome, resulting_candidate_id: payload.resulting_candidate_id };
    } else continue;
    records.set(number, { iteration: number, ...records.get(number), ...fields });
  }
  return [...records.values()].sort((left, right) => left.iteration - right.iteration);
}
