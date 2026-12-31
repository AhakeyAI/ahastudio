/**
 * Runs the optimizer's own agent sessions: checks each answer, retries a bad one, and reuses a recorded good one.
 *
 * Ported from AutoSaddler V3 (`cdaab12`) `src/autosaddler/v3/foundation/sessions.py`. MIT License, Copyright (c) 2026.
 * Left out: workspace deltas and streamed usage, which only AutoSaddler's Git harnesses and SDK providers use.
 */
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, hexOf, sha256Digest, usage } from './records.mjs';
import { schemaError } from './schema.mjs';

export class SessionRetriesExhausted extends Error {
  name = 'SessionRetriesExhausted';
}

export class SessionRunner {
  constructor({ store, provider, runInvocationId, timeouts, retries = 2 }) {
    if (retries < 0) throw new Error('Session retries cannot be negative');
    Object.assign(this, { store, provider, runInvocationId, timeouts, retries });
  }

  /**
   * `validate(result)` returns why the answer is unusable, or null. The next attempt is told that reason in
   * `previousError`, which AutoSaddler does not do.
   */
  async ensure({ operation, spec, metrics, validate = () => null }) {
    const failureOf = (result) => sessionFailure(result, spec) ?? validate(result);
    const attemptsOf = (eventType) =>
      this.store.ofType(eventType).filter((event) => event.payload.logical_operation_id === operation);

    for (const failed of attemptsOf('SessionFailed')) {
      if (failed.payload.result) this.recordBudget(failed.operation_id, failed.payload.result);
    }
    let lastError = null;
    for (const completed of attemptsOf('SessionCompleted').reverse()) {
      lastError = failureOf(completed.payload.result);
      if (lastError !== null) continue;
      this.recordBudget(operation, completed.payload.result);
      return completed.payload.result;
    }
    const starts = attemptsOf('SessionStarted');
    for (const started of starts) {
      const id = started.operation_id;
      if (this.store.find('SessionCompleted', id) || this.store.find('SessionFailed', id)) continue;
      const recovered = this.recover({ started, operation, spec, failureOf });
      if (recovered) return recovered;
    }

    // Unlike AutoSaddler, an attempt lost to an interruption does not use up a retry: stopping a run and going on
    // with it must not end in giving up on a session that never answered badly.
    const failures = attemptsOf('SessionFailed');
    const interrupted = failures.filter((event) => event.payload.status === 'interrupted').length;
    const maxAttempts = this.retries + 1 + interrupted;
    lastError ??= failures.at(-1)?.payload.error ?? 'session retry budget exhausted';
    for (let attempt = starts.length + 1; attempt <= maxAttempts; attempt++) {
      const previousError = attempt - interrupted > 1 ? lastError : null;
      const outcome = await this.attempt({ attempt, operation, spec, metrics, failureOf, previousError });
      if (outcome.result) return outcome.result;
      lastError = outcome.error;
    }
    throw new SessionRetriesExhausted(`Provider session failed after ${maxAttempts} attempts: ${lastError}`);
  }

  async attempt({ attempt, operation, spec, metrics, failureOf, previousError }) {
    const sessionId = sha256Digest(canonicalJson({ operation_id: operation, attempt }));
    const attemptOperation = `${operation}:attempt:${attempt}`;
    const timeoutSeconds = this.timeouts[spec.kind];
    if (!(timeoutSeconds > 0)) throw new Error(`Unknown session kind: ${spec.kind}`);
    const request = this.store.writeJson(
      `sessions/${hexOf(sessionId)}/request.json`,
      { session_id: sessionId, operation_id: attemptOperation, spec, timeout_seconds: timeoutSeconds },
      'session-request',
    );
    const base = { logical_operation_id: operation, session_id: sessionId, ...metrics };
    this.store.append('SessionStarted', attemptOperation, {
      ...base,
      attempt,
      request,
      run_invocation_id: this.runInvocationId,
    });
    const observe = (sequence, observed) =>
      this.store.append('ModelUsageObserved', `${attemptOperation}:model-usage:${sequence}`, {
        run_invocation_id: this.runInvocationId,
        ...base,
        session_kind: spec.kind,
        provider: this.provider.name,
        attempt,
        attempt_operation_id: attemptOperation,
        usage_sequence: sequence,
        usage: observed,
      });
    const startedAt = performance.now();
    const wallSeconds = () => (performance.now() - startedAt) / 1000;
    let result;
    try {
      result = await this.provider.run({
        sessionId,
        operation: attemptOperation,
        spec,
        timeoutSeconds,
        previousError,
      });
    } catch (error) {
      // A sign-in, quota or network problem says nothing about the answer. Stop, and ask again when the run resumes.
      if (error.stopsRun) throw error;
      const message = `${error.name}: ${error.message}`;
      observe(0, usage({ status: 'failed', error_type: error.name, usage_incomplete: true }));
      this.store.append('SessionFailed', attemptOperation, {
        ...base,
        status: 'failed',
        error: message,
        wall_seconds: wallSeconds(),
        usage_incomplete: true,
      });
      return { error: message };
    }
    const artifact = this.store.writeJson(`sessions/${hexOf(sessionId)}/result.json`, result, 'session-result');
    const error = failureOf(result);
    result.usage.forEach((observed, sequence) => observe(sequence, observed));
    if (error !== null && !result.usage.length) {
      const status = result.status === 'completed' ? 'failed' : result.status;
      observe(0, usage({ status, error_type: 'SessionResultError', usage_incomplete: true }));
    }
    if (error === null) {
      this.store.append('SessionCompleted', attemptOperation, {
        ...base,
        result,
        result_artifact: artifact,
        wall_seconds: wallSeconds(),
      });
      this.recordBudget(operation, result);
      return { result };
    }
    this.recordBudget(attemptOperation, result);
    this.store.append('SessionFailed', attemptOperation, {
      ...base,
      status: result.status,
      error,
      result,
      result_artifact: artifact,
      wall_seconds: wallSeconds(),
      usage_incomplete: true,
    });
    return { error };
  }

  /** Closes an attempt that a crash left open, using its answer if it had already been written to disk. */
  recover({ started, operation, spec, failureOf }) {
    const sessionId = started.payload.session_id;
    const uri = `sessions/${hexOf(sessionId)}/result.json`;
    const attemptOperation = started.operation_id;
    const base = { logical_operation_id: operation, session_id: sessionId };
    if (!fs.existsSync(path.join(this.store.runDir, uri))) {
      this.store.append('SessionFailed', attemptOperation, {
        ...base,
        status: 'interrupted',
        error: 'Session start had no terminal event during replay',
        wall_seconds: 0,
        usage_incomplete: true,
      });
      return null;
    }
    const result = this.store.readJson(uri);
    const artifact = this.store.writeJson(uri, result, 'session-result');
    const { stage, iteration, candidate_id } = started.payload;
    result.usage.forEach((observed, sequence) => {
      const usageOperation = `${attemptOperation}:model-usage:${sequence}`;
      if (this.store.find('ModelUsageObserved', usageOperation)) return;
      this.store.append('ModelUsageObserved', usageOperation, {
        run_invocation_id: started.payload.run_invocation_id,
        ...base,
        session_kind: spec.kind,
        provider: this.provider.name,
        attempt: started.payload.attempt,
        stage,
        iteration,
        ...(candidate_id ? { candidate_id } : {}),
        attempt_operation_id: attemptOperation,
        usage_sequence: sequence,
        usage: observed,
      });
    });
    const error = failureOf(result);
    const payload = {
      ...base,
      result,
      result_artifact: artifact,
      wall_seconds: 0,
      recovered_from_result_artifact: true,
    };
    if (error === null) {
      this.store.append('SessionCompleted', attemptOperation, payload);
      this.recordBudget(operation, result);
      return result;
    }
    this.recordBudget(attemptOperation, result);
    this.store.append('SessionFailed', attemptOperation, {
      ...payload,
      status: result.status,
      error,
      usage_incomplete: false,
    });
    return null;
  }

  recordBudget(operation, result) {
    this.store.append('BudgetUpdated', `${operation}:budget`, {
      source: 'session',
      logical_operation_id: operation,
      delta: result.cost,
    });
  }
}

function sessionFailure(result, spec) {
  if (result.status !== 'completed') return result.error || `session ended with status ${result.status}`;
  if (!result.raw_response.trim()) return 'session returned an empty final response';
  if (result.structured_output === null) return 'session completed without structured output';
  return schemaError(spec.output_schema, result.structured_output);
}
