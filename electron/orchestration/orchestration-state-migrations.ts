import {
  migrateVersionedSnapshot,
  SnapshotMigrationError,
  type SnapshotMigration,
} from '../persistence/versioned-snapshot-repository.js';

export const ORCHESTRATION_STATE_VERSION = 1;

export type OrchestrationStateMigration = SnapshotMigration;

/** Keyed by source version: migrations[1] upgrades v1 to v2. */
export const ORCHESTRATION_STATE_MIGRATIONS: Readonly<Record<number, OrchestrationStateMigration>> = {};

export interface OrchestrationStateSchema {
  version: number;
  migrations: Readonly<Record<number, OrchestrationStateMigration>>;
}

export class OrchestrationStateMigrationError extends SnapshotMigrationError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'OrchestrationStateMigrationError';
  }
}

export function migrateOrchestrationState(
  parsed: Record<string, unknown>,
  schema: { currentVersion: number; migrations: Readonly<Record<number, OrchestrationStateMigration>> },
): Record<string, unknown> {
  try {
    return migrateVersionedSnapshot(parsed, schema, 'orchestration state');
  } catch (error) {
    if (error instanceof SnapshotMigrationError) {
      throw new OrchestrationStateMigrationError(error.message, error.cause);
    }
    throw error;
  }
}
