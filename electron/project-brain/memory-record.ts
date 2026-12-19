// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-memory-record.ts — MIT. See THIRD_PARTY_NOTICES.md.
// MEMORY.md as the host last recorded it, per memory key (a project, or the person's layer). A
// conversation's turn end puts back what a write lost against it; a change through here (panel,
// MemoryForget, Undo, tidy-up) is the one way a fact leaves it. Every change runs as one step on
// the key's queue, and lands as one history row.
import {
  applyMemoryChange,
  dropMemoryFact,
  isEmptyMemoryChange,
  memoryChange,
  memoryFactKeys,
  memoryLineKey,
  mergeMemoryChanges,
  NO_MEMORY_CHANGE,
  tagMemoryChanges,
  type MemoryChange,
  type MemoryLine,
} from './memory-lines.js'
import type { MemoryFilesystem } from './memory-fs.js'
import { NO_MEMORY_HISTORY, type MemoryAuthor, type MemoryHistory, type SalvageWrite } from './memory-history.js'

const REWRITE_ATTEMPTS = 3
/** Lines a key's removals are remembered for; the oldest goes first. */
const REMOVALS_KEPT = 256

/** Null text: not known yet, so a turn end takes everything in the file as new. `version` counts
 *  the record's changes; `writers` the last one each conversation made ('' for any other writer);
 *  `removedAt` the version each line was last taken out by a change. */
type Recorded = {
  text: string | null
  settled: Promise<unknown>
  version: number
  writers: Map<string, number>
  removedAt: Map<string, number>
}

const unknownRecord = (text: string | null): Recorded => ({
  text, settled: Promise.resolve(), version: 0, writers: new Map(), removedAt: new Map(),
})

const removalKey = (line: string): string => line.replace(/\s+/g, ' ').trim()

function commit(entry: Recorded, text: string | null, writer: string): void {
  entry.text = text
  entry.version += 1
  entry.writers.set(writer, entry.version)
}

function noteRemoved({ removedAt, version }: Recorded, lines: readonly MemoryLine[]): void {
  for (const { line } of lines) {
    const key = removalKey(line)
    removedAt.delete(key)
    removedAt.set(key, version)
  }
  for (const key of removedAt.keys()) {
    if (removedAt.size <= REMOVALS_KEPT) break
    removedAt.delete(key)
  }
}

export class MemoryUndoRefused extends Error {
  constructor() { super('memory_undo_refused') }
}

export type MemoryRecord = ReturnType<typeof createMemoryRecord>

export function createMemoryRecord(
  fs: Pick<MemoryFilesystem, 'readText' | 'replaceText' | 'writeText'>,
  history: MemoryHistory = NO_MEMORY_HISTORY,
) {
  const keys = new Map<string, Recorded>()
  const entryOf = (key: string): Recorded => {
    let entry = keys.get(key)
    if (!entry) { entry = unknownRecord(null); keys.set(key, entry) }
    return entry
  }

  /** Runs `step` after the key's earlier steps; what it returns is recorded, undefined keeps the
   *  record, as written by conversation `by`. Rejects with the step's error, recording nothing. */
  const after = async (key: string, step: (text: string | null) => Promise<string | null | undefined>, by?: string): Promise<void> => {
    const recorded = entryOf(key)
    const run = recorded.settled.then(async () => {
      const text = await step(recorded.text)
      if (text !== undefined && text !== recorded.text) commit(recorded, text, by ?? '')
    })
    recorded.settled = run.catch(() => {})
    await run
  }

  const noted = (key: string, by: MemoryAuthor, made: MemoryChange) => history.append(key, by, made)

  /**
   * Makes the change `make` asks for on the file (`path`) as it is now and on the record, as one
   * step and one history row; what the file and the record took. A missing file starts empty and is
   * created only while still missing. Throws when the file can't be read, every guarded write lost,
   * `make` throws, or `beforeWrite` (given what the file will lose and gain) throws: the file is then
   * unchanged.
   */
  const change = async (
    key: string,
    path: string,
    by: MemoryAuthor,
    make: (file: string, record: string | null) => MemoryChange | Promise<MemoryChange>,
    beforeWrite?: (made: MemoryChange) => Promise<void | SalvageWrite>,
    signal?: AbortSignal,
  ): Promise<MemoryChange> => {
    signal?.throwIfAborted()
    let made = NO_MEMORY_CHANGE
    const writer = by.kind === 'agent' ? by.sessionId : undefined
    const owner = entryOf(key)
    await after(key, async text => {
      let unreadable = false
      for (let attempt = 0; attempt < REWRITE_ATTEMPTS; attempt += 1) {
        signal?.throwIfAborted()
        const current = await fs.readText(path)
        signal?.throwIfAborted()
        const base = current ?? ''
        const asked = await make(base, text)
        signal?.throwIfAborted()
        const next = applyMemoryChange(base, asked)
        const recorded = text === null ? next : applyMemoryChange(text, asked)
        unreadable = current === null
        const fromFile = memoryChange(base, next)
        const salvage = await beforeWrite?.(fromFile) || undefined
        signal?.throwIfAborted()
        const fromRecord = text === null ? NO_MEMORY_CHANGE : memoryChange(text, recorded)
        const receipt = mergeMemoryChanges(fromFile, fromRecord)
        const publish = history.publish && next !== base ? history.publish : null
        let wrote: boolean
        if (publish) wrote = await publish(key, path, current, next, by, receipt, salvage)
        else if (current === null) wrote = isEmptyMemoryChange(fromFile) || await fs.writeText(path, next, { exclusive: true })
        else wrote = next === current || await fs.replaceText(path, current, next)
        if (wrote) {
          made = receipt
          if (keys.get(key) === owner) {
            if (!publish) await history.append(key, by, made, salvage)
            const removed = [...fromFile.removed, ...fromRecord.removed]
            if (removed.length > 0) {
              // A version of its own: a turn starting after it may add the line again.
              commit(owner, recorded, writer ?? '')
              noteRemoved(owner, removed)
            }
          }
          return recorded
        }
      }
      throw new Error(unreadable ? 'memory_unreadable' : 'memory_kept_changing')
    }, writer)
    return made
  }

  return {
    /** What a launch read, while the record is not known yet. */
    started: (key: string, text: string | null): void => {
      const entry = keys.get(key)
      if (entry) entry.text ??= text
      else keys.set(key, unknownRecord(text))
    },
    /** The record's text, null while not known. */
    text: (key: string): string | null => keys.get(key)?.text ?? null,
    /** How many times the record has changed, while a step may still be running. */
    version: (key: string): number => keys.get(key)?.version ?? 0,
    /** Whether a writer other than conversation `sessionId` changed the record after `version`. */
    changedBesides: (key: string, sessionId: string, version: number): boolean =>
      [...(keys.get(key)?.writers ?? [])].some(([writer, last]) => writer !== sessionId && last > version),
    /** Of `lines`, those a change took out after `version`: back only because a conversation
     *  rewrote the file from a copy it read before. Not one whose fact another of `lines` states anew. */
    removedSince: (key: string, version: number, lines: readonly string[]): string[] => {
      const removedAt = keys.get(key)?.removedAt
      const factOf = (line: string) => memoryLineKey({ line, after: null })
      const back = lines.filter(line => (removedAt?.get(removalKey(line)) ?? 0) > version)
      const backSet = new Set(back)
      const anew = new Set(lines.filter(line => !backSet.has(line)).map(factOf))
      return back.filter(line => !anew.has(factOf(line)))
    },
    after,
    change,
    noted,
    history: (key: string) => history.list(key),
    undoneKnown: (key: string, rowId: string) => history.undoneKnown(key, rowId),
    historySettled: async () => {
      await Promise.all([...keys.values()].map(entry => entry.settled))
      await history.settled()
    },
    /** Takes `fact` out of the file and the record; false when neither had it. */
    forget: async (key: string, path: string, fact: string, by: MemoryAuthor): Promise<boolean> => {
      const made = await change(key, path, by, (file, record) => ({
        added: [],
        removed: [file, record ?? ''].flatMap(text => memoryChange(text, dropMemoryFact(text, fact).text).removed),
      }))
      return made.removed.length > 0
    },
    /** Puts back what history row `id` changed, leaving alone any fact a later change touched or
     *  that is gone; false when nothing was left to undo. */
    undo: async (key: string, path: string, id: string): Promise<boolean> => {
      const made = await change(key, path, { kind: 'undo', of: id }, async (file, record) => {
        const rows = await history.list(key)
        const index = rows.findIndex(entry => entry.id === id)
        const row = rows[index]
        if (!row?.undoable || history.undoneKnown(key, id)) throw new MemoryUndoRefused()
        const later = new Set(rows.slice(0, index)
          .filter(({ by }) => by.kind !== 'kept')
          .flatMap(({ change: { added, removed } }) => [...added, ...removed].map(memoryLineKey)))
        const present = new Set([...memoryFactKeys(file), ...memoryFactKeys(record ?? '')])
        const live = row.change.added.filter(line =>
          present.has(memoryLineKey(line) ?? '') && !later.has(memoryLineKey(line)))
        // An edit whose new words were changed since or are gone was superseded: the old words stay out.
        const superseded = live.length < row.change.added.length
        return {
          added: superseded ? [] : row.change.removed.filter(line => !later.has(memoryLineKey(line))),
          removed: live,
        }
      })
      return !isEmptyMemoryChange(made)
    },
  }
}

/** A conversation's turn end: puts back the facts a write lost since the record's `before` and
 *  marks those written, onto the file only as it still is; what it put back. Null when it can't
 *  read the file or every try lost to another write, so the next turn end tries again. */
export async function tagMemoryFile(
  fs: Pick<MemoryFilesystem, 'readText' | 'replaceText'>,
  path: string,
  before: string,
  /** Read only when the file has a fact `before` lacks: the only line a label marks. */
  label: () => Promise<string | null>,
  /** Of the lines the file has that `before` lacks, those to take back out (see readd guard). */
  keepOut?: (added: string[]) => Promise<string[]>,
): Promise<{ text: string; kept: MemoryChange } | null> {
  for (let attempt = 0; attempt < REWRITE_ATTEMPTS; attempt += 1) {
    const current = await fs.readText(path)
    if (current === null) return null
    const lost = memoryChange(before, current).removed
    const restored = applyMemoryChange(current, { added: lost, removed: [] })
    const fresh = memoryChange(before, restored).added
    const out = keepOut && fresh.length > 0 ? await keepOut(fresh.map(({ line }) => line)) : []
    const kept = applyMemoryChange(restored, { added: [], removed: out.map(line => ({ line, after: null })) })
    const added = fresh.length > out.length
    const tagged = tagMemoryChanges(before, kept, added ? await label() : null)
    if (tagged === current || await fs.replaceText(path, current, tagged)) {
      return { text: tagged, kept: memoryChange(current, kept) }
    }
  }
  return null
}
