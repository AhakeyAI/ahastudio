/**
 * The run's append-only event log, its artifacts, and the state replayed from it.
 *
 * Ported from AutoSaddler V3 (`cdaab12`) `src/autosaddler/v3/storage/local.py` and `core/run_state.py`. MIT License,
 * Copyright (c) 2026. Left out: forking a run, and the snapshot, metrics and evolution-graph files derived from the log.
 *
 * Every step appends its result under a deterministic operation ID, and appending the same result twice returns the
 * recorded event. That is what lets an interrupted run continue without paying for finished work again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256Digest } from './records.mjs';

const EVENT_SCHEMA_VERSION = 'autosaddler-event/v1';

export class RunStore {
  constructor({ runDir, runId, transitionHook = null }) {
    if (!runId) throw new Error('runId must be non-empty');
    this.runDir = path.resolve(runDir);
    this.runId = runId;
    this.transitionHook = transitionHook;
    this.transitionHookError = null;
    fs.mkdirSync(this.runDir, { recursive: true });
    this.eventsPath = path.join(this.runDir, 'events.jsonl');
    this.events = this.readEvents();
  }

  readEvents() {
    if (!fs.existsSync(this.eventsPath)) return [];
    const text = fs.readFileSync(this.eventsPath, 'utf8');
    // A crash can stop in the middle of a line. That event never counted, so drop it before appending again.
    const complete = text.slice(0, text.lastIndexOf('\n') + 1);
    if (complete.length !== text.length) fs.truncateSync(this.eventsPath, Buffer.byteLength(complete));
    return complete
      .split('\n')
      .filter(Boolean)
      .map((line, index) => {
        const event = JSON.parse(line);
        if (event.schema_version !== EVENT_SCHEMA_VERSION) {
          throw new Error(`Unknown event schema: ${event.schema_version}`);
        }
        if (event.sequence !== index + 1) throw new Error(`Event sequence gap at line ${index + 1}`);
        if (event.run_id !== this.runId) throw new Error(`Event run ID mismatch at line ${index + 1}`);
        return event;
      });
  }

  /** Records what a run was started with, and refuses to resume it with anything else. */
  writeOnceOrVerify(relativePath, value) {
    const file = this.resolve(relativePath);
    const text = `${canonicalJson(value)}\n`;
    if (!fs.existsSync(file)) return atomicWrite(file, text);
    if (fs.readFileSync(file, 'utf8') !== text) {
      throw new Error(`Run input changed on resume: ${relativePath}. Use a new directory for a different run.`);
    }
  }

  append(eventType, operation, payload) {
    this.transitionHookError = null;
    const normalized = JSON.parse(canonicalJson(payload));
    const recorded = this.find(eventType, operation);
    if (recorded) {
      if (canonicalJson(recorded.payload) !== canonicalJson(normalized)) {
        throw new Error(`Idempotency conflict for ${eventType} operation ${operation}: payload changed`);
      }
      return recorded;
    }
    const event = {
      schema_version: EVENT_SCHEMA_VERSION,
      sequence: this.events.length + 1,
      timestamp: new Date().toISOString(),
      run_id: this.runId,
      event_type: eventType,
      operation_id: operation,
      payload: normalized,
    };
    const handle = fs.openSync(this.eventsPath, 'a');
    try {
      fs.writeSync(handle, `${canonicalJson(event)}\n`);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    this.events.push(event);
    try {
      this.transitionHook?.(event);
    } catch (error) {
      this.transitionHookError = error;
      throw error;
    }
    return event;
  }

  find(eventType, operation) {
    return this.events.find((event) => event.event_type === eventType && event.operation_id === operation) ?? null;
  }

  ofType(eventType) {
    return this.events.filter((event) => event.event_type === eventType);
  }

  writeJson(relativePath, value, kind) {
    const text = `${canonicalJson(value)}\n`;
    atomicWrite(this.resolve(relativePath), text);
    return { uri: relativePath, kind, sha256: sha256Digest(text), bytes: Buffer.byteLength(text) };
  }

  readJson(relativePath) {
    return JSON.parse(fs.readFileSync(this.resolve(relativePath), 'utf8'));
  }

  resolve(relativePath) {
    const resolved = path.resolve(this.runDir, relativePath);
    if (path.isAbsolute(relativePath) || path.relative(this.runDir, resolved).startsWith('..')) {
      throw new Error(`Run artifact escapes its directory: ${relativePath}`);
    }
    return resolved;
  }

  state() {
    return replay(this.events);
  }
}

export function replay(events) {
  const state = {
    candidates: {},
    acceptedCandidateIds: [],
    evaluations: {},
    pendingObligations: {},
    attemptedRollouts: 0,
    selectedCandidateId: null,
    runCompleted: false,
  };
  for (const { event_type: type, operation_id: operation, payload } of events) {
    if (type === 'RunStarted') {
      const seed = payload.seed_candidate;
      state.candidates[seed.candidate_id] = seed;
      state.acceptedCandidateIds.push(seed.candidate_id);
    } else if (type === 'CandidateFinalized') {
      state.candidates[payload.candidate.candidate_id] = payload.candidate;
    } else if (type === 'EvaluationCompleted') {
      state.evaluations[operation] = payload.evaluation;
    } else if (type === 'EvolutionRecorded' && payload.accepted === true) {
      if (!state.acceptedCandidateIds.includes(payload.candidate_id)) {
        state.acceptedCandidateIds.push(payload.candidate_id);
      }
    } else if (type === 'DeferredWorkScheduled') {
      state.pendingObligations[payload.obligation_id] = payload;
    } else if (type === 'DeferredWorkCompleted' || type === 'DeferredWorkAbandoned') {
      delete state.pendingObligations[payload.obligation_id];
    } else if (type === 'BestCandidateSelected') {
      state.selectedCandidateId = payload.candidate_id;
    } else if (type === 'RunCompleted') {
      state.runCompleted = true;
    } else if (type === 'EvaluationAttemptStarted') {
      state.attemptedRollouts++;
    }
  }
  return state;
}

export function developmentEvaluations(state, candidateId) {
  return Object.values(state.evaluations).filter(
    (evaluation) => evaluation.candidate_id === candidateId && evaluation.split === 'development',
  );
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const partial = path.join(path.dirname(file), `.${path.basename(file)}.tmp`);
  fs.writeFileSync(partial, text);
  fs.renameSync(partial, file);
}
