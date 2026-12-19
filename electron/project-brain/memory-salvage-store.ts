// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-memory-salvage-store.ts — MIT. See THIRD_PARTY_NOTICES.md.
// Each project's salvage record, beside its History and outside the memory folder: every line the
// status move took out of MEMORY.md, by its hash, with where it stands, and the one proposal open to
// the person. Only a line AhaStudio itself moved is ever offered back (lines older versions moved
// count: they sit under the host's own "Status moved out" heading); a line written into a journal by
// hand never is. Orca defines the proposal, answer and expiry rules without running them; here the
// tidy-up timer runs them and the person answers in the proposal's own reply box in the Memory panel.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import type { AutoMemory, MemoryKey } from './auto-memory.js'
import type { MemoryFilesystem } from './memory-fs.js'
import { chainedBelow, memoryFactKeys, memoryLineKey, parseMemoryFacts } from './memory-lines.js'
import { looksSecret } from './memory-secrets.js'
import { MEMORY_JOURNAL_PREFIX } from './memory-topics.js'
import {
  factText, parseSalvageAnswer, SALVAGE, salvageCandidateTest, salvageLineDate, salvageLineHash, salvageSupersededBy,
  type SalvageJournalLine,
} from './memory-salvage.js'

/** Where a moved line stands. `moved` is not looked at yet; kept, kept-already-present, declined,
 *  unrestorable and non-candidate are final, and so is expired once it reached `expiriesFinal`. */
export const SALVAGE_STATES = ['moved', 'non-candidate', 'candidate', 'proposed', 'kept', 'kept-already-present', 'declined',
  'unrestorable', 'expired'] as const

const sourceSchema = z.object({
  month: z.string(), line: z.string(), movedAt: z.number(), state: z.enum(SALVAGE_STATES),
  /** Proposals that expired with it listed. */
  expiries: z.number().default(0),
})
const proposalSchema = z.object({ id: z.string(), at: z.number(), hashes: z.array(z.string()), notes: z.array(z.string().nullable()) })
const fileSchema = z.object({
  sources: z.record(z.string(), sourceSchema).default({}),
  proposal: proposalSchema.nullable().default(null),
  lastProposalAt: z.number().optional(),
  /** Lines older versions moved, read once from the journal files. */
  legacyChecked: z.boolean().optional(),
})

export type SalvageSource = z.infer<typeof sourceSchema>
type SalvageFile = z.infer<typeof fileSchema>

/** The heading the status move writes over the lines it files into a month's journal. */
export const STATUS_MOVED_HEADING = '# Status moved out of MEMORY.md'
/** A task-close line (memory-journal.ts), never a moved one. */
const JOURNAL_CLOSE_LINE = /^\s*[-*]\s+\d{4}-\d{2}-\d{2}\s+\|/

export type SalvageView = {
  id: string
  at: number
  expiresAt: number
  lines: { n: number; line: string; note: string | null }[]
} | null

export type SalvageAnswer =
  | { unreadable: true }
  | { gone: true }
  | { kept: number; already: number; declined: number; unrestorable: number }

export interface MemorySalvageDeps {
  memory: Pick<AutoMemory, 'fs' | 'paths' | 'record' | 'ensure' | 'topics'> & { rawFs?: MemoryFilesystem }
  ownerNames: () => Promise<string[]>
  now?: () => number
  changed?: (key: MemoryKey) => void
  secrets?: () => readonly string[]
}

/**
 * The candidates the next proposal lists, by hash: those listed before and left unanswered first,
 * then the rest, each group oldest line first, so a backlog never starves what was offered once.
 */
export function salvageNextProposal(sources: Record<string, SalvageSource>): string[] {
  const date = ([, source]: [string, SalvageSource]): string => salvageLineDate(source.line) ?? source.month
  return Object.entries(sources)
    .filter(([, source]) => source.state === 'candidate' || (source.state === 'expired' && source.expiries < SALVAGE.expiriesFinal))
    .sort((a, b) => Number(b[1].expiries > 0) - Number(a[1].expiries > 0) || date(a).localeCompare(date(b)))
    .slice(0, SALVAGE.perProposal)
    .map(([hash]) => hash)
}

const keyOfText = (text: string) => text.replace(/\s+/g, ' ').trim()

export class MemorySalvage {
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly now: () => number

  constructor(private readonly deps: MemorySalvageDeps) {
    this.now = deps.now ?? Date.now
  }

  private path(key: MemoryKey) {
    const paths = this.deps.memory.paths(key)
    return paths.salvage ?? join(paths.folder, '..', 'salvage', `${key}.json`)
  }

  private get stateFs() {
    return this.deps.memory.rawFs ?? this.deps.memory.fs
  }

  /** The record; null when the file is unreadable, which is never written over: what it held may
   *  be the only record of a move. Only a missing file is an empty record. */
  private async load(key: MemoryKey): Promise<SalvageFile | null> {
    let text: string | null
    try { text = await this.stateFs.readText(this.path(key)) } catch { return null }
    if (text === null) return fileSchema.parse({})
    try { return fileSchema.parse(JSON.parse(text)) } catch (error) {
      console.warn('[memory] salvage record unreadable; leaving it as it is', error)
      return null
    }
  }

  private async save(key: MemoryKey, data: SalvageFile) {
    const path = this.path(key)
    await this.stateFs.makeDirectory(join(path, '..'))
    if (!await this.stateFs.writeText(path, JSON.stringify(data))) throw new Error('salvage record not written')
  }

  /** One step at a time per project; the next waits for this one, never for its failure. */
  private serial<T>(key: MemoryKey, step: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(key) ?? Promise.resolve()).then(step)
    this.queues.set(key, run.catch(() => {}))
    return run
  }

  /** Settles once every step queued so far is done, so a quit never cuts off an answer's write. */
  settled(): Promise<void> {
    return Promise.all([...this.queues.values()]).then(() => {})
  }

  /** Notes lines the status move took into `month`'s journal; a line already known keeps its
   *  state, so a line moved again after a restore is still the restored one. */
  recordMoved(key: MemoryKey, month: string, lines: readonly string[]): Promise<void> {
    return this.serial(key, async () => {
      const data = await this.load(key)
      if (!data) return
      if (addMoved(data, month, lines, this.now()) > 0) await this.save(key, data)
    })
  }

  /** What the status move leaves in MEMORY.md: lines that read as the person deciding, and lines the
   *  person kept from a proposal, which would otherwise be moved straight out again. */
  async exempt(key: MemoryKey): Promise<(text: string) => boolean> {
    const names = await this.deps.ownerNames().catch(() => [])
    const test = salvageCandidateTest(names)
    const data = await this.serial(key, () => this.load(key)).catch(() => null)
    const kept = new Set(Object.values(data?.sources ?? {}).filter(source => source.state === 'kept' || source.state === 'kept-already-present')
      .map(source => keyOfText(factText(source.line))))
    return text => test(text) || kept.has(keyOfText(text))
  }

  /** Called from the tidy-up timer: reads lines older versions moved (once), expires a proposal left
   *  unanswered, and opens the next one when it is due. */
  async tick(keys: readonly MemoryKey[]) {
    for (const key of keys) {
      await this.serial(key, () => this.tickOne(key)).catch(error => console.warn('[memory] salvage tick failed', error))
    }
  }

  private async tickOne(key: MemoryKey) {
    const data = await this.load(key)
    if (!data) return
    const now = this.now()
    let dirty = false
    if (!data.legacyChecked) {
      for (const [month, lines] of await this.legacyMoved(key)) addMoved(data, month, lines, now)
      data.legacyChecked = true
      dirty = true
    }
    if (data.proposal && now >= data.proposal.at + SALVAGE.expiresMs) {
      for (const hash of data.proposal.hashes) {
        const source = data.sources[hash]
        if (source?.state === 'proposed') data.sources[hash] = { ...source, state: 'expired', expiries: source.expiries + 1 }
      }
      data.proposal = null
      dirty = true
    }
    if (!data.proposal && now - (data.lastProposalAt ?? -Infinity) >= SALVAGE.everyMs) {
      if (await this.classify(key, data)) dirty = true
      const hashes = salvageNextProposal(data.sources)
      if (hashes.length > 0) {
        const journal = await this.journalLines(key)
        data.proposal = { id: randomUUID(), at: now, hashes,
          notes: hashes.map(hash => salvageSupersededBy({ line: data.sources[hash]!.line, date: salvageLineDate(data.sources[hash]!.line) }, journal)) }
        for (const hash of hashes) data.sources[hash] = { ...data.sources[hash]!, state: 'proposed' }
        data.lastProposalAt = now
        dirty = true
      }
    }
    if (!dirty) return
    await this.save(key, data)
    this.deps.changed?.(key)
  }

  /** Each `moved` line becomes a candidate when it reads as the person deciding, else a final
   *  non-candidate; a candidate MEMORY.md already states again needs no offer. */
  private async classify(key: MemoryKey, data: SalvageFile): Promise<boolean> {
    const pending = Object.entries(data.sources).filter(([, source]) => source.state === 'moved' || source.state === 'candidate'
      || (source.state === 'expired' && source.expiries < SALVAGE.expiriesFinal))
    if (pending.length === 0) return false
    const test = salvageCandidateTest(await this.deps.ownerNames().catch(() => []))
    const present = memoryFactKeys(await this.deps.memory.fs.readText(this.deps.memory.paths(key).file).catch(() => null) ?? '')
    let changed = false
    for (const [hash, source] of pending) {
      const lineKey = memoryLineKey({ line: source.line, after: null })
      const state = lineKey !== null && present.has(lineKey) ? 'kept-already-present'
        : source.state === 'moved' ? (test(factText(source.line)) ? 'candidate' : 'non-candidate') : source.state
      if (state !== source.state) {
        data.sources[hash] = { ...source, state }
        changed = true
      }
    }
    return changed
  }

  private async journalFiles(key: MemoryKey): Promise<{ month: string; text: string }[]> {
    const topics = await this.deps.memory.topics(key).catch(() => [])
    const files: { month: string; text: string }[] = []
    for (const { topic, path } of topics) {
      if (!topic.startsWith(MEMORY_JOURNAL_PREFIX)) continue
      const text = await this.deps.memory.fs.readText(path).catch(() => null)
      if (text !== null) files.push({ month: topic.slice(MEMORY_JOURNAL_PREFIX.length), text })
    }
    return files
  }

  private async journalLines(key: MemoryKey): Promise<SalvageJournalLine[]> {
    return (await this.journalFiles(key)).flatMap(({ text }) => {
      const rows = text.split(/\r?\n/)
      return parseMemoryFacts(text).map(fact => ({ line: rows[fact.line]!.trimEnd(), date: fact.date }))
    })
  }

  /** Fact lines below the host's status heading in each journal file, task-close lines aside. */
  private async legacyMoved(key: MemoryKey): Promise<Map<string, string[]>> {
    const moved = new Map<string, string[]>()
    for (const { month, text } of await this.journalFiles(key)) {
      const rows = text.split(/\r?\n/)
      const heading = rows.findIndex(row => row.trim().startsWith(STATUS_MOVED_HEADING))
      if (heading === -1) continue
      const lines = parseMemoryFacts(text).filter(fact => fact.line > heading && !JOURNAL_CLOSE_LINE.test(rows[fact.line]!))
        .map(fact => rows[fact.line]!.trimEnd())
      if (lines.length > 0) moved.set(month, lines)
    }
    return moved
  }

  async view(key: MemoryKey): Promise<SalvageView> {
    const data = await this.serial(key, () => this.load(key)).catch(() => null)
    const proposal = data?.proposal
    if (!proposal) return null
    const secrets = this.deps.secrets?.() ?? []
    const shown = (line: string) => looksSecret(line, secrets) ? '内容已隐藏' : line
    return {
      id: proposal.id, at: proposal.at, expiresAt: proposal.at + SALVAGE.expiresMs,
      lines: proposal.hashes.map((hash, index) => ({ n: index + 1, line: shown(data.sources[hash]?.line ?? ''),
        note: proposal.notes[index] ? shown(proposal.notes[index]!) : null })),
    }
  }

  /** The person's answer to proposal `id`: the lines it names go back into MEMORY.md word for word
   *  (one History row the person can undo), the rest are declined. An answer in no exact form
   *  restores nothing and leaves the proposal open. */
  answer(key: MemoryKey, id: string, text: string): Promise<SalvageAnswer> {
    return this.serial(key, async () => {
      const data = await this.load(key)
      const proposal = data?.proposal
      if (!data || !proposal || proposal.id !== id) return { gone: true as const }
      const picks = parseSalvageAnswer(text, proposal.hashes.length)
      if (picks === null) return { unreadable: true as const }
      const chosen = new Set(picks.map(n => proposal.hashes[n - 1]!))
      const secrets = this.deps.secrets?.() ?? []
      const restore = proposal.hashes.filter(hash => {
        const line = data.sources[hash]?.line ?? ''
        return chosen.has(hash) && line.length <= SALVAGE.lineChars && !looksSecret(line, secrets)
      })
      const restored = new Set<string>()
      if (restore.length > 0) {
        await this.deps.memory.ensure(key)
        const { file } = this.deps.memory.paths(key)
        await this.deps.memory.record.change(key, file, { kind: 'person' }, current => {
          const present = memoryFactKeys(current)
          const added = restore.filter(hash => {
            const lineKey = memoryLineKey({ line: data.sources[hash]!.line, after: null })
            return lineKey !== null && !present.has(lineKey)
          })
          restored.clear()
          for (const hash of added) restored.add(hash)
          return { added: chainedBelow(current, added.map(hash => data.sources[hash]!.line)), removed: [] }
        })
      }
      const counts = { kept: 0, already: 0, declined: 0, unrestorable: 0 }
      for (const hash of proposal.hashes) {
        const source = data.sources[hash]
        if (!source) continue
        const state = !chosen.has(hash) ? 'declined' : !restore.includes(hash) ? 'unrestorable'
          : restored.has(hash) ? 'kept' : 'kept-already-present'
        counts[state === 'kept' ? 'kept' : state === 'kept-already-present' ? 'already' : state]++
        data.sources[hash] = { ...source, state }
      }
      data.proposal = null
      await this.save(key, data)
      this.deps.changed?.(key)
      return counts
    })
  }
}

function addMoved(data: SalvageFile, month: string, lines: readonly string[], now: number): number {
  let added = 0
  for (const line of lines) {
    const hash = salvageLineHash(month, line)
    if (data.sources[hash]) continue
    data.sources[hash] = { month, line: line.trimEnd(), movedAt: now, state: 'moved', expiries: 0 }
    added += 1
  }
  return added
}
