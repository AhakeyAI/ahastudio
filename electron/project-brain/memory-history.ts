// Ported from stablyai/orca (9632b2a32d1) src/shared/bots/bot-memory-history.ts and
// src/main/bots/bot-memory-history.ts — MIT. See THIRD_PARTY_NOTICES.md.
// Each memory's history rows, kept in the Profile's app-state.db outside the memory folder so no
// agent tool can rewrite the record of what it changed.
import type { AppState } from '../persistence/sqlite/client.js'
import { z } from 'zod'
import type { MemoryChange, MemoryLine } from './memory-lines.js'
import { redactSecretLike } from './memory-secrets.js'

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

export type SalvageWrite = NonNullable<Parameters<AppState['beginFile']>[0]['salvage']>

export type MemoryHistory = {
  /** SQL backend journals a guarded publication together with its redacted receipt. */
  publish?: (key: string, path: string, current: string | null, next: string, by: MemoryAuthor, change: MemoryChange, salvage?: SalvageWrite) => Promise<boolean>
  /** Records `change` as one row behind earlier history work; nothing for no change. */
  append: (key: string, by: MemoryAuthor, change: MemoryChange, salvage?: SalvageWrite) => Promise<void>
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
