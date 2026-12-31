/**
 * A scripted scenario and agent for the playbook optimizer: every score and every session answer is decided up front.
 *
 * Adapted from AutoSaddler V3 (`cdaab12`) `src/autosaddler/v3/plugins/fake.py` and `providers/fake.py`. MIT License,
 * Copyright (c) 2026.
 */
import { canonicalJson, cost, observation, usage } from '../../scripts/workstream-eval/optimizer/records.mjs';
import { ComponentMap } from '../../scripts/workstream-eval/optimizer/component-map.mjs';

const FINGERPRINT = 'fake-evaluator/v1:deterministic';

/** Fails the run if the same rollout or session is ever paid for twice. */
export class PaidWork {
  entries = [];

  record(kind, key) {
    if (this.entries.some((entry) => entry.kind === kind && entry.key === key)) {
      throw Object.assign(new Error(`Duplicate paid work detected: ${kind} ${key}`), { name: 'RuntimeError' });
    }
    this.entries.push({ kind, key });
  }
}

const ANSWERS = {
  evolve: (context) => ({
    schema_version: 'autosaddler-evolution/v1',
    parent_ids: [context.candidate_ids[0]],
    component_sources: {},
    rationale: 'Use the only accepted candidate.',
  }),
  diagnose_patch: () => ({
    schema_version: 'autosaddler-diagnosis-patch/v1',
    updates: { instruction: 'improved' },
    diagnosis: 'The baseline instruction is intentionally incomplete.',
  }),
  reflect: (context) => ({
    schema_version: 'autosaddler-reflection/v1',
    lessons: [
      {
        scope: 'component',
        statement: 'Precise instructions improved every matched training case.',
        evidence_case_ids: context.train_case_ids,
      },
    ],
  }),
};

/**
 * `score(components, caseId, repetition)` returns 0..1; 1 is a success. `answer(kind, context, standard)` replaces a
 * session's answer. `paid` survives an interruption, so passing it to the resumed run catches repeated work.
 */
export function fakeScenario({
  runDir,
  baseline = { instruction: 'baseline' },
  train = ['train-a', 'train-b'],
  development = ['dev-a', 'dev-b'],
  repetitions = 1,
  score = (components) => (components.instruction === 'improved' ? 1 : 0),
  answer = (_kind, _context, standard) => standard,
  paid = new PaidWork(),
}) {
  const harness = new ComponentMap({ baseline, storeRoot: `${runDir}/candidates` });
  const evaluator = {
    async evaluate(candidate, cases, { attempts, split, repetitions: count }) {
      const components = harness.load(candidate.candidate_id);
      const observations = [];
      for (const { case_id } of cases) {
        for (let repetition = 0; repetition < count; repetition++) {
          const recorded = attempts.completed(case_id, repetition);
          if (recorded) {
            observations.push(recorded);
            continue;
          }
          const { id, number } = attempts.start(case_id, repetition);
          paid.record(
            'rollout',
            canonicalJson({ candidate_id: candidate.candidate_id, case_id, repetition, evaluator: FINGERPRINT }),
          );
          const value = score(components, case_id, repetition);
          const observed = observation({
            candidate_id: candidate.candidate_id,
            case_id,
            split,
            repetition,
            disposition: value === 1 ? 'success' : 'task_failure',
            score: value,
            evaluator_fingerprint: FINGERPRINT,
            attempts: number,
            cost: cost({ rollouts: 1 }),
            metadata: { evaluator: FINGERPRINT },
          });
          attempts.complete(id, observed, cost({ rollouts: 1 }));
          observations.push(observed);
        }
      }
      return observations;
    },
  };
  return {
    paid,
    scenario: {
      name: 'fake',
      version: '1',
      harness,
      evaluator,
      repetitions: { train: repetitions, development: repetitions },
      evidenceBuilder: { build: (evaluation) => ({ uri: `evidence/${evaluation.evaluation_id}` }) },
      promptPack: {
        session: (kind, context) => ({ kind, context, output_schema: { type: 'object' } }),
      },
      trainCases: train.map((case_id) => ({ case_id, split: 'train' })),
      developmentCases: development.map((case_id) => ({ case_id, split: 'development' })),
    },
    provider: {
      name: 'FakeAgentProvider',
      async run({ operation, spec }) {
        paid.record('session', operation);
        const output = answer(spec.kind, spec.context, ANSWERS[spec.kind](spec.context));
        const used = usage({ input_tokens: 5, output_tokens: 3, model: 'fake-deterministic-v1' });
        return completed(output, [used], cost({ sessions: 1, input_tokens: 5, output_tokens: 3 }));
      },
    },
  };
}

export const completed = (output, used, spent) => ({
  status: 'completed',
  structured_output: output,
  raw_response: canonicalJson(output),
  tool_calls: [],
  usage: used,
  cost: spent,
  error: null,
});

export const failed = (error) => ({
  status: 'failed',
  structured_output: null,
  raw_response: '',
  tool_calls: [],
  usage: [],
  cost: cost({ sessions: 1 }),
  error,
});
