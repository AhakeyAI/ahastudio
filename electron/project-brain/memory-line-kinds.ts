// Ported from stablyai/orca (9632b2a32d1) src/shared/bot-memory-line-kinds.ts — MIT. See THIRD_PARTY_NOTICES.md.
// What a MEMORY.md line says it is, by its first word after the date ("Rule:", "规则：", …), and
// whether an untyped line still reads like a standing instruction from the person.
import type { MemoryFact } from './memory-lines.js'

export const MEMORY_KINDS = ['rule', 'preference', 'decision', 'lesson', 'fact'] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]

export const MEMORY_KIND_WORDS: Record<MemoryKind, string> = {
  rule: 'Rule', preference: 'Prefers', decision: 'Decided', lesson: 'Lesson', fact: 'Fact',
}

const KIND_OF_WORD = new Map<string, MemoryKind>([
  ['rule', 'rule'], ['prefers', 'preference'], ['decided', 'decision'], ['lesson', 'lesson'], ['fact', 'fact'],
  ['规则', 'rule'], ['偏好', 'preference'], ['决策', 'decision'], ['经验', 'lesson'], ['事实', 'fact'],
])

const KIND_PREFIX = /^(rule|prefers|decided|lesson|fact|规则|偏好|决策|经验|事实)(?:\s*[(（]([^()（）]{1,40})[)）])?\s*[:：]\s*/i

/** A fact's kind and project scope from its leading word; null kind: an untyped line. */
export function memoryLineKind(text: string): { kind: MemoryKind | null; scope: string | null } {
  const typed = KIND_PREFIX.exec(text.trim())
  return typed
    ? { kind: KIND_OF_WORD.get(typed[1].toLowerCase()) ?? null, scope: typed[2]?.trim() || null }
    : { kind: null, scope: null }
}

/** Kinds only the person's own words may change or retire. */
export function isOwnerKind(kind: MemoryKind | null): boolean {
  return kind === 'rule' || kind === 'preference' || kind === 'decision'
}

const STANDING_WORDS = /\b(always|never|from now on|don['\u2019]?t|do not|stop|must|only|instead of|use \S+ instead)\b/i
// Han has no word boundaries: these read as standing anywhere in the line.
const STANDING_WORDS_ZH = /永远|总是|始终|禁止|一律|必须|务必|从现在起|从今以后|今后|以后都|不要|不得|不准|严禁|正式否决|而不是/

/** Words that make an instruction standing rather than one-off. */
export function hasStandingWords(text: string): boolean {
  return STANDING_WORDS.test(text) || STANDING_WORDS_ZH.test(text)
}

const OWNER_RULE_MARKS =
  /\bowner rule\b|\bfrom now on\b|\bgoing forward\b|\bfor all future\b|\binstead of\b|\buse\b[^.;]*\binstead\b|\bowner (?:said|says|wants|prefers|decided)\b|从现在起|从今以后|今后一律|以后都/i

// A standing word that starts a clause, with any Markdown or "please" around it, is shaped as a
// rule; one inside a clause ("CI never went green") is not.
const RULE_OPENING =
  /(?:^|[:;.!?,(\u2013\u2014]\s*|\s-\s+)[*_]{0,2}(?:please[*_]{0,2}\s+[*_]{0,2})?(?:always|never|don['\u2019]?t|do not|must|only|stop|from now on)(?![a-z0-9])/i
const RULE_OPENING_ZH =
  /(?:^|[:;.!?,(\u2013\u2014：；。！？，、（]\s*)[*_]{0,2}(?:请[*_]{0,2})?(?:永远|总是|始终|禁止|一律|必须|务必|从现在起|不要|别|不得|不准|严禁|正式否决)/

/** A line a status cleanup must never move: typed as the person's, marked as a rule, or opening
 *  with a standing word. */
export function isOwnerRuleLine(text: string): boolean {
  const body = text.trim().replace(/^\d{4}-\d{2}-\d{2}\s+/, '')
  return isOwnerKind(memoryLineKind(text).kind) || OWNER_RULE_MARKS.test(text) ||
    RULE_OPENING.test(body) || RULE_OPENING_ZH.test(body)
}

/** A line consolidation may only change with the person's words: the person's kinds, or an untyped
 *  line that reads like a standing instruction until it is typed. */
export function isProtectedMemoryLine(text: string): boolean {
  const { kind } = memoryLineKind(text)
  return isOwnerRuleLine(text) || (kind === null && hasStandingWords(text))
}

/** A fact no model and no tidy-up may remove or rewrite: undated (written by the person by hand,
 *  or imported as a hard constraint) or protected by its words. */
export function isProtectedMemoryFact(fact: Pick<MemoryFact, 'date' | 'text'>): boolean {
  return fact.date === null || isProtectedMemoryLine(fact.text)
}
