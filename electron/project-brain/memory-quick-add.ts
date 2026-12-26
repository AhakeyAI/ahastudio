// Ported from stablyai/orca (9632b2a32d1) src/shared/bot-memory-quick-add.ts — MIT. See THIRD_PARTY_NOTICES.md.
// A person's Quick add, as the memory panel makes it.
import { addMemoryFact, isEmptyMemoryChange, memoryChange, parseMemoryFacts, type MemoryChange } from './memory-lines.js'

/** Why a Quick add with no fact's words in it was refused. */
export const MEMORY_NO_FACT = 'memory_no_fact'

/** Whether `text` has a fact's words once written as Quick add writes it: not blank, and not only a
 *  bullet or separator ("-", ":", "–"), which would leave a fact Forget can't find. */
export function memoryFactHasWords(text: string): boolean {
  const written = addMemoryFact('', text, '2000-01-01')
  return text.trim() !== '' && Boolean(parseMemoryFacts(written)[0]?.text)
}

/** What a Quick add of `fact` asks of MEMORY.md (`file`): the new line, and whether the file
 *  already states the fact (`stated`). Throws when the add has no words or would save nothing. */
export function quickAddMemoryChange(file: string, fact: string, date: string | null, source: string | null = null): { change: MemoryChange; stated: boolean } {
  if (!memoryFactHasWords(fact)) throw new Error(MEMORY_NO_FACT)
  const next = addMemoryFact(file, fact, date, source)
  if (next === file) return { change: { added: [], removed: [] }, stated: true }
  const added = memoryChange(file, next)
  if (isEmptyMemoryChange(added)) throw new Error('memory_not_saved')
  return { change: added, stated: false }
}
