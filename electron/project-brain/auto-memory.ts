// Auto memory: per-project MEMORY.md (+ memory/<topic>.md) and the person's USER_MEMORY.md, written
// at once with no approval queue. Every change runs through the record (one queue per memory, guarded
// writes) and lands as one row in a history kept outside the memory folder, so any change can be undone.
// Undated lines and the person's rule/preference/decision lines are never removed by an agent.
import { statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import type { AppState } from '../persistence/sqlite/client.js'
import { sqliteMemory } from './sqlite-memory.js'
import { join } from 'node:path'
import { z } from 'zod'
import { nodeMemoryFilesystem, type MemoryFilesystem } from './memory-fs.js'
import type { MemoryAuthor, MemoryHistoryRow } from './memory-history.js'
import { isProtectedMemoryFact } from './memory-line-kinds.js'
import { lineCoverage } from './memory-line-words.js'
import {
  countMemoryLines, dropMemoryFact, editMemoryFact, findMemoryFact, MEMORY_INDEX_LINE_CAP, MEMORY_REF_SEPARATOR, MEMORY_SEED_INTRO,
  MEMORY_SOURCE_SEPARATOR, memoryChange, memoryDate, memoryFactRef, parseMemoryFacts, type MemoryChange, type MemoryFact,
} from './memory-lines.js'
import { quickAddMemoryChange } from './memory-quick-add.js'
import { createMemoryRecord, type MemoryRecord } from './memory-record.js'
import { fileKeptOutLines, linesToKeepOut } from './memory-readd-guard.js'
import { looksSecret } from './memory-secrets.js'
import {
  appendMemoryFile, MEMORY_ARCHIVE, MEMORY_JOURNAL_NAME, MEMORY_JOURNAL_PREFIX, MEMORY_TOPIC_NAME, memoryReadPath, memoryTopicPath,
} from './memory-topics.js'

/** The person's cross-project layer. */
export const USER_MEMORY_KEY = 'user'
const TOPIC_READ_LIMIT = 12_000
const SEARCH_LIMIT = 20

export type MemoryKey = string
export type MemoryPaths = { folder: string; file: string }

export class MemoryProtected extends Error {
  readonly existingLines: readonly string[]
  constructor(existingLines: readonly string[] = []) {
    super('memory_protected')
    this.existingLines = existingLines
  }
}
export class MemoryCredentialRejected extends Error { constructor() { super('memory_credential_rejected') } }

export interface RememberOptions {
  /** Optional code pointer (`path` or `path#symbol`), appended as ` · ref: <ref>`. */
  ref?: string
  /** Optional existing non-protected fact text to atomically replace in MEMORY.md. */
  replaces?: string
  /** Host-assigned attribution label (e.g. `@worker (TASK-3)`), written after ` · from: `. */
  source?: string | null
}

function withOptionalRef(fact: string, ref?: string): string {
  const cleanFact = fact.trim()
  const cleanRef = ref?.replace(/[\r\n\v\f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleanRef || cleanFact.includes(MEMORY_REF_SEPARATOR)) return cleanFact
  return `${cleanFact}${MEMORY_REF_SEPARATOR}${cleanRef}`
}

function firstHeading(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const match = /^#{1,3}\s+(.+)$/.exec(trimmed)
    return match ? match[1].trim() : null
  }
  return null
}

function refMatchScore(query: string, line: string): number {
  const { ref } = memoryFactRef(line)
  if (!ref) return 0
  const q = query.toLowerCase()
  const pathLower = ref.path.toLowerCase()
  const base = pathLower.split(/[\\/]/).pop() ?? pathLower
  if (q.includes(pathLower) || (base.length >= 4 && q.includes(base))) return 0.75
  if (ref.symbol && ref.symbol.length >= 3 && q.includes(ref.symbol.toLowerCase())) return 0.6
  const segments = pathLower.split(/[\\/._-]+/).filter(s => s.length >= 3)
  const matched = segments.filter(seg => q.includes(seg)).length
  return matched > 0 ? Math.min(0.45, matched * 0.2) : 0
}

export function memoryKey(value: string): MemoryKey {
  return value === USER_MEMORY_KEY ? value : z.uuid().parse(value)
}

export interface AutoMemoryOptions {
  database: AppState
  fs?: MemoryFilesystem
  now?: () => number
  secrets?: () => readonly string[]
  /** When the earliest turn still running that may write `key` started, null for none. An outside
   *  change made since then waits for that turn's end, which attributes what the turn wrote first. */
  turnSince?: (key: MemoryKey) => number | null
}

export class AutoMemory {
  readonly database: AppState
  readonly record: MemoryRecord
  readonly fs: MemoryFilesystem
  private readonly now: () => number
  private readonly secrets: () => readonly string[]
  private readonly turnSince: (key: MemoryKey) => number | null
  private readonly ensured = new Map<string, Promise<void>>()

  constructor(private readonly root: string, options: AutoMemoryOptions) {
    this.now = options.now ?? Date.now
    this.secrets = options.secrets ?? (() => [])
    this.turnSince = options.turnSince ?? (() => null)
    this.database = options.database
    const sql = sqliteMemory(options.database, root, options.fs ?? nodeMemoryFilesystem, this.now, this.secrets)
    this.fs = sql.fs
    this.record = createMemoryRecord(this.fs, sql.history)
  }

  paths(key: MemoryKey): MemoryPaths {
    const normalized = memoryKey(key)
    if (normalized === USER_MEMORY_KEY) {
      return { folder: join(this.root, 'user-memory'), file: join(this.root, 'USER_MEMORY.md') }
    }
    const folder = join(this.root, normalized)
    return { folder, file: join(folder, 'MEMORY.md') }
  }

  private today() { return memoryDate(new Date(this.now())) }

  /** Creates the memory file on first use. */
  ensure(key: MemoryKey): Promise<void> {
    let ready = this.ensured.get(key)
    if (!ready) {
      ready = this.create(key).catch(error => { this.ensured.delete(key); throw error })
      this.ensured.set(key, ready)
    }
    return ready
  }

  private async create(key: MemoryKey) {
    const { file } = this.paths(key)
    if (await this.fs.readText(file) !== null) return
    const title = key === USER_MEMORY_KEY ? '# USER_MEMORY' : '# MEMORY'
    await this.fs.writeText(file, `${title}\n\n${MEMORY_SEED_INTRO}\n`, { exclusive: true })
  }

  async read(key: MemoryKey) {
    await this.ensure(key)
    const text = await this.fs.readText(this.paths(key).file) ?? ''
    const lines = countMemoryLines(text)
    return { text, facts: parseMemoryFacts(text), lines, cap: MEMORY_INDEX_LINE_CAP, omitted: Math.max(0, lines - MEMORY_INDEX_LINE_CAP) }
  }

  private change(key: MemoryKey, by: MemoryAuthor, make: (file: string, record: string | null) => MemoryChange) {
    return this.ensure(key).then(() => this.record.change(key, this.paths(key).file, by, make))
  }

  private clean(text: string) {
    if (looksSecret(text, this.secrets())) throw new MemoryCredentialRejected()
  }

  /** The person's Quick add (dated) or a typed-in rule (`dated: false`, protected). */
  async quickAdd(key: MemoryKey, fact: string, options: { dated?: boolean } = {}) {
    this.clean(fact)
    let stated = false
    const change = await this.change(key, { kind: 'person' }, file => {
      const made = quickAddMemoryChange(file, fact, options.dated === false ? null : this.today())
      stated = made.stated
      return made.change
    })
    return { stated, change }
  }

  /** An agent's MemoryRemember: a dated line in MEMORY.md (optionally replacing an older non-protected line),
   *  or a detail in memory/<topic>.md (with an automatic index pointer in MEMORY.md if none exists). */
  async remember(key: MemoryKey, sessionId: string, fact: string, topic?: string, ownerWords?: string, options?: RememberOptions) {
    const fullFact = withOptionalRef(fact, options?.ref)
    this.clean(fullFact)
    const source = options?.source?.trim() || null
    const replaces = options?.replaces?.trim() || undefined
    if (topic === undefined && ownerWords !== undefined) {
      // A line a tidy-up moved out in the last two weeks comes back only on the person's own words.
      const line = `- ${this.today()} ${fullFact.replace(/\s+/g, ' ').trim()}`
      const out = linesToKeepOut([line], await this.history(key).catch(() => []), ownerWords, this.now())
      // Kept out only once it is filed in the archive; a failed filing saves it as asked, so nothing is lost.
      if (out.length > 0) {
        await this.ensure(key)
        if (await fileKeptOutLines(this.fs, this.paths(key).folder, out, this.today())) {
          return { stated: false, keptOut: true, change: { added: [], removed: [] } as MemoryChange }
        }
      }
    }
    if (topic !== undefined) {
      // The person's layer has only USER_MEMORY.md: nothing would ever show or load a topic file there.
      if (key === USER_MEMORY_KEY) throw new Error('memory_topic_invalid')
      const { folder } = this.paths(key)
      const path = memoryTopicPath(folder, topic)
      if (!path || topic === 'archive') throw new Error('memory_topic_invalid')
      await this.ensure(key)
      await this.fs.makeDirectory(join(folder, 'memory'))
      const cleanSource = source ? `${MEMORY_SOURCE_SEPARATOR}${source.replace(/\s+/g, ' ')}` : ''
      const line = `- ${this.today()} ${fullFact.replace(/\s+/g, ' ').trim()}${cleanSource}`
      if (!await appendMemoryFile(this.fs, path, topic, [line])) throw new Error('memory_kept_changing')
      // Ensure MEMORY.md points to the topic file so future sessions discover it immediately.
      const marker = `memory/${topic}.md`
      const pointerChange = await this.change(key, { kind: 'agent', sessionId }, file => {
        if (file.toLowerCase().includes(marker.toLowerCase())) return { added: [], removed: [] }
        return quickAddMemoryChange(file, `Fact: 主题笔记（${topic}）：${marker}`, this.today(), source).change
      })
      return { stated: false, change: pointerChange, topic }
    }
    let stated = false
    let replaced = false
    const change = await this.change(key, { kind: 'agent', sessionId }, (file, record) => {
      if (replaces) {
        const removed = [file, record ?? ''].flatMap(text => memoryChange(text, dropMemoryFact(text, replaces).text).removed)
        const protectedLines = removed.filter(({ line }) => parseMemoryFacts(line).some(isProtectedMemoryFact)).map(({ line }) => line)
        if (protectedLines.length > 0) throw new MemoryProtected([...new Set(protectedLines)])
        const afterDrop = dropMemoryFact(file, replaces).text
        const made = quickAddMemoryChange(afterDrop, fullFact, this.today(), source)
        replaced = removed.length > 0
        stated = made.stated && !replaced
        return { added: made.change.added, removed }
      }
      const made = quickAddMemoryChange(file, fullFact, this.today(), source)
      stated = made.stated
      return made.change
    })
    return { stated, change, ...(replaced ? { replaced: true } : {}) }
  }

  /** The person's edit of one fact; an empty text forgets it. */
  async edit(key: MemoryKey, fact: Pick<MemoryFact, 'line' | 'date' | 'text'>, next: string) {
    if (next.trim()) this.clean(next)
    const made = await this.change(key, { kind: 'person' }, file => {
      const found = findMemoryFact(file, fact)
      if (!found) throw new Error('memory_fact_gone')
      return memoryChange(file, editMemoryFact(file, found, next))
    })
    return made
  }

  /** Forgets a fact by its words. Agents may not remove a protected (undated or the person's) line. */
  async forget(key: MemoryKey, fact: string, by: MemoryAuthor) {
    await this.ensure(key)
    return this.record.change(key, this.paths(key).file, by, (file, record) => {
      const removed = [file, record ?? ''].flatMap(text => memoryChange(text, dropMemoryFact(text, fact).text).removed)
      // Checked on the lines the write would really drop, inside the queue, however the fact was spelled.
      if (by.kind === 'agent') {
        const protectedLines = removed.filter(({ line }) => parseMemoryFacts(line).some(isProtectedMemoryFact)).map(({ line }) => line)
        if (protectedLines.length > 0) throw new MemoryProtected([...new Set(protectedLines)])
      }
      return { added: [], removed }
    })
  }

  async undo(key: MemoryKey, rowId: string) {
    await this.ensure(key)
    return this.record.undo(key, this.paths(key).file, rowId)
  }

  /** The file as read now, when it differs from the record: an edit made outside the host (the
   *  person's editor), recorded as the person's change so History shows it and Undo can revert it.
   *  True when there is nothing new, false while a running turn may have made it (ask again after
   *  that turn ends), else settles once recorded. */
  noteOutside(key: MemoryKey, text: string): boolean | Promise<void> {
    const known = this.record.text(key)
    if (known === null) { this.record.started(key, text); return true }
    if (known === text) return true
    if (this.madeInTurn(key)) return false
    return this.record.after(key, async record => {
      if (record === null || record === text) return undefined
      if (await this.fs.readText(this.paths(key).file) !== text) return undefined
      await this.record.noted(key, { kind: 'person' }, memoryChange(record, text))
      return text
    }).catch(() => {})
  }

  /** Whether the file changed after a running turn on it began; one changed earlier (while the app
   *  was closed, or before the turn) is no turn's and is recorded at once. */
  private madeInTurn(key: MemoryKey): boolean {
    const since = this.turnSince(key)
    if (since === null) return false
    try { return statSync(this.paths(key).file).mtimeMs >= since - 1_000 } catch { return false }
  }

  history(key: MemoryKey): Promise<MemoryHistoryRow[]> {
    return this.record.history(key)
  }

  /** memory/*.md, then memory/journal/YYYY-MM.md (as `journal/YYYY-MM`, newest first), the archive
   *  last, with line counts. */
  async topics(key: MemoryKey) {
    const dir = join(this.paths(key).folder, 'memory')
    let names: string[]
    try { names = await readdir(dir) } catch { return [] }
    let months: string[] = []
    try { months = await readdir(join(dir, 'journal')) } catch { /* No journal yet. */ }
    const entries = [
      ...names.filter(name => name.endsWith('.md') && MEMORY_TOPIC_NAME.test(name.slice(0, -3)))
        .map(name => ({ topic: name.slice(0, -3), path: join(dir, name) })),
      ...months.filter(name => name.endsWith('.md') && MEMORY_JOURNAL_NAME.test(name.slice(0, -3)))
        .map(name => ({ topic: `${MEMORY_JOURNAL_PREFIX}${name.slice(0, -3)}`, path: join(dir, 'journal', name) })),
    ]
    const topics = await Promise.all(entries.map(async entry => {
      const text = await this.fs.readText(entry.path) ?? ''
      return { ...entry, lines: countMemoryLines(text), title: firstHeading(text) }
    }))
    const rank = (topic: string) => topic + '.md' === MEMORY_ARCHIVE ? 2 : topic.startsWith(MEMORY_JOURNAL_PREFIX) ? 1 : 0
    return topics.sort((a, b) => rank(a.topic) - rank(b.topic)
      || (rank(a.topic) === 1 ? b.topic.localeCompare(a.topic) : a.topic.localeCompare(b.topic)))
  }

  async readTopic(key: MemoryKey, topic: string) {
    const path = memoryReadPath(this.paths(key).folder, topic)
    if (!path) throw new Error('memory_topic_invalid')
    const text = await this.fs.readText(path)
    return text === null ? null : text.length > TOPIC_READ_LIMIT ? `${text.slice(0, TOPIC_READ_LIMIT)}\n…` : text
  }

  /** Lines in MEMORY.md and memory/*.md that match `query` by keywords, `ref:` code pointers, or topic names. */
  async search(key: MemoryKey, query: string) {
    const { text } = await this.read(key)
    const files = [{ file: key === USER_MEMORY_KEY ? 'USER_MEMORY.md' : 'MEMORY.md', topic: '', text }]
    if (key !== USER_MEMORY_KEY) {
      for (const { topic, path } of await this.topics(key)) files.push({ file: `memory/${topic}.md`, topic, text: await this.fs.readText(path) ?? '' })
    }
    const queryLower = query.toLowerCase()
    const hits: { file: string; line: number; text: string; score: number }[] = []
    for (const { file, topic, text: body } of files) {
      const topicBoost = topic && !topic.startsWith(MEMORY_JOURNAL_PREFIX) && topic !== 'archive' && queryLower.includes(topic.toLowerCase()) ? 0.2 : 0
      body.split(/\r?\n/).forEach((line, index) => {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) return
        const base = lineCoverage(query, trimmed)
        const refScore = refMatchScore(query, trimmed)
        const score = Math.max(base, refScore) + (base > 0 || refScore > 0 ? topicBoost : 0)
        if (score > 0) hits.push({ file, line: index + 1, text: trimmed, score })
      })
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, SEARCH_LIMIT)
  }
}
