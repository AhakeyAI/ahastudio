// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-memory-tidy-up-draft.ts and
// bot-memory-tidy-up-groups.ts — MIT. See THIRD_PARTY_NOTICES.md.
// A tidy-up's draft: the new MEMORY.md, lines to file into memory/<topic>.md, and the lines a newer
// one replaced. Checked against the file the run read, then written onto the files as they are now,
// so a conversation's newer change wins.
import { isProtectedMemoryFact } from './memory-line-kinds.js'
import {
  applyMemoryChange, countMemoryLines, MEMORY_INDEX_LINE_CAP, memoryChange, memoryFactKeys, memoryLineKey, mergeMemoryChanges,
  parseMemoryFacts, type MemoryChange,
} from './memory-lines.js'
import { looksSecret } from './memory-secrets.js'
import { MEMORY_TOPIC_NAME } from './memory-topics.js'
import {
  TIDY_UP_ARCHIVE, TIDY_UP_FAILURES, TIDY_UP_INDEX_BLOCK, TIDY_UP_MAX_FILED, TIDY_UP_MAX_NEW_FACTS, TIDY_UP_REPLACED_BLOCK,
  TIDY_UP_TARGET_FACTS, type TidyUpSummary,
} from './tidy-up.js'

/** A draft that no longer fits the file: nothing is written. */
export class TidyUpRefused extends Error {}

export type TidyUpDraft = { index: string; topics: Map<string, string[]>; replaced: string[] }

/** What a checked draft or ops do: the change to MEMORY.md as the run read it, and where the lines it
 *  takes out go. */
export type TidyUpPlan = {
  change: MemoryChange
  /** The draft's line for each fact it keeps, by key, which a repeated fact is merged into. */
  kept: Map<string, string>
  topics: Map<string, string[]>
  /** Keys of the lines filed into a topic, which the archive doesn't take. */
  filed: Set<string>
  replaced: Set<string>
  merged?: Set<string>
  retired?: Map<string, string>
  learned?: Set<string>
  merges?: number
  /** The lines of each fact they take out, as written, which the live file must still have exactly. */
  groups?: Map<string, string[]>
}

export const keyOf = (line: string): string | null => memoryLineKey({ line, after: null })
export const keysOf = (lines: readonly string[]): Set<string> => new Set(lines.flatMap(line => keyOf(line) ?? []))

/** Whether `file` still has exactly `groups`' lines for each fact, as written. */
export function liveGroupsMatch(groups: ReadonlyMap<string, readonly string[]>, file: string): boolean {
  const live = new Map<string, string[]>()
  for (const line of file.split(/\r?\n/)) {
    const key = keyOf(line)
    if (key !== null && groups.has(key)) live.set(key, [...(live.get(key) ?? []), line.trimEnd()])
  }
  return [...groups].every(([key, lines]) => JSON.stringify([...(live.get(key) ?? [])].sort()) === JSON.stringify([...lines]))
}

/** The blocks the run replied with; null without a MEMORY.md block. A later block of a name wins. */
export function tidyUpDraft(reply: string): TidyUpDraft | null {
  const blocks = new Map<string, string[]>()
  let open: { name: string; lines: string[] } | null = null
  for (const line of reply.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (open && trimmed === `END ${open.name}`) { blocks.set(open.name, open.lines); open = null }
    else if (open) open.lines.push(line)
    else if (trimmed.startsWith('BEGIN ')) open = { name: trimmed.slice('BEGIN '.length).trim(), lines: [] }
  }
  const index = blocks.get(TIDY_UP_INDEX_BLOCK)
  if (!index) return null
  const nonBlank = (lines: readonly string[]) => lines.map(line => line.trimEnd()).filter(line => line.trim() !== '')
  const topics = new Map<string, string[]>()
  for (const [name, lines] of blocks) {
    const topic = /^memory\/(.+)\.md$/.exec(name)?.[1]
    if (topic !== undefined) topics.set(topic, nonBlank(lines))
  }
  return { index: `${index.join('\n').trimEnd()}\n`, topics, replaced: nonBlank(blocks.get(TIDY_UP_REPLACED_BLOCK) ?? []) }
}

/**
 * The host's checks on a draft against the MEMORY.md the run read: what it will do, or why nothing
 * will. Secret-looking new lines are dropped, and undated or the person's protected lines are never
 * taken out.
 */
export function checkTidyUpDraft(before: string, draft: TidyUpDraft): { plan: TidyUpPlan } | { refused: string } {
  if ([...draft.topics.keys()].some(name => name === TIDY_UP_ARCHIVE || !MEMORY_TOPIC_NAME.test(name))) {
    return { refused: TIDY_UP_FAILURES.badTopic }
  }
  const secret = new Set(memoryChange(before, draft.index).added.map(({ line }) => line).filter(line => looksSecret(line)))
  const index = draft.index.split('\n').filter(line => !secret.has(line)).join('\n')
  const lineOf = new Map(before.split(/\r?\n/).flatMap(line => {
    const key = keyOf(line)
    return key === null ? [] : [[key, line.trimEnd()] as const]
  }))
  const topics = new Map<string, string[]>()
  for (const [name, lines] of draft.topics) {
    const copied = lines.map((line, at) => at === 0 && line.startsWith('# ') ? line : lineOf.get(keyOf(line) ?? ''))
    if (copied.some(line => line === undefined)) return { refused: TIDY_UP_FAILURES.notCopied }
    topics.set(name, copied.filter((line): line is string => line !== undefined))
  }
  const unfiled = new Set<string>()
  const replacing = keysOf(draft.replaced)
  const filing = (lines: string[]) => lines.filter(line => !line.startsWith('# '))
  let room = TIDY_UP_MAX_FILED - [...topics.values()].filter(lines => filing(lines).length > 0).length
  if (room < 0) return { refused: TIDY_UP_FAILURES.tooManyFiled }
  for (const [name, lines] of topics) {
    const body = filing(lines)
    const take = Math.min(body.length, room + 1)
    room -= Math.max(take - 1, 0)
    for (const key of keysOf(body.slice(take))) if (!replacing.has(key)) unfiled.add(key)
    topics.set(name, [...lines.slice(0, lines.length - body.length), ...body.slice(0, take)])
  }
  const filedLines = [...topics.values()].flat()
  const diff = memoryChange(before, index)
  // History can't keep a secret for Undo, so a secret-looking line stays for the person, like their own.
  const fixed = keysOf([
    ...parseMemoryFacts(before).filter(isProtectedMemoryFact).map(fact => `- ${fact.text}`),
    ...before.split(/\r?\n/).filter(line => keyOf(line) !== null && looksSecret(line)),
  ])
  const change = {
    added: diff.added,
    removed: diff.removed.filter(({ line }) => {
      const key = keyOf(line) ?? ''
      return !fixed.has(key) && !unfiled.has(key)
    }),
  }
  const filed = keysOf(filedLines)
  const archived = change.removed.filter(({ line }) => !filed.has(keyOf(line) ?? ''))
  const facts = parseMemoryFacts(before).length
  if (archived.length > Math.max(Math.ceil(facts / 5), facts - TIDY_UP_TARGET_FACTS)) return { refused: TIDY_UP_FAILURES.tooManyRemoved }
  if (change.added.length > change.removed.length + TIDY_UP_MAX_NEW_FACTS) return { refused: TIDY_UP_FAILURES.tooManyAdded }
  const kept = new Map(index.split('\n').flatMap(line => {
    const key = keyOf(line)
    return key === null ? [] : [[key, line] as const]
  }))
  const plan: TidyUpPlan = { change, kept, topics, filed, replaced: keysOf(draft.replaced) }
  const lines = countMemoryLines(applyMemoryChange(before, writerChange(plan, before)))
  if (lines > MEMORY_INDEX_LINE_CAP && lines >= countMemoryLines(before)) return { refused: TIDY_UP_FAILURES.tooLong }
  return { plan }
}

/** The plan's change for MEMORY.md as it is now, inside the memory writer: refused when a line it
 *  takes out changed or went since the run read it (a conversation's newer correction wins). */
export function tidyUpChangeFor(plan: TidyUpPlan, file: string): MemoryChange {
  const live = memoryFactKeys(file)
  if (plan.change.removed.some(({ line }) => !live.has(keyOf(line) ?? ''))) throw new TidyUpRefused(TIDY_UP_FAILURES.changed)
  if (plan.groups && !liveGroupsMatch(plan.groups, file)) throw new TidyUpRefused(TIDY_UP_FAILURES.changed)
  const change = writerChange(plan, file)
  const lines = countMemoryLines(applyMemoryChange(file, change))
  if (lines > MEMORY_INDEX_LINE_CAP && lines > countMemoryLines(file)) throw new TidyUpRefused(TIDY_UP_FAILURES.tooLong)
  return change
}

/** The plan's change on `file`: a fact the file states more than once is merged into the draft's line. */
function writerChange(plan: TidyUpPlan, file: string): MemoryChange {
  const removing = keysOf(plan.change.removed.map(({ line }) => line))
  const seen = new Map<string, number>()
  const anchors = new Map<string, string | null>()
  let previous: string | null = null
  for (const line of file.split(/\r?\n/)) {
    const key = keyOf(line)
    if (key !== null) {
      seen.set(key, (seen.get(key) ?? 0) + 1)
      if (!anchors.has(key)) anchors.set(key, previous)
    }
    previous = line.trim() === '' ? previous : line
  }
  const repeated = [...seen].flatMap(([key, count]) => {
    const line = plan.kept.get(key)
    return count > 1 && line !== undefined && !removing.has(key) ? [{ line, after: anchors.get(key) ?? null }] : []
  })
  return mergeMemoryChanges(plan.change, { added: repeated, removed: repeated })
}

/** Each memory/ file the change writes, with the lines it gets: a line MEMORY.md loses goes to its
 *  topic or, marked moved, merged, retired or replaced, to the archive. */
export function tidyUpFileLines(plan: TidyUpPlan, removed: MemoryChange['removed'], today: string): Map<string, string[]> {
  const files = new Map(plan.topics)
  const inTopics = new Set([...plan.topics.values()].flat().map(line => line.trimEnd()))
  const archived = removed.flatMap(({ line }) => {
    const key = keyOf(line)
    if (key === null || (plan.filed.has(key) && inTopics.has(line.trimEnd()))) return []
    if (plan.merged?.has(key)) return [`${line.trimEnd()} \u00b7 merged ${today}`]
    const retired = plan.retired?.get(key)
    if (retired) return [`${line.trimEnd()} \u00b7 retired (${retired}) ${today}`]
    if (!plan.replaced.has(key)) return [`${line.trimEnd()} \u00b7 moved ${today}`]
    const [fact] = parseMemoryFacts(line)
    return [`- ${fact?.date ? `${fact.date} ` : ''}~~${fact?.text ?? line}~~ \u00b7 replaced ${today}`]
  })
  if (archived.length > 0) files.set(TIDY_UP_ARCHIVE, [...(files.get(TIDY_UP_ARCHIVE) ?? []), ...archived])
  return files
}

const POINTER = /memory\/[a-z0-9-]+\.md/
const factText = (line: string) => parseMemoryFacts(line)[0]?.text ?? line.trim()

/** What a tidy-up changed, for its summary. */
export function tidyUpSummaryOf(plan: TidyUpPlan, asked: MemoryChange, made: MemoryChange, written: ReadonlyMap<string, number>):
  Pick<TidyUpSummary, 'learned' | 'replaced' | 'filed' | 'moved' | 'merged'> {
  const removed = made.removed.flatMap(({ line }) => {
    const key = keyOf(line)
    return key === null ? [] : [{ key, line }]
  })
  const askedRemoved = keysOf(asked.removed.map(({ line }) => line))
  return {
    learned: made.added.flatMap(({ line }) => {
      const learned = plan.learned ? plan.learned.has(keyOf(line) ?? '') : !POINTER.test(line) && !askedRemoved.has(keyOf(line) ?? '')
      return learned ? [factText(line)] : []
    }),
    replaced: removed.flatMap(({ key, line }) => (plan.replaced.has(key) ? [factText(line)] : [])),
    filed: [...plan.topics].flatMap(([topic, lines]) => {
      const gone = [...keysOf(lines)].filter(key => removed.some(line => line.key === key))
      const count = Math.max(written.get(topic) ?? 0, gone.length)
      return count > 0 && topic !== TIDY_UP_ARCHIVE ? [{ topic, count }] : []
    }),
    moved: removed.filter(({ key }) => !plan.filed.has(key) && !plan.replaced.has(key) && !plan.merged?.has(key)).length,
    merged: plan.merges ?? asked.added.filter(({ line }) => askedRemoved.has(keyOf(line) ?? '')).length,
  }
}
