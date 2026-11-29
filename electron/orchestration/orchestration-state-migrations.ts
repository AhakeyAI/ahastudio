export const ORCHESTRATION_STATE_VERSION = 1;

export type OrchestrationStateMigration = (state: Record<string, unknown>) => Record<string, unknown>;

/** Keyed by source version: migrations[1] upgrades v1 to v2. */
export const ORCHESTRATION_STATE_MIGRATIONS: Readonly<Record<number, OrchestrationStateMigration>> = {};

export interface OrchestrationStateSchema {
  version: number;
  migrations: Readonly<Record<number, OrchestrationStateMigration>>;
}

export class OrchestrationStateMigrationError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'OrchestrationStateMigrationError';
  }
}

export function migrateOrchestrationState(
  parsed: Record<string, unknown>,
  schema: { currentVersion: number; migrations: Readonly<Record<number, OrchestrationStateMigration>> },
): Record<string, unknown> {
  const sourceVersion = parsed.version;
  if (!Number.isSafeInteger(sourceVersion) || (sourceVersion as number) <= 0) {
    throw new OrchestrationStateMigrationError('Snapshot version must be a positive safe integer');
  }
  if ((sourceVersion as number) > schema.currentVersion) {
    throw new OrchestrationStateMigrationError(`Snapshot version ${sourceVersion} is newer than supported version ${schema.currentVersion}`);
  }
  let current = JSON.parse(JSON.stringify(parsed)) as Record<string, unknown>;
  for (let version = sourceVersion as number; version < schema.currentVersion; version += 1) {
    const step = schema.migrations[version];
    if (!step) {
      throw new OrchestrationStateMigrationError(`Missing orchestration state migration for version ${version}`);
    }
    try {
      current = step(current);
    } catch (error) {
      throw new OrchestrationStateMigrationError(`Orchestration state migration ${version} -> ${version + 1} failed`, error);
    }
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      throw new OrchestrationStateMigrationError(`Orchestration state migration ${version} -> ${version + 1} did not return an object`);
    }
    current.version = version + 1;
  }
  return current;
}
