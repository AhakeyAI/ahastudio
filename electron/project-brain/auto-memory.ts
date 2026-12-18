// Auto memory: per-project MEMORY.md (+ memory/<topic>.md) and the person's USER_MEMORY.md, written
// at once with no approval queue. Every change runs through the record (one queue per memory, guarded
// writes) and lands as one row in a history kept outside the memory folder, so any change can be undone.
// Undated lines and the person's rule/preference/decision lines are never removed by an agent.
import { statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { nodeMemoryFilesystem, type MemoryFilesystem } from './memory-fs.js'
import { createMemoryHistory, memoryHistoryFiles, type MemoryAuthor, type MemoryHistoryRow } from './memory-history.js'
import { readLegacyBrainStatus, USER_LAYER_ID } from './memory-legacy-import.js'
import { isProtectedMemoryFact } from './memory-line-kinds.js'
import { lineCoverage } from './memory-line-words.js'
import {
  countMemoryLines, dropMemoryFact, editMemoryFact, findMemoryFact, MEMORY_INDEX_LINE_CAP, MEMORY_SEED_INTRO, memoryChange, memoryDate,
  memoryFactKeys, memoryLineKey, parseMemoryFacts, type MemoryChange, type MemoryFact,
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
export const LEGACY_IMPORT_MARKER = 'legacy-brain-imported.json'
const TOPIC_READ_LIMIT = 12_000
const SEARCH_LIMIT = 20

export type MemoryKey = string
export type MemoryPaths = { folder: string; file: string; history: string }

export class MemoryProtected extends Error { constructor() { super('memory_protected') } }
export class MemoryCredentialRejected extends Error { constructor() { super('memory_credential_rejected') } }

export function memoryKey(value: string): MemoryKey {
  return value === USER_MEMORY_KEY ? value : z.uuid().parse(value)
}

export interface AutoMemoryOptions {
  fs?: MemoryFilesystem
  now?: () => number
  secrets?: () => readonly string[]
  /** When the earliest turn still running that may write `key` started, null for none. An outside
   *  change made since then waits for that turn's end, which attributes what the turn wrote first. */
  turnSince?: (key: MemoryKey) => number | null
}

export class AutoMemory {
  readonly record: MemoryRecord
  readonly fs: MemoryFilesystem
  private readonly now: () => number
  private readonly secrets: () => readonly string[]
  private readonly turnSince: (key: MemoryKey) => number | null
  private readonly ensured = new Map<string, Promise<void>>()

  constructor(private readonly root: string, options: AutoMemoryOptions = {}) {
    this.fs = options.fs ?? nodeMemoryFilesystem
    this.now = options.now ?? Date.now
    this.secrets = options.secrets ?? (() => [])
    this.turnSince = options.turnSince ?? (() => null)
    const history = createMemoryHistory(memoryHistoryFiles(key => this.paths(key).history), { now: this.now, secrets: this.secrets })
    this.record = createMemoryRecord(this.fs, history)
  }

  paths(key: MemoryKey): MemoryPaths {
    if (memoryKey(key) === USER_MEMORY_KEY) {
      return { folder: join(this.root, 'user-memory'), file: join(this.root, 'USER_MEMORY.md'), history: join(this.root, 'user-history.json') }
    }
    const folder = join(this.root, key, 'auto')
    return { folder, file: join(folder, 'MEMORY.md'), history: join(this.root, key, 'auto-history.json') }
  }

  private today() { return memoryDate(new Date(this.now())) }

  /** Creates the memory file on first use, importing confirmed Project Brain entries once. */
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
    const existing = await this.fs.readText(file)
    const legacyDir = join(this.root, key === USER_MEMORY_KEY ? USER_LAYER_ID : key)
    const marker = join(legacyDir, LEGACY_IMPORT_MARKER)
    const alreadyImported = await this.fs.readText(marker) !== null
    if (existing !== null && alreadyImported) return

    const legacy = alreadyImported
      ? ({ status: 'missing' } as const)
      : await readLegacyBrainStatus(join(legacyDir, 'brain.json'), this.now(), this.secrets())
    const imported = legacy.status === 'ok' ? legacy.lines : []

    if (existing === null) {
      const title = key === USER_MEMORY_KEY ? '# USER_MEMORY' : '# MEMORY'
      const text = `${title}\n\n${MEMORY_SEED_INTRO}\n${imported.length > 0 ? `\n${imported.join('\n')}\n` : ''}`
      if (!await this.fs.writeText(file, text, { exclusive: true })) return
      if (legacy.status === 'ok') {
        if (imported.length > 0) this.record.noted(key, { kind: 'import' }, memoryChange('', text))
        await this.fs.writeText(marker, JSON.stringify({ version: 1, importedAt: this.now(), count: imported.length }))
      }
      return
    }

    // MEMORY.md already exists without a legacy import marker (e.g. a prior launch could not parse brain.json).
    // Retry once brain.json is readable, merging missing lines without touching anything added since.
    if (legacy.status !== 'ok') return
    if (imported.length > 0) {
      await this.record.change(key, file, { kind: 'import' }, current => {
        const present = memoryFactKeys(current)
        const added = imported
          .filter(line => {
            const factKey = memoryLineKey({ line, after: null })
            return factKey ? !present.has(factKey) : true
          })
          .map(line => ({ line, after: null }))
        return { added, removed: [] }
      })
    }
    await this.fs.writeText(marker, JSON.stringify({ version: 1, importedAt: this.now(), count: imported.length }))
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

  /** An agent's MemoryRemember: a dated line in MEMORY.md, or a detail in memory/<topic>.md. */
  async remember(key: MemoryKey, sessionId: string, fact: string, topic?: string, ownerWords?: string) {
    this.clean(fact)
    if (topic === undefined && ownerWords !== undefined) {
      // A line a tidy-up moved out in the last two weeks comes back only on the person's own words.
      const line = `- ${this.today()} ${fact.replace(/\s+/g, ' ').trim()}`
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
      const line = `- ${this.today()} ${fact.replace(/\s+/g, ' ').trim()}`
      if (!await appendMemoryFile(this.fs, path, topic, [line])) throw new Error('memory_kept_changing')
      return { stated: false, change: { added: [], removed: [] } as MemoryChange, topic }
    }
    let stated = false
    const change = await this.change(key, { kind: 'agent', sessionId }, file => {
      const made = quickAddMemoryChange(file, fact, this.today())
      stated = made.stated
      return made.change
    })
    return { stated, change }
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
      if (by.kind === 'agent' && removed.some(({ line }) => parseMemoryFacts(line).some(isProtectedMemoryFact))) throw new MemoryProtected()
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
      this.record.noted(key, { kind: 'person' }, memoryChange(record, text))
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
    const topics = await Promise.all(entries.map(async entry => ({ ...entry, lines: countMemoryLines(await this.fs.readText(entry.path) ?? '') })))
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

  /** Lines in MEMORY.md and memory/*.md that hold most of `query`'s words, best first. */
  async search(key: MemoryKey, query: string) {
    const { text } = await this.read(key)
    const files = [{ file: 'MEMORY.md', text }]
    for (const { topic, path } of await this.topics(key)) files.push({ file: `memory/${topic}.md`, text: await this.fs.readText(path) ?? '' })
    const hits: { file: string; line: number; text: string; score: number }[] = []
    for (const { file, text: body } of files) {
      body.split(/\r?\n/).forEach((line, index) => {
        const score = line.trim() ? lineCoverage(query, line) : 0
        if (score > 0) hits.push({ file, line: index + 1, text: line.trim(), score })
      })
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, SEARCH_LIMIT)
  }
}
