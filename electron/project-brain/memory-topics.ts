// Ported from stablyai/orca (9632b2a32d1) src/shared/bots/bot-memory-archive.ts and tidyUpFileText in
// src/main/bots/bot-memory-tidy-up-draft.ts — MIT. See THIRD_PARTY_NOTICES.md.
// memory/<topic>.md files: details MEMORY.md points at, the archive, and the monthly journal.
import { join } from 'node:path'
import type { MemoryFilesystem } from './memory-fs.js'

/** The topic that keeps the lines tidy-ups and turn ends leave out of MEMORY.md. */
export const MEMORY_ARCHIVE_TOPIC = 'archive'
export const MEMORY_ARCHIVE = `${MEMORY_ARCHIVE_TOPIC}.md`
export const MEMORY_TOPIC_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
export const MEMORY_JOURNAL_NAME = /^\d{4}-\d{2}$/

/** The file a topic lives in; null for a name that is not a topic. */
export function memoryTopicPath(folder: string, topic: string): string | null {
  return MEMORY_TOPIC_NAME.test(topic) ? join(folder, 'memory', `${topic}.md`) : null
}

export function memoryJournalPath(folder: string, month: string): string | null {
  return MEMORY_JOURNAL_NAME.test(month) ? join(folder, 'memory', 'journal', `${month}.md`) : null
}

export const MEMORY_JOURNAL_PREFIX = 'journal/'
/** A name MemoryRead and the panel accept: a topic, or a month's journal as `journal/YYYY-MM`. */
export const MEMORY_READ_NAME = /^(?:[a-z0-9][a-z0-9-]{0,39}|journal\/\d{4}-\d{2})$/

/** The file a readable name lives in (topic or journal month); null for anything else. Writes use
 *  `memoryTopicPath`, so an agent can never file a line into the journal itself. */
export function memoryReadPath(folder: string, name: string): string | null {
  return name.startsWith(MEMORY_JOURNAL_PREFIX)
    ? memoryJournalPath(folder, name.slice(MEMORY_JOURNAL_PREFIX.length))
    : memoryTopicPath(folder, name)
}

/** `text` with the `lines` it lacks appended under a heading; null when it has them all. */
export function memoryFileText(name: string, text: string | null, lines: readonly string[]): string | null {
  const have = new Set((text ?? '').split(/\r?\n/).map(line => line.trim()))
  const adding = lines.filter((line, at) => !have.has(line.trim()) && !(at === 0 && text !== null && line.startsWith('# ')))
  if (adding.length === 0) return null
  const heading = adding[0].startsWith('# ') ? '' : `# ${name === MEMORY_ARCHIVE_TOPIC ? 'Archive' : name}\n`
  const start = text === null ? heading : `${text.trimEnd()}\n`
  return `${start}${adding.join('\n')}\n`
}

/** Appends `lines` to a memory file, guarded against concurrent writers; false when every try lost. */
export async function appendMemoryFile(
  fs: Pick<MemoryFilesystem, 'readText' | 'replaceText' | 'writeText' | 'makeDirectory'>,
  path: string,
  name: string,
  lines: readonly string[],
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await fs.readText(path)
    const next = memoryFileText(name, before, lines)
    if (next === null) return true
    const wrote = before === null
      ? await fs.writeText(path, next, { exclusive: true })
      : await fs.replaceText(path, before, next)
    if (wrote) return true
  }
  return false
}
