/**
 * Canonical JSON, content digests and operation IDs for the playbook optimizer.
 *
 * Ported from AutoSaddler V3 (`https://github.com/microsoft/AutoSaddler`, `cdaab12`)
 * `src/autosaddler/v3/core/domain.py`, `core/events.py` and `prompting/models.py`. MIT License,
 * Copyright (c) 2026. Records keep AutoSaddler's snake_case field names because they are written to
 * the event log as they are, so a log reads the same whichever side wrote it.
 */
import { createHash } from 'node:crypto';

const escapeNonAscii = (text) =>
  text.replace(/[\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

function encode(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('JSON records cannot contain non-finite numbers');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return escapeNonAscii(JSON.stringify(value));
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort(compareCodePoints);
    return `{${keys.map((key) => `${encode(key)}:${encode(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`Unsupported JSON value: ${typeof value}`);
}

/** Python orders strings by code point; JavaScript's default sort uses UTF-16 units, which differ past U+FFFF. */
export function compareCodePoints(left, right) {
  const a = [...left];
  const b = [...right];
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index].codePointAt(0) - b[index].codePointAt(0);
  }
  return a.length - b.length;
}

/** Matches `json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=True)`, except that `1.0` is `1` here. */
export const canonicalJson = (value) => encode(value);

export const sha256Digest = (value) => `sha256:${createHash('sha256').update(value).digest('hex')}`;

/** A rule the optimizer checks was broken: a bad proposal, not a bug. Only these reject a proposal or a session. */
export class ContractError extends Error {
  constructor(message, name = 'ValueError') {
    super(message);
    this.name = name;
  }
}

export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const hexOf = (digest) => digest.replace(/^sha256:/, '');

export function operationId(runId, ...parts) {
  if (!runId || !parts.length) throw new Error('Operation IDs require a run ID and at least one part');
  return `${runId}:${parts.map((part) => String(part).replaceAll(':', '_')).join(':')}`;
}

export const cost = (fields = {}) => ({
  rollouts: 0,
  sessions: 0,
  input_tokens: 0,
  output_tokens: 0,
  wall_seconds: 0,
  currency_amount: null,
  ...fields,
});

export function usage(fields = {}) {
  const value = {
    input_tokens: 0,
    output_tokens: 0,
    model: null,
    role: 'optimizer',
    cached_input_tokens: 0,
    reasoning_tokens: 0,
    provider_cost: null,
    provider_cost_unit: null,
    provider_nano_aiu: null,
    provider_ai_credits: null,
    duration_seconds: null,
    status: 'success',
    error_type: null,
    usage_incomplete: false,
    provider_correlation_id: null,
    agent_id: null,
    agent_scope: 'unknown',
    input_token_semantics: 'unknown',
    provider_reported_input_tokens: null,
    provider_reported_total_tokens: null,
    total_tokens_is_inferred: false,
    configured_settings: {},
    reported_settings: {},
    provider_metadata: {},
    ...fields,
  };
  return {
    ...value,
    total_tokens: value.input_tokens + value.output_tokens,
    uncached_input_tokens: value.input_tokens - value.cached_input_tokens,
  };
}

export const isValid = (observation) =>
  observation.disposition === 'success' || observation.disposition === 'task_failure';

export function observation(fields) {
  const { evaluator_fingerprint, ...rest } = fields;
  const valid = isValid(rest);
  if (valid !== Number.isFinite(rest.score)) throw new Error('Exactly the valid observations carry a score');
  return {
    observation_id: sha256Digest(
      canonicalJson({
        candidate_id: rest.candidate_id,
        case_id: rest.case_id,
        repetition: rest.repetition,
        evaluator_fingerprint,
      }),
    ),
    objectives: {},
    output: null,
    trace: null,
    attempts: 1,
    metadata: {},
    ...rest,
    cost: rest.cost ?? cost({ rollouts: rest.attempts ?? 1 }),
  };
}

export function aggregateScore(evaluation) {
  const scores = evaluation.observations.filter(isValid).map((item) => item.score);
  return scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null;
}

/** Rejects an evaluation that does not cover exactly the requested cases for one candidate and split. */
export function checkEvaluation(evaluation) {
  const keys = evaluation.observations.map((item) => `${item.case_id}\u0000${item.repetition}`);
  if (new Set(keys).size !== keys.length)
    throw new Error('Evaluation observations must be unique by case and repetition');
  const observed = new Set(evaluation.observations.map((item) => item.case_id));
  const requested = new Set(evaluation.requested_case_ids);
  if (observed.size !== requested.size || [...observed].some((caseId) => !requested.has(caseId))) {
    throw new Error('Evaluation observations must cover exactly the requested cases');
  }
  if (
    evaluation.observations.some(
      (item) => item.candidate_id !== evaluation.candidate_id || item.split !== evaluation.split,
    )
  ) {
    throw new Error('Evaluation observations must match its candidate and split');
  }
  return evaluation;
}
