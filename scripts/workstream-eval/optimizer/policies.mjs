/**
 * The rules that decide what an optimization run does: which tasks to train on, whether a change is kept, which kept
 * version wins, and when to stop.
 *
 * Ported from AutoSaddler V3 (`cdaab12`) `src/autosaddler/v3/core/policies.py`. MIT License, Copyright (c) 2026.
 */
import { PythonRandom } from './python-random.mjs';
import { aggregateScore, compareCodePoints, isValid } from './records.mjs';

function checkSelection(cases, iteration, batchSize) {
  if (!Number.isInteger(batchSize) || batchSize <= 0) throw new Error('Task-selection batch size must be positive');
  if (!cases.length) throw new Error('Cannot select from an empty training set');
  if (iteration < 0) throw new Error('Iteration cannot be negative');
  if (new Set(cases.map((item) => item.case_id)).size !== cases.length) {
    throw new Error('Training cases must have unique IDs');
  }
}

export class FixedTaskSelection {
  constructor({ batchSize }) {
    this.batchSize = batchSize;
  }

  select(cases, iteration) {
    checkSelection(cases, iteration, this.batchSize);
    const start = (iteration * this.batchSize) % cases.length;
    const size = Math.min(this.batchSize, cases.length);
    return {
      case_ids: Array.from({ length: size }, (_, offset) => cases[(start + offset) % cases.length].case_id),
      provenance: { policy: 'fixed', iteration, start },
    };
  }
}

export class EpochShuffledTaskSelection {
  constructor({ batchSize, seed }) {
    this.batchSize = batchSize;
    this.seed = seed;
  }

  order(caseIds, epoch) {
    return new PythonRandom(`${this.seed}:${epoch}`).shuffle([...caseIds]);
  }

  select(cases, iteration) {
    checkSelection(cases, iteration, this.batchSize);
    const caseIds = cases.map((item) => item.case_id);
    const size = Math.min(this.batchSize, caseIds.length);
    let epoch = 0;
    let remaining = this.order(caseIds, epoch);
    const refill = () => {
      if (remaining.length) return;
      epoch++;
      remaining = this.order(caseIds, epoch);
    };
    for (let current = 0; ; current++) {
      // A batch belongs to the epoch its first case comes from, so refill before reading the epoch.
      refill();
      const batchEpoch = epoch;
      const batch = [];
      const segments = new Map();
      while (batch.length < size) {
        refill();
        const [caseId] = remaining.splice(
          remaining.findIndex((id) => !batch.includes(id)),
          1,
        );
        batch.push(caseId);
        segments.set(epoch, [...(segments.get(epoch) ?? []), caseId]);
      }
      if (current < iteration) continue;
      return {
        case_ids: batch,
        provenance: {
          policy: 'epoch_shuffled',
          iteration,
          seed: this.seed,
          epoch: batchEpoch,
          epoch_order: this.order(caseIds, batchEpoch),
          epoch_segments: [...segments].map(([segment, ids]) => ({ epoch: segment, case_ids: ids })),
        },
      };
    }
  }
}

/** Keeps a change only if it scores strictly higher on the same tasks and repetitions. */
export class MatchedValidStrictImprovement {
  compare(parent, child) {
    if (parent.split !== 'train' || child.split !== 'train') {
      throw new Error('Acceptance may compare training evaluations only');
    }
    if (parent.requested_case_ids.join('\0') !== child.requested_case_ids.join('\0')) {
      throw new Error('Parent and child must be evaluated on the identical ordered case set');
    }
    const byKey = (evaluation) =>
      new Map(evaluation.observations.map((item) => [`${item.case_id}\0${item.repetition}`, item]));
    const parents = byKey(parent);
    const children = byKey(child);
    if (parents.size !== children.size || [...parents.keys()].some((key) => !children.has(key))) {
      throw new Error('Parent and child observations must have identical case/repetition keys');
    }
    const matched = [...parents]
      .map(([key, before]) => ({ before, after: children.get(key) }))
      .filter(({ before, after }) => isValid(before) && isValid(after))
      .sort(
        (left, right) =>
          compareCodePoints(left.before.case_id, right.before.case_id) ||
          left.before.repetition - right.before.repetition,
      );
    if (!matched.length) throw new Error('Acceptance has no matched valid observations');
    const mean = (side) => matched.reduce((sum, pair) => sum + pair[side].score, 0) / matched.length;
    const before = mean('before');
    const after = mean('after');
    const accepted = after > before;
    return {
      before_score: before,
      after_score: after,
      compared_case_ids: [...new Set(matched.map((pair) => pair.before.case_id))],
      accepted,
      reason: accepted ? 'strict matched-valid improvement' : 'no strict matched-valid improvement',
    };
  }
}

export class FullOnAcceptDevelopment {
  decide(verdict) {
    return {
      evaluate: verdict.accepted,
      reason: verdict.accepted ? 'candidate accepted on training' : 'candidate declined on training',
    };
  }
}

export class MeanDevelopmentRanking {
  constructor({ tieBreak = 'latest' } = {}) {
    if (!['latest', 'earliest'].includes(tieBreak)) {
      throw new Error(`Unknown development-ranking tie break: ${tieBreak}`);
    }
    this.tieBreak = tieBreak;
  }

  select(candidates) {
    if (!candidates.length) throw new Error('Ranking requires at least one development-evaluated candidate');
    let best = null;
    for (const entry of candidates) {
      const score = aggregateScore(entry.evaluation);
      if (entry.evaluation.split !== 'development' || score === null) {
        throw new Error('Ranking requires valid development aggregates');
      }
      if (!best || score > best.score || (score === best.score && this.tieBreak === 'latest'))
        best = { ...entry, score };
    }
    return best;
  }
}

export class BudgetPolicy {
  constructor({ maxRollouts, maxIterations }) {
    if (!(maxRollouts > 0) || !(maxIterations > 0)) throw new Error('Budget limits must be positive');
    this.maxRollouts = maxRollouts;
    this.maxIterations = maxIterations;
  }

  allowsIteration({ iteration, attemptedRollouts }) {
    return iteration < this.maxIterations && attemptedRollouts < this.maxRollouts;
  }
}
