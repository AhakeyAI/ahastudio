// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-memory-journal.ts and
// src/main/bots/bot-memory-journal-runtime.ts — MIT. See THIRD_PARTY_NOTICES.md.
// The journal AhaStudio keeps for a project: one line in memory/journal/YYYY-MM.md each time one of
// its Workstream tasks closes (or a Swarm with no task completes), with its PRs by number. No model
// writes it and no agent needs to, so finished work stays findable after its status leaves MEMORY.md.
import { join } from 'node:path'
import type { MemoryFilesystem } from './memory-fs.js'
import { memoryDate } from './memory-lines.js'

type JournalFilesystem = Pick<MemoryFilesystem, 'readText' | 'writeText' | 'replaceText' | 'makeDirectory'>

export type JournalClose = {
  /** Unique within the project, e.g. `ws_…/TASK-3` or `swarm sw_…`. */
  ref: string
  title: string
  status: string
  closedAt: number
  /** PR links, by URL. */
  prs?: readonly string[]
  /** Where it ran (the Workstream's title), when that says more than the ref. */
  where?: string
  /** A checkout of the repository whose memory it goes into. */
  cwd: string
  /** Journaled once per month file however often its close time moves (a Swarm's last update). */
  once?: boolean
}

/** A first pass looks back this far; later ones start where the last one finished. */
export const JOURNAL_FIRST_LOOKBACK_MS = 24 * 60 * 60 * 1000

/** One field of a line: a `|` can't add a field, and no newline can split the line. */
function field(text: string, max = 200): string {
  const flat = text.replaceAll('|', '/').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** `owner/repo#7` for a PR or merge-request URL; null for anything else. */
function prRef(url: string): string | null {
  const match = /([^/\s]+\/[^/\s]+)\/(?:pull|pulls|-\/merge_requests|merge_requests)\/(\d+)/i.exec(url)
  return match ? `${match[1]}#${match[2]}` : null
}

/** The close's lines, each starting `- YYYY-MM-DD |` so a sort over all journal files is by date. */
export function journalLines(close: JournalClose): string[] {
  const date = memoryDate(new Date(close.closedAt))
  const title = field(close.title)
  // Each PR once by its full ref, so two repos' #7 stay two PRs.
  const prs = [...new Set((close.prs ?? []).flatMap(url => prRef(url) ?? []))]
  const head = `- ${date} | ${field(close.ref, 80)}`
  const tail = close.where ? ` | ${field(close.where, 80)}` : ''
  const status = field(close.status, 20)
  if (prs.length === 0) return [`${head} | ${status} | ${title}${tail}`]
  const numberOf = (ref: string) => /#(\d+)$/.exec(ref)?.[1]
  const shared = (ref: string) => prs.filter(other => numberOf(other) === numberOf(ref)).length > 1
  return prs.map(ref => {
    // Named by number, with its repo when another linked PR has the same number.
    const name = shared(ref) ? `PR ${ref}` : `PR #${numberOf(ref)}`
    return `${head} | ${status} | ${name} | ${title}${tail}`
  })
}

/** The close a line belongs to: its date and ref. A close is journaled once, all its lines in one
 *  append, so a pass that sees it again (its links changed since) adds nothing. */
function closeKey(line: string, once: boolean): string {
  const [date = '', ref = ''] = line.split(' | ')
  return once ? ref : `${date} | ${ref}`
}

/** Adds `lines` to their months' journal files, each close once; throws when a file kept changing
 *  under it, so the caller tries those lines again later. `once` keys a close by its ref alone. */
export async function appendJournalLines(fs: JournalFilesystem, folder: string, lines: readonly string[], once = false): Promise<number> {
  const months = new Map<string, string[]>()
  for (const line of lines) {
    const month = /^- (\d{4}-\d{2})-/.exec(line)?.[1]
    if (month) months.set(month, [...(months.get(month) ?? []), line])
  }
  let added = 0
  for (const [month, adding] of months) {
    const dir = join(folder, 'memory', 'journal')
    const path = join(dir, `${month}.md`)
    await fs.makeDirectory(dir)
    let done = false
    for (let attempt = 0; attempt < 3 && !done; attempt += 1) {
      const before = await fs.readText(path)
      const have = new Set((before ?? '').split(/\r?\n/).map(line => closeKey(line, once)))
      const fresh = [...new Set(adding)].filter(line => !have.has(closeKey(line, once)))
      if (fresh.length === 0) { done = true; break }
      const start = before === null ? `# Journal ${month}\n` : `${before.trimEnd()}\n`
      const next = `${start}${fresh.join('\n')}\n`
      done = before === null ? await fs.writeText(path, next, { exclusive: true }) : await fs.replaceText(path, before, next)
      added += done ? fresh.length : 0
    }
    if (!done) throw new Error(`memory/journal/${month}.md kept changing`)
  }
  return added
}

export interface MemoryJournalOptions {
  fs: JournalFilesystem
  /** Filesystem for the JSON watermark (`statePath`); defaults to `fs`. */
  stateFs?: Pick<MemoryFilesystem, 'readText' | 'writeText'>
  /** The memory a checkout's closes go into; null when it has none (not a Git repository, memory off). */
  memoryOf: (cwd: string) => Promise<{ key: string; folder: string } | null>
  changed: (key: string) => void
  /** Where the last finished pass is kept, so a restart journals what closed while it was down. */
  statePath: string
  now?: () => number
}

/** Journals closes one at a time on its own queue, each once, and catches up after a restart. */
export class MemoryJournal {
  private queue: Promise<unknown> = Promise.resolve()
  private readonly seen = new Set<string>()
  /** A close that could not be written holds the watermark back until a pass gets it in. */
  private behind = false
  private readonly now: () => number

  constructor(private readonly options: MemoryJournalOptions) {
    this.now = options.now ?? Date.now
  }

  private enqueue(step: () => Promise<void>): Promise<void> {
    const run = this.queue.then(step)
    this.queue = run.catch(() => {})
    return run.catch(error => { console.warn('[memory] journal write failed:', error) })
  }

  private id(close: JournalClose) { return close.once ? close.ref : `${close.ref}@${close.closedAt}` }

  /** One close, journaled once however often its record is written again. */
  note(close: JournalClose): Promise<void> {
    const id = this.id(close)
    if (this.seen.has(id)) return this.queue.then(() => {})
    this.seen.add(id)
    return this.enqueue(async () => {
      if (await this.write([close]) && !this.behind) await this.saveSince(this.now())
    })
  }

  /** The closes since the last finished pass (a day back the first time), journaled once each. */
  catchUp(closes: readonly JournalClose[]): Promise<void> {
    return this.enqueue(async () => {
      const startedAt = this.now()
      const since = await this.readSince() ?? startedAt - JOURNAL_FIRST_LOOKBACK_MS
      const fresh = closes.filter(close => close.closedAt >= since && !this.seen.has(this.id(close)))
      for (const close of fresh) this.seen.add(this.id(close))
      const wrote = await this.write(fresh)
      if (wrote) this.behind = false
      if (wrote) await this.saveSince(startedAt)
    })
  }

  /** Whether every close was written; one that wasn't is tried again by a later note or pass. */
  private async write(closes: readonly JournalClose[]): Promise<boolean> {
    let ok = true
    for (const close of closes) {
      try {
        const memory = await this.options.memoryOf(close.cwd)
        if (!memory) continue
        if (await appendJournalLines(this.options.fs, memory.folder, journalLines(close), close.once) > 0) this.options.changed(memory.key)
      } catch (error) {
        ok = false
        this.behind = true
        this.seen.delete(this.id(close))
        console.warn('[memory] journal line not written:', error)
      }
    }
    return ok
  }

  private async readSince(): Promise<number | null> {
    try {
      const text = await (this.options.stateFs ?? this.options.fs).readText(this.options.statePath)
      const since = text === null ? null : (JSON.parse(text) as { since?: unknown }).since
      return typeof since === 'number' && Number.isFinite(since) ? since : null
    } catch { return null }
  }

  private async saveSince(since: number) {
    try {
      await (this.options.stateFs ?? this.options.fs).writeText(this.options.statePath, JSON.stringify({ version: 1, since }))
    } catch (error) { console.warn('[memory] journal watermark not saved:', error) }
  }

  /** Everything queued so far has landed; for quit. */
  settled(): Promise<void> { return this.queue.then(() => {}) }
}
