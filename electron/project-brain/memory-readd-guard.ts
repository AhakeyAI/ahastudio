// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-memory-readd-guard.ts — MIT. See THIRD_PARTY_NOTICES.md.
// A conversation that rewrites MEMORY.md from what it read at its start can put back lines a tidy-up
// moved out since. At its turn end such a line is kept out of MEMORY.md and filed in
// memory/archive.md instead, unless the person's own words in that turn ask for it.
import { join } from 'node:path'
import type { MemoryFilesystem } from './memory-fs.js'
import type { MemoryHistoryRow } from './memory-history.js'
import { keyWords, lineCoverage, lineWords, wordSimilarity } from './memory-line-words.js'
import { memoryDate, parseMemoryFacts } from './memory-lines.js'
import type { MemoryRecord } from './memory-record.js'
import { appendMemoryFile, MEMORY_ARCHIVE, MEMORY_ARCHIVE_TOPIC } from './memory-topics.js'

export const READD_GUARD_MS = 14 * 24 * 60 * 60 * 1000
const SAME_LINE = 0.8
/** Share of the line's key words the person's own words must hold for the person to have asked. */
const OWNER_ASKED = 0.5

const plain = (line: string): string => {
  const text = parseMemoryFacts(line)[0]?.text ?? line
  return lineWords(text).join(' ') || text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** The lines of `added` a tidy-up moved out of MEMORY.md in the last two weeks, by their words or
 *  near enough, that `ownerWords` doesn't ask for. */
export function linesToKeepOut(added: readonly string[], history: readonly MemoryHistoryRow[], ownerWords: string, now: number): string[] {
  const moved = history
    .filter(row => row.by.kind === 'tidy-up' && row.at >= now - READD_GUARD_MS)
    .flatMap(row => row.change.removed.map(({ line }) => line))
  if (moved.length === 0) return []
  const words = new Set(moved.map(plain).filter(word => word !== ''))
  const movedWords = moved.map(keyWords)
  return added.filter(line => {
    const mine = keyWords(line)
    return (words.has(plain(line)) || movedWords.some(old => wordSimilarity(old, mine) >= SAME_LINE)) &&
      lineCoverage(parseMemoryFacts(line)[0]?.text ?? line, ownerWords) < OWNER_ASKED
  })
}

type GuardFilesystem = Pick<MemoryFilesystem, 'readText' | 'replaceText' | 'writeText' | 'makeDirectory'>

/** What a turn end keeps out of what it added, filed in the archive first so a line is never lost. */
export function readdGuard(
  fs: GuardFilesystem,
  { key, folder }: { key: string; folder: string },
  record: Pick<MemoryRecord, 'history'>,
  ownerWords: string,
  now = Date.now(),
): (added: string[]) => Promise<string[]> {
  return async added => {
    const rows = await record.history(key).catch(() => [])
    const out = linesToKeepOut(added, rows, ownerWords, now)
    return out.length > 0 && await fileKeptOutLines(fs, folder, out, memoryDate(new Date(now))) ? out : []
  }
}

/** What a turn end keeps out of the lines it added: those a change took out after `version`, back
 *  from a copy the agent read before, then what `guard` keeps out of the rest. */
export function turnEndKeepOut(
  record: Pick<MemoryRecord, 'removedSince'>,
  key: string,
  version: number,
  guard: ((added: string[]) => Promise<string[]>) | undefined,
): (added: string[]) => Promise<string[]> {
  return async added => {
    const removed = record.removedSince(key, version, added)
    const out = new Set(removed)
    const rest = added.filter(line => !out.has(line))
    return [...removed, ...(guard && rest.length > 0 ? await guard(rest) : [])]
  }
}

/** Files lines a turn end kept out into memory/archive.md, so none is lost; false when it can't. */
export async function fileKeptOutLines(fs: GuardFilesystem, folder: string, lines: readonly string[], today: string): Promise<boolean> {
  // Any write failure keeps the line in MEMORY.md: it is taken out only once it is filed.
  try {
    await fs.makeDirectory(join(folder, 'memory'))
    const marked = lines.map(line => `${line.trimEnd()} \u00b7 kept out ${today}`)
    return await appendMemoryFile(fs, join(folder, 'memory', MEMORY_ARCHIVE), MEMORY_ARCHIVE_TOPIC, marked)
  } catch (error) {
    console.warn('[memory] could not file kept-out lines', error)
    return false
  }
}
