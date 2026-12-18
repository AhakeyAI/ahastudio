// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-turn-end-memory.ts — MIT. See THIRD_PARTY_NOTICES.md.
// A conversation's turn end, for a turn that reached its memory file with its own tools (a shell edit,
// a file write) instead of MemoryRemember / MemoryForget: puts back facts the write lost against the
// record, keeps out lines a change took out since the turn began (or a tidy-up moved out, unless the
// person's own words ask for them), tags the turn's new lines with their source when someone other
// than the person spoke, and records one `chat` and one `kept` History row. A turn that never touched
// the file does nothing here, so the person's own outside edit is never put back or misattributed.
import { USER_MEMORY_KEY, type AutoMemory, type MemoryKey } from './auto-memory.js'
import { isEmptyMemoryChange, memoryChange, type MemoryChange } from './memory-lines.js'
import { readdGuard, turnEndKeepOut } from './memory-readd-guard.js'
import { tagMemoryFile } from './memory-record.js'

/** The source a system turn's lines carry: words the person didn't type started it. */
export const SYSTEM_TURN_SOURCE = 'AhaStudio 系统回合'

/** Timeline items a turn acts through; its messages, reasoning and notices are only words. */
const ACTING_KINDS = new Set(['command', 'file_change', 'tool_call', 'approval'])
/** The marker of the person's layer in a path; a project is marked by its id, a UUID in its folder. */
const USER_MEMORY_MARK = 'user_memory.md'

export type EndedTurn = {
  origin: 'person' | 'system'
  prompt: string
  items: readonly { kind: string }[]
}

/** Whether one of the turn's acting items names any of `marks` (case and slash direction aside). */
export function turnReaches(items: EndedTurn['items'], marks: readonly string[]): boolean {
  const wanted = marks.map(mark => mark.toLowerCase())
  return items.some(item => {
    if (!ACTING_KINDS.has(item.kind)) return false
    const said = JSON.stringify(item).toLowerCase()
    return wanted.some(mark => said.includes(mark))
  })
}

export interface MemoryTurnEndOptions {
  memory: Pick<AutoMemory, 'record' | 'fs' | 'paths'>
  /** The project a conversation's memory lives under, as last bound. */
  keyOf: (sessionId: string) => string | null | undefined
  /** The record's version when the turn began, if known. */
  versionAtStart: (sessionId: string, key: MemoryKey) => number | undefined
  /** The conversation knows what it wrote itself, so its next turn is not told it as news. */
  selfChanged: (sessionId: string, key: MemoryKey, change: MemoryChange) => void
  changed: (key: MemoryKey) => void
  now?: () => number
}

export class MemoryTurnEnd {
  constructor(private readonly options: MemoryTurnEndOptions) {}

  /** Queues the turn end on each memory the turn reached, before anything later on that memory
   *  (the next turn's outside-change check included); settles when done. */
  end(sessionId: string, turn: EndedTurn): Promise<void> {
    const project = this.options.keyOf(sessionId)
    const keys: MemoryKey[] = []
    if (project && turnReaches(turn.items, [project])) keys.push(project)
    if (turnReaches(turn.items, [USER_MEMORY_MARK])) keys.push(USER_MEMORY_KEY)
    return Promise.all(keys.map(key => this.endOn(sessionId, key, turn))).then(() => {})
  }

  private endOn(sessionId: string, key: MemoryKey, turn: EndedTurn): Promise<void> {
    const { record, fs } = this.options.memory
    const { folder, file } = this.options.memory.paths(key)
    const from = this.options.versionAtStart(sessionId, key) ?? record.version(key)
    const source = turn.origin === 'person' ? null : SYSTEM_TURN_SOURCE
    const ownerWords = turn.origin === 'person' ? turn.prompt : ''
    let made: MemoryChange | null = null
    let keptAny = false
    return record.after(key, async recorded => {
      // Before the record knew the file nothing in it is this turn's to attribute.
      if (recorded === null) return undefined
      const guard = readdGuard(fs, { key, folder }, record, ownerWords, (this.options.now ?? Date.now)())
      const tagged = await tagMemoryFile(fs, file, recorded, async () => source, turnEndKeepOut(record, key, from, guard))
      if (!tagged) return undefined
      const change = memoryChange(recorded, tagged.text)
      if (!isEmptyMemoryChange(change)) record.noted(key, { kind: 'chat', sessionId, source }, change)
      record.noted(key, { kind: 'kept', sessionId }, tagged.kept)
      made = change
      keptAny = !isEmptyMemoryChange(tagged.kept)
      return tagged.text
    }, sessionId).then(() => {
      const change = made as MemoryChange | null
      if (!change || (isEmptyMemoryChange(change) && !keptAny)) return
      // Facts put back or kept out are news to it: its next turn is told them.
      if (!keptAny) this.options.selfChanged(sessionId, key, change)
      this.options.changed(key)
    }).catch(error => { console.warn('[memory] turn end failed:', error) })
  }
}
