import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js'

/** A confirmed entry nobody has used for this long is offered to the person for cleanup. */
export const IDLE_AFTER_MS = 60 * 24 * 60 * 60 * 1000
const MAX_ROWS = 4096
const row = z.strictObject({
  shown: z.int().nonnegative(), read: z.int().nonnegative(), quoted: z.int().nonnegative(), lastAt: z.int().nonnegative(),
  /** Times the person said the entry had nothing to do with the turn that carried it. */
  dismissed: z.int().nonnegative().default(0),
})
const file = z.strictObject({ version: z.literal(1), entries: z.record(z.uuid(), row) })
export type UsageRow = z.infer<typeof row>
export type UsageKind = 'shown' | 'read' | 'quoted' | 'dismissed'

/**
 * How often each entry reached a model: opaque IDs, counters and a timestamp, never stored text.
 * A sidecar beside the snapshot, so use never creates an entry revision or touches its backups.
 * It only orders equally relevant entries and tells the person what has gone unused; losing it
 * loses nothing the person confirmed.
 */
export class BrainUsage {
  private readonly projects = new Map<string, Map<string, UsageRow>>()
  private readonly dirty = new Set<string>()
  private timer: NodeJS.Timeout | undefined

  constructor(private readonly root: string, private readonly now: () => number = Date.now,
    private readonly delayMs = 2000) {}

  private path(projectId: string) { return join(this.root, projectId, 'usage.json') }

  private rows(projectId: string) {
    let rows = this.projects.get(projectId)
    if (!rows) {
      rows = new Map()
      try {
        const parsed = file.safeParse(JSON.parse(readFileSync(this.path(projectId), 'utf8')))
        if (parsed.success) rows = new Map(Object.entries(parsed.data.entries))
      } catch { /* Missing or damaged counters start again from zero. */ }
      this.projects.set(projectId, rows)
    }
    return rows
  }

  get(projectId: string, id: string): UsageRow | undefined {
    return z.uuid().safeParse(projectId).success ? this.rows(projectId).get(id) : undefined
  }

  /** Orders equally relevant entries: ones a model chose to read rank above ones only shown. */
  weight(projectId: string, id: string) {
    const used = this.get(projectId, id)
    // The person's "not relevant" outweighs having been shown, never what a model chose to read or the person quoted.
    return used ? used.read * 4 + used.quoted * 4 + Math.min(used.shown, 3) - used.dismissed * 3 : 0
  }

  /** True for an entry confirmed long ago that no model has been given since. */
  idle(projectId: string, id: string, confirmedAt: number) {
    const since = Math.max(confirmedAt, this.get(projectId, id)?.lastAt ?? 0)
    return this.now() - since >= IDLE_AFTER_MS
  }

  record(projectId: string, ids: readonly string[], kind: UsageKind) {
    if (!ids.length || !z.uuid().safeParse(projectId).success) return
    const rows = this.rows(projectId)
    const lastAt = this.now()
    for (const id of new Set(ids)) {
      if (!z.uuid().safeParse(id).success) continue
      const used = rows.get(id) ?? { shown: 0, read: 0, quoted: 0, dismissed: 0, lastAt }
      rows.delete(id)
      // Being waved away is not use: it leaves the idle clock alone.
      rows.set(id, { ...used, [kind]: used[kind] + 1, lastAt: kind === 'dismissed' ? used.lastAt : lastAt })
      if (rows.size > MAX_ROWS) rows.delete(rows.keys().next().value!)
    }
    this.schedule(projectId)
  }

  /** Drops counters of entries that no longer exist, e.g. after a purge. */
  prune(projectId: string, live: ReadonlySet<string>) {
    const rows = this.projects.get(projectId) ?? (existsSync(this.path(projectId)) ? this.rows(projectId) : undefined)
    if (!rows) return
    let changed = false
    for (const id of rows.keys()) if (!live.has(id)) changed = rows.delete(id) || changed
    if (changed) this.schedule(projectId)
  }

  private schedule(projectId: string) {
    this.dirty.add(projectId)
    if (this.delayMs <= 0) return this.flush()
    this.timer ??= setTimeout(() => this.flush(), this.delayMs)
    this.timer.unref?.()
  }

  flush() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    for (const projectId of this.dirty) {
      this.dirty.delete(projectId)
      const target = this.path(projectId)
      // Counters never create a project directory: without a snapshot there is nothing to count.
      if (!existsSync(join(this.root, projectId, 'brain.json'))) continue
      try {
        const entries = Object.fromEntries(this.projects.get(projectId) ?? [])
        writeFileDurableSync(durableWriteTempPath(target), target, JSON.stringify({ version: 1, entries }), 0o600)
      } catch { /* Best effort: the next record retries. */ }
    }
  }
}
