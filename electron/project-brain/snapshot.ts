import { closeSync, lstatSync, openSync, readSync } from 'node:fs'
import { VersionedSnapshotRepository, type SnapshotMigration } from '../persistence/versioned-snapshot-repository.js'

// Atomic replacement changes the file identity. Include timestamps for in-place changes.
export function fingerprint(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stat) return 'absent'
  if (!stat.isFile()) throw new Error('brain_snapshot_not_regular')
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

/**
 * The schema version the primary file declares, read from its first bytes (the writer always puts
 * `version` first). Undefined when the file is missing or does not start that way.
 */
export function storedVersion(file: string): number | undefined {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const head = Buffer.alloc(64)
    const read = readSync(fd, head, 0, head.length, 0)
    const match = /^\s*\{\s*"version"\s*:\s*(\d+)/.exec(head.subarray(0, read).toString('utf8'))
    return match ? Number(match[1]) : undefined
  } catch { return undefined }
  finally { if (fd !== undefined) closeSync(fd) }
}

export interface BrainSnapshotOptions<T> {
  /** Schema version this host reads and writes (default 1). Older files migrate on the first writable open. */
  version?: number
  migrations?: Readonly<Record<number, SnapshotMigration>>
  /** What goes to disk; defaults to the in-memory state. */
  encode?: (state: T) => unknown
}

// A single host owns each file. Keep mutation, durability and publication in one synchronous turn.
export class BrainSnapshot<T extends { version: number; revision: number }> {
  private readonly repo: VersionedSnapshotRepository<T>
  private state: T
  private writeFailed = false
  private externalLock = false

  private stamp: string
  constructor(private readonly file: string, empty: T, decode: (value: unknown, backup: boolean) => T,
    options: BrainSnapshotOptions<T> = {}) {
    this.state = empty
    const encode = options.encode
    this.repo = new VersionedSnapshotRepository<T>({
      version: options.version ?? 1, migrations: options.migrations, migrationLabel: 'brain',
      resolveFile: () => file, exportSnapshot: () => (encode ? encode(this.state) : this.state) as T,
      resetState: () => { this.state = empty }, logPrefix: '[brain]',
    })
    this.stamp = fingerprint(file)
    this.repo.load((data, mode) => {
      if (mode === 'readonly') return
      // Never log validation details containing a rejected candidate.
      try { this.state = decode(data, mode === 'backup') }
      catch { throw new Error('brain_snapshot_invalid') }
    })
    this.stamp = fingerprint(file)
    this.writeFailed = this.repo.getPersistenceHealth().status === 'write_failed'
  }

  get data(): Readonly<T> { return this.state }
  /** A recovery candidate's version when it is newer than the schema used for this open. */
  get newerVersion() {
    const health = this.repo.getPersistenceHealth()
    return health.readOnlyReason === 'newer_snapshot' ? health.snapshotVersion : undefined
  }
  get readOnly() {
    if (this.externalLock || this.repo.isReadOnly()) return true
    try { this.externalLock = fingerprint(this.file) !== this.stamp }
    catch { this.externalLock = true }
    return this.externalLock
  }
  get locked() {
    return this.writeFailed || this.readOnly
  }

  write(next: T, options?: { allowRetry?: boolean }) {
    if (this.readOnly || (this.writeFailed && !options?.allowRetry)) throw new Error('brain_read_only')
    if (next.revision !== this.state.revision + 1) throw new Error('brain_stale')
    const previous = this.state
    this.state = next
    try {
      this.repo.flushSync()
      this.stamp = fingerprint(this.file)
      this.writeFailed = false
    }
    catch (error) {
      this.state = previous
      this.writeFailed = true
      throw error
    }
  }
}
