import type { DatabaseSync } from 'node:sqlite';
import { StorageError } from './errors.js';
import type { Kind } from './files.js';
import { SCHEMA_VERSION } from './schema-version.js';

/**
 * One sequential schema step. `migrate` runs inside the step's own `BEGIN IMMEDIATE`, together with
 * the `user_version` bump and `verify`; it must not await, start processes or touch other files.
 * A step that fails leaves that database at its previous version.
 */
export interface SchemaStep {
  /** Version this step produces; it runs only on a database at `to - 1`. */
  to: number;
  migrate: Record<Kind, (db: DatabaseSync) => void>;
  /** Checks the database at `to` (and every later version); throws to refuse it. */
  verify?: Partial<Record<Kind, (db: DatabaseSync) => void>>;
}

export interface SchemaPlan {
  target: number;
  steps: readonly SchemaStep[];
}

/** v1 is created directly; later versions are reached only through these steps. */
export const SCHEMA_PLAN: SchemaPlan = {
  target: SCHEMA_VERSION,
  steps: [{
    to: 2,
    migrate: {
      'app-state': () => {}, // Device records use the existing CAS documents.
      runtime(db) {
        db.exec(`
          ALTER TABLE workstream_agents ADD COLUMN remote_device_id TEXT CHECK(length(remote_device_id)>0);
          ALTER TABLE workstream_agents ADD COLUMN remote_origin TEXT CHECK(remote_origin IS NULL OR remote_device_id IS NOT NULL);
          ALTER TABLE workstream_agents ADD COLUMN remote_task_id TEXT CHECK(remote_task_id IS NULL OR remote_device_id IS NOT NULL);
          ALTER TABLE workstream_agents ADD COLUMN remote_attempt_id TEXT CHECK(remote_attempt_id IS NULL OR remote_task_id IS NOT NULL);
          ALTER TABLE workstream_agents ADD COLUMN remote_permission_revoked INTEGER NOT NULL DEFAULT 0 CHECK(remote_permission_revoked IN (0,1));
          ALTER TABLE workstream_agents ADD COLUMN remote_receipt_keys TEXT CHECK(remote_receipt_keys IS NULL OR
            (json_valid(remote_receipt_keys) AND json_type(remote_receipt_keys)='array'));
        `);
      },
    },
    verify: {
      runtime(db) {
        db.prepare(`SELECT remote_device_id,remote_origin,remote_task_id,remote_attempt_id,
          remote_permission_revoked,remote_receipt_keys FROM workstream_agents LIMIT 0`).all();
      },
    },
  }],
};

export function checkPlan(plan: SchemaPlan) {
  const ok = Number.isSafeInteger(plan.target) && plan.target >= 1 && plan.steps.length === plan.target - 1
    && plan.steps.every((step, index) => step.to === index + 2 && typeof step.migrate?.['app-state'] === 'function'
      && typeof step.migrate?.runtime === 'function');
  if (!ok) throw new StorageError('INTERNAL', 'Schema steps must run 2..target in order');
  return plan;
}

/** Step-specific checks for a database at `version`. */
export function verifySteps(db: DatabaseSync, kind: Kind, plan: SchemaPlan, version: number) {
  for (const step of plan.steps) if (step.to <= version) step.verify?.[kind]?.(db);
}

/** A database at `step.to - 1` moves to `step.to`, or stays where it was. */
export function runStep(db: DatabaseSync, kind: Kind, step: SchemaStep, check: (db: DatabaseSync) => void) {
  step.migrate[kind](db);
  db.exec(`PRAGMA user_version=${step.to}`);
  check(db);
}
