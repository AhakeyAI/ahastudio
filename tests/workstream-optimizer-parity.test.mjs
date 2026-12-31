/**
 * The playbook optimizer decides exactly as AutoSaddler V3 does.
 *
 * `fixtures/autosaddler/*.json` are AutoSaddler's own recorded event logs (`tests/v3/regression/golden/`, `cdaab12`,
 * MIT License, Copyright (c) 2026), only re-serialized without whitespace. The scenarios below are its
 * `tests/v3/regression/scenarios.py`; like its own test, they sample the batch before picking the parent, which is
 * the order the logs were recorded in.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { autosaddlerRecipe, Orchestrator } from '../scripts/workstream-eval/optimizer/orchestrator.mjs';
import {
  BudgetPolicy,
  EpochShuffledTaskSelection,
  FixedTaskSelection,
  FullOnAcceptDevelopment,
  MatchedValidStrictImprovement,
  MeanDevelopmentRanking,
} from '../scripts/workstream-eval/optimizer/policies.mjs';
import { canonicalJson, cost, observation, usage } from '../scripts/workstream-eval/optimizer/records.mjs';
import { RunStore } from '../scripts/workstream-eval/optimizer/run-store.mjs';
import { completed, failed, fakeScenario } from './helpers/fake-optimizer.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'autosaddler');
const FOUR_TRAIN = ['train-a', 'train-b', 'train-c', 'train-d'];

class DeclineEverything extends MatchedValidStrictImprovement {
  compare(parent, child) {
    return { ...super.compare(parent, child), accepted: false, reason: 'deliberate test decline' };
  }
}

const latestParent = (kind, { candidate_ids: ids }, standard) => {
  if (kind !== 'evolve') return standard;
  return ids.length === 1
    ? { ...standard, rationale: 'Only the seed candidate exists.' }
    : {
        ...standard,
        parent_ids: [ids[0], ids.at(-1)],
        component_sources: { instruction: ids.at(-1) },
        rationale: 'Graft the measured instruction improvement onto the seed base.',
      };
};

const failingKind = (kind) => (provider) => ({
  ...provider,
  run: async (request) => (request.spec.kind === kind ? failed(`persistent ${kind} failure`) : provider.run(request)),
});

const resume = (interruptAfter) => ({
  runId: 'resume-run',
  scenario: { train: FOUR_TRAIN, development: ['dev-a'], answer: latestParent },
  iterations: 2,
  interruptAfter,
});

const SCENARIOS = {
  accept_single: { runId: 'accept-run', scenario: { repetitions: 3 } },
  decline: { runId: 'decline-run', scenario: { development: ['dev-a'] }, gate: new DeclineEverything() },
  two_iterations_with_reflection: { ...resume(null), runId: 'deferred-order-run' },
  empty_mutation: {
    runId: 'no-proposal-run',
    scenario: {
      answer: (kind, _context, standard) =>
        kind === 'diagnose_patch' ? { ...standard, updates: {}, diagnosis: 'No defensible edit exists.' } : standard,
    },
  },
  provider_exception_retry: {
    runId: 'session-retry-run',
    provider: (provider) => {
      let calls = 0;
      return {
        name: 'FailOnceProvider',
        run: async (request) => {
          if (++calls === 1) {
            throw Object.assign(new Error('transient provider failure'), { name: 'RuntimeError' });
          }
          return provider.run(request);
        },
      };
    },
  },
  all_pass_early_exit: { runId: 'all-pass-run', scenario: { baseline: { instruction: 'improved' } } },
  composition_all_pass: {
    runId: 'composition-pass-run',
    iterations: 2,
    scenario: {
      baseline: { instruction: 'baseline', detail: 'baseline detail' },
      train: FOUR_TRAIN,
      development: ['dev-a'],
      answer: (kind, context, standard) => {
        if (kind === 'diagnose_patch') {
          return {
            ...standard,
            updates: { instruction: 'improved', detail: 'candidate detail' },
            diagnosis: 'Both baseline components need clarification.',
          };
        }
        const ids = context.candidate_ids;
        if (kind !== 'evolve' || ids.length === 1) return standard;
        return {
          ...standard,
          parent_ids: [ids[0], ids.at(-1)],
          component_sources: { instruction: ids.at(-1) },
          rationale: 'Graft only the measured instruction improvement.',
        };
      },
    },
  },
  seed_exhausts_budget: {
    runId: 'seed-budget-run',
    scenario: { train: ['train-a'], development: ['dev-a'] },
    batchSize: 1,
    iterations: 5,
    rollouts: 1,
  },
  evolve_retries_exhausted: {
    runId: 'evolve-failure-run',
    provider: failingKind('evolve'),
    providerName: 'FailSessionKindProvider',
  },
  diagnosis_retries_exhausted: {
    runId: 'diagnose_patch-failure-run',
    provider: failingKind('diagnose_patch'),
    providerName: 'FailSessionKindProvider',
  },
  reflection_abandoned: {
    runId: 'reflect-failure-run',
    provider: failingKind('reflect'),
    providerName: 'FailSessionKindProvider',
  },
  reflection_provenance_retry: {
    runId: 'reflection-provenance-run',
    scenario: { train: ['train-a'], development: ['dev-a'] },
    batchSize: 1,
    sessionRetries: 1,
    provider: (provider) => {
      let reflections = 0;
      return {
        name: 'InvalidThenValidReflectionProvider',
        run: async (request) => {
          const result = await provider.run(request);
          if (request.spec.kind !== 'reflect' || ++reflections !== 1) return result;
          const structured_output = {
            ...result.structured_output,
            lessons: [{ scope: 'global', statement: 'Invalid development provenance.', evidence_case_ids: ['dev-a'] }],
          };
          return { ...result, structured_output, raw_response: canonicalJson(structured_output) };
        },
      };
    },
  },
  epoch_shuffled_two_iterations: {
    runId: 'epoch-shuffled-run',
    iterations: 2,
    scenario: { train: ['train-a', 'train-b', 'train-c'], development: ['dev-a'], answer: latestParent },
    taskSelection: new EpochShuffledTaskSelection({ batchSize: 2, seed: 7 }),
  },
  resume_after_t20: resume(20),
  resume_after_t45: resume(45),
  resume_after_t60: resume(60),
};

async function play(spec, runDir) {
  const invocations = [];
  let paid;
  let events;
  for (const interruptAfter of spec.interruptAfter ? [spec.interruptAfter, null] : [null]) {
    let transitions = 0;
    const store = new RunStore({
      runDir,
      runId: spec.runId,
      transitionHook: () => {
        if (++transitions === interruptAfter) {
          throw Object.assign(new Error('interrupted'), { name: 'InjectedInterruption' });
        }
      },
    });
    const fake = fakeScenario({ runDir, ...spec.scenario, paid });
    paid = fake.paid;
    const recipe = autosaddlerRecipe({
      taskSelection: spec.taskSelection ?? new FixedTaskSelection({ batchSize: spec.batchSize ?? 2 }),
      gate: spec.gate ?? new MatchedValidStrictImprovement(),
      development: new FullOnAcceptDevelopment(),
      finalSelection: new MeanDevelopmentRanking(),
    });
    const [parent, batch, ...rest] = recipe.iteration;
    const provider = spec.provider?.(fake.provider) ?? fake.provider;
    const orchestrator = new Orchestrator({
      store,
      scenario: fake.scenario,
      provider: { ...provider, name: spec.providerName ?? provider.name },
      recipe: { ...recipe, iteration: [batch, parent, ...rest] },
      budget: new BudgetPolicy({ maxRollouts: spec.rollouts ?? 100, maxIterations: spec.iterations ?? 1 }),
      sessionTimeouts: { evolve: 30, diagnose_patch: 30, reflect: 30 },
      sessionRetries: spec.sessionRetries,
    });
    invocations.push(
      await orchestrator.optimize().then(
        (result) => ({ status: 'completed', result }),
        (error) => ({ status: 'raised', error_type: error.name }),
      ),
    );
    events = new RunStore({ runDir, runId: spec.runId }).events;
  }
  return { invocations, paid_work: paid.entries, events };
}

/** Drops clock times, the invocation's random ID, and artifact digests: Python writes 1.0 where JavaScript writes 1. */
function comparable(value) {
  if (Array.isArray(value)) return value.map(comparable);
  if (value === null || typeof value !== 'object') return value;
  const isArtifact = typeof value.uri === 'string' && value.kind !== 'component-map';
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !['wall_seconds', 'run_invocation_id'].includes(key))
      .filter(([key]) => !(isArtifact && ['sha256', 'bytes'].includes(key)))
      .map(([key, item]) => [key, comparable(item)]),
  );
}

const comparableEvent = (event) => ({
  sequence: event.sequence,
  event_type: event.event_type,
  operation_id: event.operation_id.replace(/(:run:)[0-9a-f]{32}(:)/, '$1<invocation>$2'),
  payload: comparable(event.payload),
});

for (const [name, spec] of Object.entries(SCENARIOS)) {
  test(`matches AutoSaddler's recorded log: ${name}`, async (context) => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-optimizer-'));
    context.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
    const golden = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));

    const actual = await play(spec, runDir);

    for (const [index, expected] of golden.events.entries()) {
      assert.deepEqual(
        actual.events[index] && comparableEvent(actual.events[index]),
        comparable(expected),
        `first divergence at event ${index + 1} (${expected.event_type})`,
      );
    }
    assert.equal(actual.events.length, golden.events.length);
    assert.deepEqual(actual.invocations, golden.invocations);
    assert.deepEqual(actual.paid_work, golden.paid_work);
  });
}

test('covers every log AutoSaddler recorded', () => {
  const recorded = fs.readdirSync(FIXTURES).filter((file) => file.endsWith('.json'));
  assert.deepEqual(recorded.map((file) => file.replace('.json', '')).sort(), Object.keys(SCENARIOS).sort());
});

/** A number in [0, 1) fixed by its arguments, computed the same way by the Python recorder. */
const chance = (...parts) =>
  Number.parseInt(createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 8), 16) / 2 ** 32;

function scriptedAnswer(seed, kind, operation, context) {
  const roll = (name) => chance(seed, operation, name);
  if (kind === 'evolve') {
    const ids = context.candidate_ids;
    const first = ids[Math.floor(roll('parent') * ids.length)];
    const others = ids.filter((id) => id !== first);
    let output = { parent_ids: [first], component_sources: {}, rationale: 'picked' };
    if (others.length && roll('compose') < 0.4) {
      const other = others[Math.floor(roll('other') * others.length)];
      output = { parent_ids: [first, other], component_sources: { a: other }, rationale: 'combined' };
    }
    if (roll('bad') < 0.15) output.parent_ids = ['sha256:unknown'];
    return output;
  }
  if (kind === 'diagnose_patch') {
    const shape = roll('shape');
    let updates = { c: 'unknown' };
    if (shape < 0.5) updates = { a: `a${Math.floor(roll('a') * 5)}\nshared\nline` };
    else if (shape < 0.85) updates = { b: `b${Math.floor(roll('b') * 5)}` };
    else if (shape < 0.93) updates = {};
    return { updates, diagnosis: 'because' };
  }
  const cited = roll('bad') < 0.7 ? context.train_case_ids.slice(0, 1) : ['dev-1'];
  return { lessons: [{ scope: 'global', statement: 'learned', evidence_case_ids: cited }] };
}

async function playRandom(seed, runDir) {
  const numbered = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
  const interruptAfter = seed % 2 ? Math.floor(chance(seed, 'stop') * 150) + 5 : null;
  const strength = ({ a, b }) => 0.25 + 0.6 * chance(seed, 'strength', a, b);
  const results = [];
  let events;
  for (const stop of interruptAfter ? [interruptAfter, null] : [null]) {
    let transitions = 0;
    const store = new RunStore({
      runDir,
      runId: `random-${seed}`,
      transitionHook: () => {
        if (++transitions === stop) throw new Error('interrupted');
      },
    });
    const { scenario } = fakeScenario({
      runDir,
      baseline: { a: 'a-start\nshared', b: 'b-start' },
      train: numbered('train', 3 + (seed % 4)),
      development: numbered('dev', 2 + (seed % 2)),
      repetitions: 1 + (seed % 3),
    });
    scenario.evaluator = {
      async evaluate(candidate, cases, { attempts, operation, split, repetitions }) {
        const observations = [];
        for (const { case_id } of cases) {
          for (let repetition = 0; repetition < repetitions; repetition++) {
            let observed = attempts.completed(case_id, repetition);
            if (!observed) {
              const { id, number } = attempts.start(case_id, repetition);
              const passed =
                chance(seed, operation, case_id, repetition) < strength(scenario.harness.load(candidate.candidate_id));
              observed = observation({
                candidate_id: candidate.candidate_id,
                case_id,
                split,
                repetition,
                disposition: passed ? 'success' : 'task_failure',
                score: passed ? 1 : 0,
                evaluator_fingerprint: 'scripted',
                attempts: number,
                cost: cost({ rollouts: 1 }),
              });
              attempts.complete(id, observed, cost({ rollouts: 1 }));
            }
            observations.push(observed);
          }
        }
        return observations;
      },
    };
    const orchestrator = new Orchestrator({
      store,
      scenario,
      provider: {
        name: 'Scripted',
        run: async ({ operation, spec }) =>
          completed(
            scriptedAnswer(seed, spec.kind, operation, spec.context),
            [usage({ input_tokens: 5, output_tokens: 3 })],
            cost({ sessions: 1 }),
          ),
      },
      recipe: autosaddlerRecipe({
        taskSelection: new EpochShuffledTaskSelection({ batchSize: 2 + (seed % 2), seed }),
        gate: new MatchedValidStrictImprovement(),
        development: new FullOnAcceptDevelopment(),
        finalSelection: new MeanDevelopmentRanking({ tieBreak: seed % 2 ? 'earliest' : 'latest' }),
      }),
      budget: new BudgetPolicy({ maxRollouts: 40 + 10 * (seed % 5), maxIterations: 4 + (seed % 3) }),
      sessionTimeouts: { evolve: 30, diagnose_patch: 30, reflect: 30 },
    });
    results.push(
      await orchestrator.optimize().then(
        ({ selected_candidate_id: selected, development_score, iterations }) => ({
          selected,
          development_score,
          iterations,
        }),
        (error) => (error.message === 'interrupted' ? 'interrupted' : error.name),
      ),
    );
    events = store.events;
  }
  // A failed run's last event quotes the error text, whose wording is Python's or JavaScript's own.
  const rows = events
    .filter((event) => event.event_type !== 'RunFailed')
    .map(comparableEvent)
    .map((event) => [event.event_type, event.operation_id, event.payload]);
  return {
    seed,
    results,
    outcomes: events.filter((event) => event.event_type === 'IterationCompleted').map((event) => event.payload.outcome),
    events: rows.length,
    digest: createHash('sha256').update(canonicalJson(rows)).digest('hex'),
  };
}

/**
 * Forty longer runs recorded from AutoSaddler V3 with scripted scores and answers: several iterations, combined
 * parents, bad answers, and a stop at a random point followed by a resume. `digest` covers every event.
 */
test('matches AutoSaddler on forty random runs, in the order V3 itself uses', async (context) => {
  const recorded = JSON.parse(fs.readFileSync(path.join(FIXTURES, '..', 'autosaddler-random', 'runs.json'), 'utf8'));
  for (const expected of recorded) {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-optimizer-'));
    context.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
    assert.deepEqual(await playRandom(expected.seed, runDir), expected);
  }
});
