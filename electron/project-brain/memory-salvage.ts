// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-memory-salvage.ts — MIT. See THIRD_PARTY_NOTICES.md.
// Salvage: the person's decisions the status move took out of MEMORY.md, offered back word for word.
// No model reads or writes them: fixed patterns pick the candidates (Orca's English ones plus Chinese
// ones), a later journal line on the same work only adds a note to one, and the person's answer is
// read by its exact forms alone.
import { createHash } from 'node:crypto'
import { keyWords, wordSimilarity } from './memory-line-words.js'
import { parseMemoryFacts } from './memory-lines.js'

const DAY_MS = 86_400_000

export const SALVAGE = {
  /** Candidates one proposal lists; "all" restores every one listed. */
  perProposal: 20,
  everyMs: 7 * DAY_MS,
  expiresMs: 14 * DAY_MS,
  /** A candidate no answer came for this many times is settled as expired. */
  expiriesFinal: 2,
  /** The longest line a restore writes, as any memory add allows. */
  lineChars: 240,
  /** Key-word overlap at which a later line is named as possibly replacing a candidate. */
  overlap: 0.5,
} as const

/** A moved line's identity: its journal month and its words as moved. A line reworded since is a
 *  new line, never this one. */
export function salvageLineHash(month: string, line: string): string {
  return createHash('sha256').update(`${month}\n${line.trimEnd()}`).digest('hex')
}

/** What the person deciding sounds like in English. A line that matches stays in MEMORY.md, so a
 *  false match only costs its bytes, while a miss moves a decision out to the journal. */
const VERBS = [
  'pick(?:s|ed)?', 'decid(?:e|es|ed)', 'chose|chos(?:e|en)|choos(?:e|es)', 'prefer(?:s|red)?', 'approv(?:e|es|ed)',
  "okayed|ok'd", 'reject(?:s|ed)?', 'declin(?:e|es|ed)', 'agree(?:s|d)?', 'confirm(?:s|ed)?',
  // Not bare "rule": "no owner rule yet" only mentions one.
  'rul(?:es|ed)', 'want(?:s|ed)?', 'said|says', 'told|tells?', 'ask(?:s|ed)?', 'sign(?:s|ed)? off', 'go(?:es)? with|went with',
]
/** Not inside a word: a name or verb counts only as a whole word ("co-owner" is not "owner"). */
const EDGE = '\\p{L}\\p{N}_-'
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const word = (pattern: string): string => `(?<![${EDGE}])(?:${pattern})(?![${EDGE}])`

/** Chinese has no spaces between words, so these match without word edges. */
const ZH_WHO = ['本人', '用户', '老板', '负责人', '我(?!们)']
const ZH_VERBS = [
  '决定', '拍板', '选择', '选了', '选定', '挑了', '定了', '同意', '批准', '认可', '确认', '否决', '拒绝', '驳回', '不同意',
  '要求', '希望', '想要', '偏好', '倾向', '喜欢', '指定', '采用', '改用', '放弃', '说', '表示',
]
const ZH_QUOTE = '["\'\\u2018\\u201c\\u300c\\u300e]'

/**
 * Whether a line reads as the person deciding, so the status move leaves it in MEMORY.md:
 * - the person named ("owner", "the person", "the user", 本人, 用户, 我, or one of `ownerNames`), then a
 *   decision verb in the same clause ("Dana picked", "本人决定", "用户选了");
 * - a decision verb, then "by" or "from" the person ("approved by Dana"), or "per" the person;
 * - the person's words after a colon ("Dana: CSV first", "本人：「先做 CSV」"), "Dana's call", or
 *   an owner rule stated ("owner rule: ...").
 * "decided" with no one named is anyone's, so never enough; "code owner" and "end user" are roles.
 */
export function salvageCandidateTest(ownerNames: readonly string[]): (text: string) => boolean {
  // Either apostrophe in a name matches both ("O'Brien", "O\u2019Brien").
  const named = ownerNames.map(name => escaped(name.trim()).replace(/['\u2019]/g, "['\u2019]")).filter(Boolean)
  const latin = named.filter(name => !/\p{Script=Han}/u.test(name))
  const han = named.filter(name => /\p{Script=Han}/u.test(name))
  const who = `(?<!code |end )${word(['owner', 'the person', 'the user', ...latin].join('|'))}`
  const verb = word(VERBS.join('|'))
  // The words between stay in one clause: no stop, semicolon, comma, colon or "|", so "asked Dana,
  // reviewer picked" is the reviewer's.
  const gap = '[^.;,:|\\n]{0,20}?'
  const zhWho = `(?:${[...ZH_WHO, ...han].join('|')})`
  const zhGap = '[^。；，、,;:：|\\n]{0,12}?'
  const tests = [
    new RegExp(`${who}${gap}${verb}`, 'iu'),
    new RegExp(`(?:${verb}|${word('go-ahead|ok|sign-off')})\\s+(?:by|from)\\s+(?:the\\s+)?${who}`, 'iu'),
    new RegExp(`${word('per')}\\s+(?:the\\s+)?${who}`, 'iu'),
    // The person's own words after a colon: quoted ("owner: 'CSV first'"), or unquoted after a
    // name ("Dana: CSV first"). An unquoted "owner:" labels whose work it is ("owner: ctx_ab12").
    new RegExp(`${who}\\s*[:：]\\s*${ZH_QUOTE}`, 'iu'),
    ...(latin.length > 0 ? [new RegExp(`${word(latin.join('|'))}\\s*[:：]\\s*\\S`, 'iu')] : []),
    new RegExp(`${who}['\\u2019]s\\s+(?:call|decision|pick|choice|rule|preference)`, 'iu'),
    // A rule stated, not one merely mentioned ("no owner rule yet").
    /\bowner rule\s*:/i,
    new RegExp(`${zhWho}${zhGap}(?:${ZH_VERBS.join('|')})`, 'u'),
    new RegExp(`(?:按|按照|根据|依照|遵照)${zhWho}(?:的)?(?:要求|意见|决定|指示|偏好|意思)`, 'u'),
    new RegExp(`${zhWho}\\s*[:：]\\s*${ZH_QUOTE}`, 'u'),
    ...(han.length > 0 ? [new RegExp(`(?:${han.join('|')})\\s*[:：]\\s*\\S`, 'u')] : []),
  ]
  return text => tests.some(test => test.test(text))
}

const REVERSAL = /\b(?:reverted|dropped|no longer|instead|canceled|cancelled|superseded)\b|撤回|撤销|回滚|放弃|不再|改为|改成|取消|作废|取代/i
const REF = /#\d{2,6}\b|\bitem\s+#?\d{2,5}\b|\b(?:ctx|dispatch)_[0-9a-z]{6,}\b|\bTASK-\d+\b/gi

function refsOf(text: string): Set<string> {
  return new Set((text.match(REF) ?? []).map(ref => ref.toLowerCase().replace(/^item\s+#?/, 'item ')))
}

export type SalvageJournalLine = { line: string; date: string | null }

/**
 * The later journal line that may replace a candidate, for its note; null when none. Later means a
 * date after the candidate's own, so a line the same day never counts. A line qualifies when it
 * names the same PR, item or task with a word of reversal, or shares half its key words. It only
 * adds a note: the person still decides.
 */
export function salvageSupersededBy(candidate: SalvageJournalLine, journal: readonly SalvageJournalLine[]): string | null {
  if (!candidate.date) return null
  const refs = refsOf(candidate.line)
  const words = keyWords(factText(candidate.line))
  const later = journal
    .filter(({ date, line }) => date !== null && date > candidate.date! && line !== candidate.line)
    .sort((a, b) => a.date!.localeCompare(b.date!))
  // The latest that qualifies, so a chain of reversals names where it ended.
  const hit = later.reverse().find(({ line }) =>
    (REVERSAL.test(line) && [...refsOf(line)].some(ref => refs.has(ref))) ||
    wordSimilarity(words, keyWords(factText(line))) >= SALVAGE.overlap)
  return hit?.line ?? null
}

export function factText(line: string): string {
  return parseMemoryFacts(line)[0]?.text ?? line.trim()
}

/** A line's date, when it opens with one. */
export function salvageLineDate(line: string): string | null {
  return parseMemoryFacts(line)[0]?.date ?? null
}

const ALL = new Set(['all', 'keep all', '全部', '全部保留', '都保留', '全保留', '全要', '都要', '全部放回', '都放回'])
const NONE = new Set(['none', 'keep none', '都不要', '全不要', '都不保留', '不保留', '不要', '都不放回', '不放回'])
const NUMBERS = /^\d+(?:(?:\s*[,，、]\s*|\s+and\s+|\s*和\s*|\s+)\d+)*$/

/**
 * The numbers the person's answer keeps, of `count` listed; null when it isn't one of the exact
 * forms, which restores nothing. The whole answer is read: "all" / 全部, "none" / 都不要, or numbers
 * apart by commas, 、, spaces, "and" or 和. Anything else, a number outside 1..count included, is
 * unreadable, so "keep all except 3" never keeps all.
 */
export function parseSalvageAnswer(text: string, count: number): number[] | null {
  const answer = text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[。.!！]$/u, '')
  if (ALL.has(answer)) return Array.from({ length: count }, (_, index) => index + 1)
  if (NONE.has(answer)) return []
  if (!NUMBERS.test(answer)) return null
  const numbers = (answer.match(/\d+/g) ?? []).map(Number)
  if (numbers.some(number => number < 1 || number > count)) return null
  return [...new Set(numbers)].sort((a, b) => a - b)
}
