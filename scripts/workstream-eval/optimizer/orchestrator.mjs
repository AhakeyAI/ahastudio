/**
 * Runs an optimization from its starting text to its best version, and continues an interrupted one.
 *
 * Ported from AutoSaddler V3 (`cdaab12`) `src/autosaddler/v3/orchestrator/orchestrator.py`, `orchestrator/context.py`
 * and `methods/autosaddler.py`. MIT License, Copyright (c) 2026.
 *
 * Reflection on an iteration runs at the start of the next one, before the budget check, so an interrupted run admits
 * the same iterations an uninterrupted one would.
 */
import { randomUUID } from 'node:crypto'
import {
  AcceptedPool,
  AgentParentSelection,
  BestOnDevelopment,
  DevelopmentOnAccept,
  FailureDrivenPatch,
  MinibatchRun,
  PolicyBatch,
  Reflection,
  SeedDevelopmentEvaluation,
  StrictImprovementGate,
} from './components.mjs'
import { EvaluationRunner } from './evaluations.mjs'
import { aggregateScore, operationId } from './records.mjs'
import { SessionRunner } from './sessions.mjs'

export function autosaddlerRecipe({ taskSelection, gate, development, finalSelection, confirm, checkPatch }) {
  return {
    start: [new SeedDevelopmentEvaluation()],
    iteration: [
      new AgentParentSelection(),
      new PolicyBatch(taskSelection),
      new MinibatchRun(),
      new FailureDrivenPatch({ checkPatch }),
      new StrictImprovementGate(gate, { confirm }),
      new DevelopmentOnAccept(development),
    ],
    state: [new AcceptedPool(), new Reflection()],
    final: new BestOnDevelopment(finalSelection),
  }
}

/** What one iteration has produced so far. Steps fill in the fields later steps read. */
class Iteration {
  evaluated = []
  outcome = null
  ended = false

  constructor(number) {
    this.number = number
  }

  finish(outcome) {
    if (this.outcome) throw new Error(`Iteration ${this.number} already has an outcome`)
    this.outcome = { details: {}, ...outcome }
  }

  exitEarly(outcome) {
    this.finish(outcome)
    this.ended = true
  }
}

export class Orchestrator {
  constructor({ store, scenario, provider, recipe, budget, sessionTimeouts, sessionRetries = 2 }) {
    this.store = store
    this.scenario = scenario
    this.recipe = recipe
    this.budget = budget
    this.runInvocationId = randomUUID().replaceAll('-', '')
    this.op = (...parts) => operationId(store.runId, ...parts)
    this.services = {
      store,
      scenario,
      op: this.op,
      sessions: new SessionRunner({
        store,
        provider,
        runInvocationId: this.runInvocationId,
        timeouts: sessionTimeouts,
        retries: sessionRetries,
      }),
      evaluations: new EvaluationRunner({
        store,
        evaluator: scenario.evaluator,
        repetitions: scenario.repetitions,
        runInvocationId: this.runInvocationId,
      }),
    }
    this.deferredHandlers = Object.assign({}, ...recipe.state.map((component) => component.deferredHandlers))
  }

  async optimize() {
    this.startedAt = performance.now()
    try {
      return await this.run()
    } catch (error) {
      if (this.store.transitionHookError === error) throw error
      const interrupted = error.name === 'AbortError'
      this.store.append(
        interrupted ? 'RunInterrupted' : 'RunFailed',
        this.op('run', this.runInvocationId, interrupted ? 'interrupted' : 'failed'),
        {
          run_invocation_id: this.runInvocationId,
          wall_seconds: secondsSince(this.startedAt),
          error_type: error.name,
          ...(interrupted ? {} : { error: error.message.slice(0, 2000) }),
        },
      )
      throw error
    }
  }

  async run() {
    const { store } = this
    if (store.state().runCompleted) return this.recordedResult()
    if (store.events.length) {
      const prior = store.events.at(-1).sequence
      store.append('RunResumed', this.op('resume', prior + 1), {
        prior_sequence: prior,
        run_invocation_id: this.runInvocationId,
      })
    } else {
      store.append('RunStarted', this.op('run', 'start'), {
        scenario: { name: this.scenario.name, version: this.scenario.version },
        seed_candidate: this.scenario.harness.seed(),
        run_invocation_id: this.runInvocationId,
      })
    }
    for (const step of this.recipe.start) await step.run(this.services)
    for (let number = 0; number < this.budget.maxIterations; number++) {
      if (number > 0) await this.drainDeferred()
      const { attemptedRollouts } = store.state()
      if (!this.budget.allowsIteration({ iteration: number, attemptedRollouts })) break
      if (store.find('IterationCompleted', this.op('iteration', number))) continue
      await this.runIteration(number)
    }
    await this.drainDeferred()
    return this.complete()
  }

  async runIteration(number) {
    const startedAt = performance.now()
    this.store.append('IterationStarted', this.op('iteration', number), { iteration: number })
    const iteration = new Iteration(number)
    for (const step of this.recipe.iteration) {
      await step.run(iteration, this.services)
      if (iteration.ended) break
    }
    const { outcome } = iteration
    if (!outcome) throw new Error(`Iteration ${number} ended without an outcome`)
    for (const component of this.recipe.state) await component.update(iteration, this.services)
    if (!this.store.state().acceptedCandidateIds.includes(outcome.resulting.candidate_id)) {
      throw new Error('Iteration resulting candidate must be an accepted one')
    }
    this.store.append('IterationCompleted', this.op('iteration', number), {
      schema_version: 'autosaddler-iteration-completion/v1',
      iteration: number,
      resulting_candidate_id: outcome.resulting.candidate_id,
      evaluated_candidate_ids: iteration.evaluated.map((candidate) => candidate.candidate_id),
      accepted: outcome.accepted,
      outcome: outcome.label,
      wall_seconds: secondsSince(startedAt),
      ...outcome.details,
    })
  }

  async drainDeferred() {
    for (;;) {
      const pending = Object.entries(this.store.state().pendingObligations).sort(([a], [b]) => (a < b ? -1 : 1))
      if (!pending.length) return
      const [obligationId, obligation] = pending[0]
      const handler = this.deferredHandlers[obligation.session_kind]
      if (!handler) throw new Error(`Unknown deferred session kind: ${obligation.session_kind}`)
      await handler(obligationId, obligation, this.services)
      if (this.store.state().pendingObligations[obligationId]) {
        throw new Error(`Deferred work ${obligationId} was neither completed nor abandoned`)
      }
    }
  }

  complete() {
    const finalizedAt = performance.now()
    const { candidate, evaluation, score } = this.recipe.final.select(this.services)
    this.store.append('BestCandidateSelected', this.op('best-candidate'), {
      candidate_id: candidate.candidate_id,
      evaluation_id: evaluation.evaluation_id,
      development_aggregate: aggregateScore(evaluation),
    })
    const optimization = this.op('optimization', 'complete')
    if (!this.store.find('OptimizationCompleted', optimization)) {
      this.store.append('OptimizationCompleted', optimization, {
        candidate_id: candidate.candidate_id,
        wall_seconds: secondsSince(finalizedAt),
      })
    }
    this.store.append('RunCompleted', this.op('run', 'complete'), {
      run_id: this.store.runId,
      selected_candidate_id: candidate.candidate_id,
      development_score: score,
      iterations: this.store.ofType('IterationStarted').length,
      run_invocation_id: this.runInvocationId,
      wall_seconds: secondsSince(this.startedAt),
    })
    return this.recordedResult()
  }

  recordedResult() {
    const { payload } = this.store.ofType('RunCompleted')[0]
    return {
      run_id: payload.run_id,
      selected_candidate_id: payload.selected_candidate_id,
      development_score: payload.development_score,
      iterations: payload.iterations,
    }
  }
}

const secondsSince = (startedAt) => (performance.now() - startedAt) / 1000
