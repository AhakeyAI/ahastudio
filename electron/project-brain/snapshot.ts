import { lstatSync } from 'node:fs'
import { VersionedSnapshotRepository } from '../persistence/versioned-snapshot-repository.js'

// Atomic replacement changes the file identity. Include timestamps for in-place changes.
export function fingerprint(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stat) return 'absent'
  if (!stat.isFile()) throw new Error('brain_snapshot_not_regular')
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

// A single host owns each file. Keep mutation, durability and publication in one synchronous turn.
export class BrainSnapshot<T extends { version: 1; revision: number }> {
  private readonly repo: VersionedSnapshotRepository<T>
  private state: T
  private writeFailed = false
  private externalLock = false

  private stamp: string
  constructor(private readonly file: string, empty: T, decode: (value: unknown, backup: boolean) => T) {
    this.state = empty
    this.repo = new VersionedSnapshotRepository<T>({
      version: 1, resolveFile: () => file, exportSnapshot: () => this.state,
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
