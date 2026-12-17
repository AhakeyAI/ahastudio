// Ported from stablyai/orca (9632b2a32d1) src/shared/bots/bot-memory-history.ts and
// src/main/bots/bot-memory-history.ts — MIT. See THIRD_PARTY_NOTICES.md.
// Each memory's history, one file per project (and one for the person's cross-project layer),
// kept outside the memory folder so no agent tool can rewrite the record of what it changed.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import { durableWriteTempPath, writeFileDurable } from '../persistence/durable-file-write.js'
import { isEmptyMemoryChange, type MemoryChange, type MemoryLine } from './memory-lines.js'
import { redactSecretLike } from './memory-secrets.js'

/** How long a row is kept. */
export const MEMORY_HISTORY_DAYS = 90
/** At most this many rows a memory, newest kept. */
export const MEMORY_HISTORY_MAX_ROWS = 1_000
const DAY_MS = 24 * 60 * 60 * 1000

const memoryLine = z.object({ line: z.string(), after: z.string().nullable() })

export const memoryAuthor = z.discriminatedUnion('kind', [
  /** A conversation's turn wrote the file; `source` is who outside spoke in that turn, null the person. */
  z.object({ kind: z.literal('chat'), sessionId: z.string(), source: z.string().nullable() }),
  /** The host put back what a conversation's write dropped, or kept out what came back. */
  z.object({ kind: z.literal('kept'), sessionId: z.string() }),
  /** The person, in the memory panel or editor. */
  z.object({ kind: z.literal('person') }),
  /** An agent's MemoryRemember / MemoryForget call. */
  z.object({ kind: z.literal('agent'), sessionId: z.string() }),
  /** An Undo of row `of`. */
  z.object({ kind: z.literal('undo'), of: z.string() }),
  /** A background tidy-up. */
  z.object({ kind: z.literal('tidy-up') }),
  /** The one-time import of confirmed Project Brain entries. */
  z.object({ kind: z.literal('import') }),
])
export type MemoryAuthor = z.infer<typeof memoryAuthor>

export const memoryHistoryRow = z.object({
  id: z.string(),
  at: z.number(),
  by: memoryAuthor,
  change: z.object({ added: z.array(memoryLine), removed: z.array(memoryLine) }),
  /** False when a line held something secret-looking: the row keeps it redacted, so Undo would
   *  write the redaction. */
  undoable: z.boolean(),
})
export type MemoryHistoryRow = z.infer<typeof memoryHistoryRow>

export type MemoryHistoryIo = {
  /** Null only when there is no history; any other failure rejects, so nothing writes over it. */
  read: (key: string) => Promise<string | null>
  /** Null text removes the history. */
  write: (key: string, text: string | null) => Promise<void>
}

export type MemoryHistory = {
  /** SQL backend journals a guarded publication together with its redacted receipt. */
  publish?: (key: string, path: string, current: string | null, next: string, by: MemoryAuthor, change: MemoryChange) => Promise<boolean>
  /** Records `change` as one row behind earlier history work; nothing for no change. */
  append: (key: string, by: MemoryAuthor, change: MemoryChange) => Promise<void>
  /** Newest first, including every append made before this call. */
  list: (key: string) => Promise<MemoryHistoryRow[]>
  /** Whether a row undoes row `rowId`; undefined until the history was first read. */
  undoneKnown: (key: string, rowId: string) => boolean | undefined
  /** Everything queued so far has landed; for quit. */
  settled: () => Promise<void>
}

export const NO_MEMORY_HISTORY: MemoryHistory = {
  append: async () => {}, list: async () => [], undoneKnown: () => false, settled: async () => {},
}

export function memoryHistoryFiles(pathOf: (key: string) => string): MemoryHistoryIo {
  return {
    read: async key => {
      try { return await readFile(pathOf(key), 'utf8') } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
        throw error
      }
    },
    write: async (key, text) => {
      const path = pathOf(key)
      if (text === null) { await rm(path, { force: true }); return }
      await mkdir(dirname(path), { recursive: true })
      await writeFileDurable(durableWriteTempPath(path), path, text, 0o600)
    },
  }
}

/** A row keeps nothing secret-looking: such lines are redacted, and then can't be undone. */
export function redacted(by: MemoryAuthor, change: MemoryChange, secrets: readonly string[]): Pick<MemoryHistoryRow, 'by' | 'change' | 'undoable'> {
  const clean = ({ line, after }: MemoryLine): MemoryLine => ({
    line: redactSecretLike(line, secrets),
    after: after === null ? null : redactSecretLike(after, secrets),
  })
  const kept = { added: change.added.map(clean), removed: change.removed.map(clean) }
  return {
    by: by.kind === 'chat' && by.source ? { ...by, source: redactSecretLike(by.source, secrets) } : by,
    change: kept,
    undoable: JSON.stringify(kept) === JSON.stringify(change),
  }
}

export function createMemoryHistory(
  io: MemoryHistoryIo,
  options: { now?: () => number; secrets?: () => readonly string[] } = {},
): MemoryHistory {
  const now = options.now ?? Date.now
  const secrets = options.secrets ?? (() => [])
  // Each memory's reads and writes run one at a time, in the order asked.
  const queues = new Map<string, Promise<unknown>>()
  const queued = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const run = (queues.get(key) ?? Promise.resolve()).then(task)
    const tail = run.catch(() => {})
    queues.set(key, tail)
    void tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
    return run
  }
  const kept = (row: MemoryHistoryRow): boolean => row.at >= now() - MEMORY_HISTORY_DAYS * DAY_MS
  /** Rows still within the limit; older rows are deleted from disk too. Rejects for a file it
   *  can't read or parse, so no write replaces history it never saw. */
  const read = async (key: string): Promise<MemoryHistoryRow[]> => {
    const text = await io.read(key)
    const all = text === null ? [] : z.array(memoryHistoryRow).parse(JSON.parse(text))
    const rows = all.filter(kept)
    if (rows.length < all.length) {
      await io.write(key, rows.length > 0 ? JSON.stringify(rows) : null)
        .catch((error: unknown) => console.warn('[memory] history not pruned', error))
    }
    return rows
  }
  const undoneRows = new Map<string, Set<string>>()
  const undoTargets = (rows: readonly MemoryHistoryRow[]): Set<string> =>
    new Set(rows.flatMap(row => (row.by.kind === 'undo' ? [row.by.of] : [])))
  // At most one queued write and one queued read a memory: rows not yet written wait here (newest
  // first) and reads add them to what the file holds.
  const pending = new Map<string, { unwritten: MemoryHistoryRow[]; write: Promise<void> | null; list: Promise<MemoryHistoryRow[]> | null }>()
  const pendingFor = (key: string) => {
    let state = pending.get(key)
    if (!state) { state = { unwritten: [], write: null, list: null }; pending.set(key, state) }
    return state
  }
  const forget = (key: string): void => {
    const state = pending.get(key)
    if (state && !state.write && !state.list && state.unwritten.length === 0) pending.delete(key)
  }
  const write = (key: string): Promise<void> => {
    const state = pendingFor(key)
    state.write ??= queued(key, async () => {
      state.write = null
      const rows = state.unwritten
      state.unwritten = []
      if (rows.length > 0) {
        const written = [...rows, ...(await read(key))].slice(0, MEMORY_HISTORY_MAX_ROWS)
        await io.write(key, JSON.stringify(written))
        if (undoneRows.has(key)) undoneRows.set(key, undoTargets([...(pending.get(key)?.unwritten ?? []), ...written]))
      }
    }).catch((error: unknown) => console.warn('[memory] history not written', error))
      .finally(() => forget(key))
    return state.write
  }
  return {
    list: key => {
      const state = pendingFor(key)
      state.list ??= queued(key, async () => {
        state.list = null
        const rows = await read(key)
        const listed = [...(pending.get(key)?.unwritten ?? []).filter(kept), ...rows].slice(0, MEMORY_HISTORY_MAX_ROWS)
        undoneRows.set(key, undoTargets(listed))
        return listed
      }).finally(() => forget(key))
      return state.list
    },
    append: (key, by, change) => {
      if (isEmptyMemoryChange(change)) return Promise.resolve()
      const row: MemoryHistoryRow = { id: randomUUID(), at: now(), ...redacted(by, change, secrets()) }
      const state = pendingFor(key)
      state.unwritten = [row, ...state.unwritten].slice(0, MEMORY_HISTORY_MAX_ROWS)
      if (row.by.kind === 'undo') undoneRows.get(key)?.add(row.by.of)
      return write(key)
    },
    undoneKnown: (key, rowId) => undoneRows.get(key)?.has(rowId),
    settled: async () => { while (queues.size > 0) await Promise.all(queues.values()) },
  }
}
