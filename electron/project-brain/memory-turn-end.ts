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
import { looksSecret } from './memory-secrets.js'
import { isReadPermissionTool, isShellPermissionTool } from '../orchestration/permission-policy.js'

/** The source a system turn's lines carry: words the person didn't type started it. */
export const SYSTEM_TURN_SOURCE = 'AhaStudio 系统回合'

/** Timeline items a turn acts through; its messages, reasoning and notices are only words. */
const ACTING_KINDS = new Set(['command', 'file_change', 'tool_call', 'approval'])
/** The marker of the person's layer in a path; a project is marked by its id, a UUID in its folder. */
const USER_MEMORY_MARK = 'user_memory.md'

export type EndedTurn = {
  /** The turn's timeline key, for its receipt. */
  key?: string
  origin: 'person' | 'system'
  prompt: string
  items: readonly { kind: string }[]
}

/** Programs that only read what they name; a command made of one of them alone writes nothing. */
const READ_PROGRAMS = new Set([
  'cat', 'type', 'head', 'tail', 'less', 'more', 'wc', 'nl', 'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'ls', 'dir', 'stat',
  'get-content', 'gc', 'select-string', 'sls', 'get-item', 'test-path', 'get-childitem', 'gci',
])
/** Redirection, pipes, chaining, substitution and in-place flags: whatever a read program is given these may write. */
const WRITE_SYNTAX = /[<>|;&`]|\$\(|(?:^|\s)(?:-i\S*|--in-place)(?=\s|$)/
const SHELL_NAMES = '(?:bash|sh|zsh|dash|pwsh|powershell|cmd)(?:\\.exe)?'
/** A shell started to run one command string: `bash -lc "..."`, `pwsh -NoProfile -Command "..."`, `cmd /c ...`. */
const SHELL_WRAPPER = new RegExp(`^(?:"(?:[^"]*[\\\\/])?${SHELL_NAMES}"|(?:\\S*[\\\\/])?${SHELL_NAMES})\\s+(?:-[A-Za-z]+\\s+)*?(?:-l?c|-Command|/c)\\s+`, 'i')

function unwrapped(command: string): string {
  let text = command.trim()
  for (let depth = 0; depth < 3; depth += 1) {
    const wrapper = SHELL_WRAPPER.exec(text)
    if (!wrapper) break
    text = text.slice(wrapper[0].length).trim()
    const quote = text[0]
    if ((quote === '"' || quote === "'") && text.length > 1 && text.endsWith(quote)) text = text.slice(1, -1).trim()
  }
  return text
}

/** Whether `command` is one read program on its own; anything else may write, so counts as acting. */
export function readOnlyCommand(command: string): boolean {
  const text = unwrapped(command)
  if (text === '' || WRITE_SYNTAX.test(text)) return false
  const program = /^(?:"([^"]+)"|(\S+))/.exec(text)
  const name = (program?.[1] ?? program?.[2] ?? '').split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '')
  return READ_PROGRAMS.has(name)
}

/** Whether a timeline item only read: a read or search tool, or a read-only command. */
function onlyReads(item: { kind: string }): boolean {
  const fields = item as { kind: string; command?: unknown; tool?: unknown; toolType?: unknown; input?: unknown }
  const tool = typeof fields.tool === 'string' ? fields.tool : ''
  if (item.kind === 'command') return typeof fields.command === 'string' && readOnlyCommand(fields.command)
  if (item.kind === 'tool_call') return fields.toolType === 'search' || isReadPermissionTool(tool)
  if (item.kind === 'approval') {
    return isReadPermissionTool(tool) || (isShellPermissionTool(tool) && typeof fields.input === 'string' && readOnlyCommand(fields.input))
  }
  return false
}

/** Whether one of the turn's acting items names any of `marks` (case and slash direction aside). An
 *  item that only read the file (`cat`, a Read tool) does not count: the person's own outside edit
 *  made meanwhile must not be taken for the turn's and put back. */
export function turnReaches(items: EndedTurn['items'], marks: readonly string[]): boolean {
  const wanted = marks.map(mark => mark.toLowerCase())
  return items.some(item => {
    if (!ACTING_KINDS.has(item.kind) || onlyReads(item)) return false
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
  /** The turn's receipt: what its write changed, put back and kept out; values hidden where secret. */
  noted?: (sessionId: string, turnKey: string, note: TurnEndNote) => void
  /** Strings that must never show in a receipt. */
  secrets?: () => readonly string[]
  now?: () => number
}

export type TurnEndNote = { added: string[]; removed: string[]; topics: string[]; restored: string[]; keptOut: string[] }

export class MemoryTurnEnd {
  constructor(private readonly options: MemoryTurnEndOptions) {}

  /** Queues the turn end on each memory the turn reached, before anything later on that memory
   *  (the next turn's outside-change check included); settles when done. Null when the turn reached
   *  none, so nothing waits on it. */
  end(sessionId: string, turn: EndedTurn): Promise<void> | null {
    const project = this.options.keyOf(sessionId)
    const keys: MemoryKey[] = []
    if (project && turnReaches(turn.items, [project])) keys.push(project)
    if (turnReaches(turn.items, [USER_MEMORY_MARK])) keys.push(USER_MEMORY_KEY)
    if (keys.length === 0) return null
    return Promise.all(keys.map(key => this.endOn(sessionId, key, turn))).then(() => {})
  }

  private endOn(sessionId: string, key: MemoryKey, turn: EndedTurn): Promise<void> {
    const { record, fs } = this.options.memory
    const { folder, file } = this.options.memory.paths(key)
    const from = this.options.versionAtStart(sessionId, key) ?? record.version(key)
    const source = turn.origin === 'person' ? null : SYSTEM_TURN_SOURCE
    const ownerWords = turn.origin === 'person' ? turn.prompt : ''
    let made: MemoryChange | null = null
    let kept: MemoryChange | null = null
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
      kept = tagged.kept
      keptAny = !isEmptyMemoryChange(tagged.kept)
      return tagged.text
    }, sessionId).then(() => {
      const change = made as MemoryChange | null
      if (!change || (isEmptyMemoryChange(change) && !keptAny)) return
      // Facts put back or kept out are news to it: its next turn is told them.
      if (!keptAny) this.options.selfChanged(sessionId, key, change)
      this.options.changed(key)
      if (turn.key && this.options.noted) {
        const shown = ({ line }: { line: string }) => looksSecret(line, this.options.secrets?.() ?? []) ? '内容已隐藏' : line
        const back = kept as MemoryChange | null
        this.options.noted(sessionId, turn.key, { added: change.added.map(shown), removed: change.removed.map(shown), topics: [],
          restored: back?.added.map(shown) ?? [], keptOut: back?.removed.map(shown) ?? [] })
      }
    }).catch(error => { console.warn('[memory] turn end failed:', error) })
  }
}
