import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { AtomicSnapshotWriter } from './atomic-snapshot-writer.js';
import { durableWriteTempPath, writeFileDurableSync } from './durable-file-write.js';

export type SnapshotMigration = (state: Record<string, unknown>) => Record<string, unknown>;

export class SnapshotMigrationError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'SnapshotMigrationError';
  }
}

export class SnapshotReadOnlyError extends Error {
  readonly code = 'state_read_only' as const;

  constructor(
    message: string,
    readonly details?: {
      reason?: SnapshotReadOnlyReason;
      snapshotVersion?: number;
      supportedVersion: number;
    },
  ) {
    super(message);
    this.name = 'SnapshotReadOnlyError';
  }
}

export type SnapshotHydrationMode = 'normal' | 'backup' | 'readonly';
export type SnapshotReadOnlyReason = 'newer_snapshot' | 'migration_failed' | 'state_unreadable';
export type SnapshotPersistenceStatus =
  | 'ok'
  | 'recovered_from_backup'
  | 'write_failed'
  | 'read_only'
  | 'state_unreadable';

export interface SnapshotPersistenceHealth {
  status: SnapshotPersistenceStatus;
  detail: string | null;
  readOnlyReason?: SnapshotReadOnlyReason;
  snapshotVersion?: number;
  /** Read-only mode only: false when the snapshot could not even be hydrated for viewing. */
  historyAvailable?: boolean;
  /** True when the caller loaded view-only because an owning store is read-only (`load(..., { readOnly })`). */
  parentReadOnly?: boolean;
  supportedVersion: number;
  since: string | null;
}

export type SnapshotPersistenceTestPoint =
  | 'persist'
  | 'flushDurable:before'
  | 'flushDurable:after'
  | 'flushSync:before';

/** The crash harness can fence queued writes and await only their cancellation, not flush them. */
export type SnapshotPersistenceTestHook = (
  point: SnapshotPersistenceTestPoint,
  abandonPendingWrites: () => Promise<void>,
) => void;

export function migrateVersionedSnapshot(
  parsed: Record<string, unknown>,
  schema: { currentVersion: number; migrations: Readonly<Record<number, SnapshotMigration>> },
  label = 'snapshot',
): Record<string, unknown> {
  const sourceVersion = parsed.version;
  if (!Number.isSafeInteger(sourceVersion) || (sourceVersion as number) <= 0) {
    throw new SnapshotMigrationError('Snapshot version must be a positive safe integer');
  }
  if ((sourceVersion as number) > schema.currentVersion) {
    throw new SnapshotMigrationError(
      `Snapshot version ${sourceVersion} is newer than supported version ${schema.currentVersion}`,
    );
  }
  let current = JSON.parse(JSON.stringify(parsed)) as Record<string, unknown>;
  for (let version = sourceVersion as number; version < schema.currentVersion; version += 1) {
    const step = schema.migrations[version];
    if (!step) {
      throw new SnapshotMigrationError(`Missing ${label} migration for version ${version}`);
    }
    try {
      current = step(current);
    } catch (error) {
      throw new SnapshotMigrationError(`${label} migration ${version} -> ${version + 1} failed`, error);
    }
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      throw new SnapshotMigrationError(
        `${label} migration ${version} -> ${version + 1} did not return an object`,
      );
    }
    current.version = version + 1;
  }
  return current;
}

export interface VersionedSnapshotRepositoryOptions<TPersisted extends { version: number }> {
  resolveFile?: () => string;
  version: number;
  migrations?: Readonly<Record<number, SnapshotMigration>>;
  exportSnapshot: () => TPersisted;
  resetState: () => void;
  /** Directory name next to the snapshot file for retained generational backups (default: `<stem>-backups`). */
  backupDirName?: string;
  /** Filename prefix for retained generational backups (default: `<stem>-`). */
  backupFilePrefix?: string;
  /** Maximum retained generational backups (default: 5). */
  maxGenerationalBackups?: number;
  /** Log prefix for warnings/errors (default: `[snapshot]`). */
  logPrefix?: string;
  /** Human label used in migration error messages (default: `snapshot`). */
  migrationLabel?: string;
  /** Message recorded when primary and all backups are unreadable. */
  unreadableMessage?: string;
  /** Optional custom error factory when `flushDurable` is called in read-only mode. */
  createReadOnlyError?: (info: {
    reason?: SnapshotReadOnlyReason;
    snapshotVersion?: number;
    supportedVersion: number;
  }) => Error;
  persistenceTestHook?: SnapshotPersistenceTestHook;
}

function isThenable(value: unknown): boolean {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function snapshotStem(filePath: string): string {
  return basename(filePath).replace(/\.json$/i, '') || 'state';
}

/**
 * Crash-safe, schema-versioned JSON snapshot repository built on `AtomicSnapshotWriter`.
 * Provides coalesced async writes, synchronous `runMutation` batching, explicit `flushDurable`
 * durability barriers, `.bak` + generational backup fallback, unreadable primary quarantine,
 * pre-migration archival copies, and newer-version read-only degradation.
 */
export class VersionedSnapshotRepository<TPersisted extends { version: number }> {
  private writer: AtomicSnapshotWriter | null = null;
  private mutationDepth = 0;
  private persistRequested = false;
  private observedWrite: Promise<void> | null = null;
  private writeFailed = false;
  private writeFailureDetail: string | null = null;
  private readOnly = false;
  private readOnlyReason: SnapshotReadOnlyReason | undefined;
  private readOnlyHistoryAvailable = false;
  private parentReadOnly = false;
  private snapshotVersion: number | undefined;
  private loadStatus: 'ok' | 'recovered_from_backup' | 'state_unreadable' = 'ok';
  private loadDetail: string | null = null;
  private readonly schemaVersion: number;
  private readonly migrations: Readonly<Record<number, SnapshotMigration>>;
  private readonly maxGenerationalBackups: number;
  private readonly logPrefix: string;
  private readonly migrationLabel: string;
  private readonly unreadableMessage: string;
  private readonly healthListeners = new Set<(health: SnapshotPersistenceHealth) => void>();
  private health: SnapshotPersistenceHealth;

  constructor(private readonly options: VersionedSnapshotRepositoryOptions<TPersisted>) {
    this.schemaVersion = options.version;
    this.migrations = options.migrations ?? {};
    this.maxGenerationalBackups = Math.max(1, Math.floor(options.maxGenerationalBackups ?? 5));
    this.logPrefix = options.logPrefix ?? '[snapshot]';
    this.migrationLabel = options.migrationLabel ?? 'snapshot';
    this.unreadableMessage =
      options.unreadableMessage ?? 'Snapshot and its backups are unreadable; original files preserved';
    this.health = {
      status: 'ok',
      detail: null,
      supportedVersion: this.schemaVersion,
      since: null,
    };
  }

  private getWriter(): AtomicSnapshotWriter | null {
    if (!this.options.resolveFile || this.readOnly) return null;
    if (!this.writer) {
      this.writer = new AtomicSnapshotWriter(this.options.resolveFile, {
        skipUnchanged: true,
        backupSuffix: '.bak',
      });
    }
    return this.writer;
  }

  private readonly serialize = (): string =>
    JSON.stringify({
      ...this.options.exportSnapshot(),
      version: this.schemaVersion,
    });

  isReadOnly(): boolean {
    return this.readOnly;
  }

  getPersistenceHealth(): SnapshotPersistenceHealth {
    return { ...this.health };
  }

  onPersistenceHealthChange(listener: (health: SnapshotPersistenceHealth) => void): () => void {
    this.healthListeners.add(listener);
    return () => this.healthListeners.delete(listener);
  }

  private healthStatus(): SnapshotPersistenceStatus {
    if (this.readOnly) return 'read_only';
    if (this.writeFailed) return 'write_failed';
    return this.loadStatus;
  }

  private healthDetail(): string | null {
    if (this.readOnly) return this.loadDetail;
    if (this.writeFailed) return this.writeFailureDetail;
    return this.loadDetail;
  }

  private updateHealth(): void {
    const status = this.healthStatus();
    const detail = this.healthDetail();
    const historyAvailable = this.readOnly ? this.readOnlyHistoryAvailable : undefined;
    const unchanged =
      this.health.status === status &&
      this.health.detail === detail &&
      this.health.readOnlyReason === this.readOnlyReason &&
      this.health.snapshotVersion === this.snapshotVersion &&
      this.health.supportedVersion === this.schemaVersion &&
      this.health.historyAvailable === historyAvailable &&
      this.health.parentReadOnly === (this.parentReadOnly || undefined);
    if (unchanged) return;
    this.health = {
      status,
      detail,
      ...(this.readOnlyReason ? { readOnlyReason: this.readOnlyReason } : {}),
      ...(this.snapshotVersion !== undefined ? { snapshotVersion: this.snapshotVersion } : {}),
      ...(historyAvailable !== undefined ? { historyAvailable } : {}),
      ...(this.parentReadOnly ? { parentReadOnly: true } : {}),
      supportedVersion: this.schemaVersion,
      since: this.health.status === status ? this.health.since : new Date().toISOString(),
    };
    for (const listener of this.healthListeners) {
      try {
        listener(this.getPersistenceHealth());
      } catch (error) {
        console.warn(`${this.logPrefix} persistence health listener failed:`, error);
      }
    }
  }

  private setLoadNotice(
    status: 'ok' | 'recovered_from_backup' | 'state_unreadable',
    detail: string | null,
  ): void {
    this.loadStatus = status;
    this.loadDetail = detail;
    this.updateHealth();
  }

  private setWriteFailure(error: unknown): void {
    this.writeFailed = true;
    this.writeFailureDetail = error instanceof Error ? error.message : String(error);
    this.updateHealth();
  }

  private clearWriteFailure(): void {
    if (!this.writeFailed) return;
    this.writeFailed = false;
    this.writeFailureDetail = null;
    this.updateHealth();
  }

  private enterReadOnly(
    reason: SnapshotReadOnlyReason | undefined,
    detail: string,
    snapshotVersion?: number,
  ): void {
    this.readOnly = true;
    this.readOnlyReason = reason;
    this.snapshotVersion = snapshotVersion;
    this.loadDetail = detail;
    // migration_failed never hydrates anything; newer_snapshot flips this true once hydration succeeds.
    this.readOnlyHistoryAvailable = false;
    this.options.resetState();
    this.writer?.close();
    this.writer = null;
    this.updateHealth();
  }

  private setReadOnlyHistoryAvailable(available: boolean, extraDetail?: string): void {
    this.readOnlyHistoryAvailable = available;
    if (extraDetail) this.loadDetail = `${this.loadDetail ?? ''}; ${extraDetail}`;
    this.updateHealth();
  }

  private firePersistenceTestHook(point: SnapshotPersistenceTestPoint): void {
    this.options.persistenceTestHook?.(point, () => {
      this.writer?.close();
      return this.writer?.waitForPendingWrite() ?? Promise.resolve();
    });
  }

  persist(): void {
    if (this.readOnly) return;
    const writer = this.getWriter();
    if (!writer) return;
    if (this.mutationDepth > 0) {
      this.persistRequested = true;
      return;
    }
    if (this.options.persistenceTestHook) this.firePersistenceTestHook('persist');
    const pending = writer.write(this.serialize);
    if (pending === this.observedWrite) return;
    this.observedWrite = pending;
    pending.then(
      () => this.clearWriteFailure(),
      (error) => {
        this.setWriteFailure(error);
        console.error(`${this.logPrefix} failed to persist state:`, error);
      },
    );
  }

  /** Runs a synchronous multi-entity change and schedules one write at the outermost exit; no rollback on throw. */
  runMutation<T>(fn: () => T): T {
    this.mutationDepth += 1;
    let result: T;
    try {
      result = fn();
    } finally {
      this.mutationDepth -= 1;
      if (this.mutationDepth === 0 && this.persistRequested) {
        this.persistRequested = false;
        this.persist();
      }
    }
    if (isThenable(result)) {
      throw new Error('runMutation callbacks must be synchronous');
    }
    return result;
  }

  /** Resolves once every committed change is on disk; a failed async write is retried synchronously and its error rethrown. */
  async flushDurable(): Promise<void> {
    if (this.readOnly) {
      const info = {
        reason: this.readOnlyReason,
        snapshotVersion: this.snapshotVersion,
        supportedVersion: this.schemaVersion,
      };
      if (this.options.createReadOnlyError) {
        throw this.options.createReadOnlyError(info);
      }
      throw new SnapshotReadOnlyError(
        'Persisted state is read-only; changes cannot be made durable.',
        info,
      );
    }
    if (this.mutationDepth > 0) {
      throw new Error('flushDurable cannot run inside runMutation');
    }
    const writer = this.getWriter();
    if (!writer) return;
    if (this.options.persistenceTestHook) this.firePersistenceTestHook('flushDurable:before');
    try {
      await writer.waitForPendingWrite();
    } catch (error) {
      this.setWriteFailure(error);
    }
    if (this.writeFailed) this.flushSync();
    if (this.options.persistenceTestHook) this.firePersistenceTestHook('flushDurable:after');
  }

  flushSync(): void {
    if (this.readOnly) return;
    const writer = this.getWriter();
    if (!writer) return;
    if (this.options.persistenceTestHook) this.firePersistenceTestHook('flushSync:before');
    try {
      writer.writeSync(this.serialize);
      this.clearWriteFailure();
    } catch (error) {
      this.setWriteFailure(error);
      throw error;
    }
  }

  close(): void {
    this.flushSync();
    this.writer?.close();
  }

  /**
   * Stops every later write without flushing, for a snapshot whose folder is about to be deleted:
   * a pending async write is awaited so it cannot recreate the folder after removal.
   */
  async discard(): Promise<void> {
    this.readOnly = true;
    const writer = this.writer;
    writer?.close();
    await writer?.waitForPendingWrite().catch(() => undefined);
  }

  /** Loads the primary snapshot, falling back to the backup and retained generations newest-first. */
  load(hydrate: (parsed: Partial<TPersisted>, mode: SnapshotHydrationMode) => void, options: { readOnly?: boolean } = {}): string | null {
    const filePath = this.options.resolveFile?.();
    if (!filePath) {
      return null;
    }

    if (options.readOnly) {
      // View-only load: never quarantine, migrate in place or rotate backups. A newer snapshot
      // below still reports `newer_snapshot` as its reason.
      this.parentReadOnly = true;
      this.enterReadOnly(undefined, 'Parent store is read-only; snapshot opened view-only');
    }
    let foundSnapshot = false;
    for (const candidate of [filePath, `${filePath}.bak`, ...this.listGenerationalBackupCandidates(filePath)]) {
      let raw: string;
      try {
        raw = readFileSync(candidate, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        foundSnapshot = true;
        console.warn(`${this.logPrefix} failed to read ${candidate}:`, error);
        continue;
      }
      foundSnapshot = true;
      if (!raw.trim()) {
        continue;
      }
      let parsed: Partial<TPersisted>;
      try {
        parsed = JSON.parse(raw) as Partial<TPersisted>;
      } catch (error) {
        console.warn(`${this.logPrefix} failed to parse ${candidate}:`, error);
        continue;
      }
      const version = parsed?.version;
      if (!Number.isSafeInteger(version) || (version as number) <= 0) {
        console.warn(`${this.logPrefix} unsupported snapshot version in ${candidate}`);
        continue;
      }
      const snapshotVersion = version as number;
      const mode: SnapshotHydrationMode = candidate === filePath ? 'normal' : 'backup';

      if (snapshotVersion > this.schemaVersion) {
        this.enterReadOnly(
          'newer_snapshot',
          `Snapshot ${candidate} has version ${snapshotVersion}; supported version is ${this.schemaVersion}`,
          snapshotVersion,
        );
        try {
          hydrate(parsed, 'readonly');
          this.setReadOnlyHistoryAvailable(true);
        } catch (error) {
          this.options.resetState();
          console.warn(`${this.logPrefix} failed to hydrate newer snapshot ${candidate} read-only:`, error);
          this.setReadOnlyHistoryAvailable(
            false,
            `History could not be read: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return null;
      }

      if (options.readOnly) {
        try {
          const view = snapshotVersion === this.schemaVersion ? parsed : migrateVersionedSnapshot(
            parsed as Record<string, unknown>, { currentVersion: this.schemaVersion, migrations: this.migrations }, this.migrationLabel,
          ) as Partial<TPersisted>;
          hydrate(view, 'readonly');
          this.setReadOnlyHistoryAvailable(true);
          return null;
        } catch {
          this.options.resetState();
          continue;
        }
      }
      if (snapshotVersion < this.schemaVersion) {
        if (!this.copyVersionedSnapshot(filePath, snapshotVersion, raw)) {
          this.enterReadOnly(
            'migration_failed',
            `Failed to preserve version ${snapshotVersion} snapshot before migration`,
            snapshotVersion,
          );
          return null;
        }
        let migrated: Record<string, unknown>;
        try {
          migrated = migrateVersionedSnapshot(
            parsed as Record<string, unknown>,
            { currentVersion: this.schemaVersion, migrations: this.migrations },
            this.migrationLabel,
          );
        } catch (error) {
          this.enterReadOnly(
            'migration_failed',
            error instanceof Error ? error.message : String(error),
            snapshotVersion,
          );
          return null;
        }
        try {
          hydrate(migrated as Partial<TPersisted>, mode);
        } catch (error) {
          this.enterReadOnly(
            'migration_failed',
            error instanceof Error ? error.message : String(error),
            snapshotVersion,
          );
          return null;
        }
        let recovery: string | null = null;
        if (candidate !== filePath) {
          const quarantined = this.quarantineUnreadablePrimary(filePath);
          recovery =
            `Primary snapshot unreadable; recovered from ${candidate}` +
            (quarantined ? `; primary quarantined to ${quarantined}` : '');
          console.warn(`${this.logPrefix} ${recovery}`);
        }
        this.saveGenerationalBackup(filePath, raw);
        this.getWriter()?.primeCommittedContent(null);
        try {
          this.flushSync();
        } catch (error) {
          console.warn(`${this.logPrefix} failed to write migrated snapshot:`, error);
        }
        if (recovery) {
          this.setLoadNotice('recovered_from_backup', recovery);
        }
        return recovery;
      }

      try {
        hydrate(parsed, mode);
      } catch (error) {
        this.options.resetState();
        console.warn(`${this.logPrefix} failed to hydrate ${candidate}:`, error);
        continue;
      }
      this.getWriter()?.primeCommittedContent(raw);
      if (candidate === filePath) {
        this.saveGenerationalBackup(filePath, raw);
        return null;
      }
      const quarantined = this.quarantineUnreadablePrimary(filePath);
      const recovery =
        `Primary snapshot unreadable; recovered from ${candidate}` +
        (quarantined ? `; primary quarantined to ${quarantined}` : '');
      console.warn(`${this.logPrefix} ${recovery}`);
      this.getWriter()?.primeCommittedContent(null);
      try {
        this.flushSync();
      } catch (error) {
        console.warn(`${this.logPrefix} failed to republish recovered snapshot:`, error);
      }
      this.setLoadNotice('recovered_from_backup', recovery);
      this.saveGenerationalBackup(filePath, raw);
      return recovery;
    }

    if (foundSnapshot) {
      this.enterReadOnly('state_unreadable', this.unreadableMessage);
      return this.unreadableMessage;
    }
    return null;
  }

  private backupMeta(filePath: string): { dir: string; prefix: string; pattern: RegExp } {
    const stem = snapshotStem(filePath);
    const dirName = this.options.backupDirName ?? `${stem}-backups`;
    const prefix = this.options.backupFilePrefix ?? `${stem}-`;
    return {
      dir: join(dirname(filePath), dirName),
      prefix,
      pattern: new RegExp(`^${escapeRegExp(prefix)}.+\\.json$`),
    };
  }

  private copyVersionedSnapshot(filePath: string, version: number, raw: string): boolean {
    try {
      const dir = dirname(filePath);
      const stem = snapshotStem(filePath);
      let target = join(dir, `${stem}.v${version}.json`);
      if (existsSync(target)) {
        target = join(dir, `${stem}.v${version}-${Date.now()}.json`);
      }
      writeFileDurableSync(durableWriteTempPath(target), target, raw);
      return true;
    } catch (error) {
      console.warn(`${this.logPrefix} failed to preserve pre-migration snapshot:`, error);
      return false;
    }
  }

  /** Retained generations newest-first; sortable timestamped names make lexicographic order chronological. */
  private listGenerationalBackupCandidates(filePath: string): string[] {
    try {
      const { dir, pattern } = this.backupMeta(filePath);
      return readdirSync(dir)
        .filter((name) => pattern.test(name))
        .sort()
        .reverse()
        .map((name) => join(dir, name));
    } catch {
      return [];
    }
  }

  private saveGenerationalBackup(filePath: string, raw: string): void {
    try {
      const { dir, prefix, pattern } = this.backupMeta(filePath);
      mkdirSync(dir, { recursive: true });
      const names = readdirSync(dir)
        .filter((name) => pattern.test(name))
        .sort();
      if (names.length > 0) {
        const newest = join(dir, names[names.length - 1]!);
        try {
          if (readFileSync(newest, 'utf8') === raw) return;
        } catch {
          // An unreadable newest backup does not block preserving this load.
        }
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let sequence = 1;
      const stampPrefix = `${prefix}${stamp}-`;
      for (const existing of names) {
        if (!existing.startsWith(stampPrefix) || !existing.endsWith('.json')) continue;
        const suffix = Number.parseInt(existing.slice(stampPrefix.length, -'.json'.length), 10);
        if (Number.isSafeInteger(suffix)) sequence = Math.max(sequence, suffix + 1);
      }
      let name = `${stampPrefix}${String(sequence).padStart(4, '0')}.json`;
      while (existsSync(join(dir, name))) {
        sequence += 1;
        name = `${stampPrefix}${String(sequence).padStart(4, '0')}.json`;
      }
      writeFileSync(join(dir, name), raw, 'utf8');
      const all = readdirSync(dir)
        .filter((entry) => pattern.test(entry))
        .sort();
      for (const old of all.slice(0, Math.max(0, all.length - this.maxGenerationalBackups))) {
        try {
          unlinkSync(join(dir, old));
        } catch (error) {
          console.warn(`${this.logPrefix} failed to prune old state backup:`, error);
        }
      }
    } catch (error) {
      console.warn(`${this.logPrefix} failed to save generational state backup:`, error);
    }
  }

  private quarantineUnreadablePrimary(filePath: string): string | null {
    if (!existsSync(filePath)) {
      return null;
    }
    try {
      const target = `${filePath}.corrupt-${Date.now()}`;
      renameSync(filePath, target);
      return target;
    } catch (error) {
      console.warn(`${this.logPrefix} failed to quarantine unreadable snapshot:`, error);
      return null;
    }
  }
}
