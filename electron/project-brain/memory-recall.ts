// Zero-model recall: which stored memory lines a message is about. Words are weighted by how rare
// they are among the candidate lines, so a line's date, kind prefix and length never dilute a match.
import { MEMORY_SOURCE_SEPARATOR, memoryFactRef } from './memory-lines.js'
import { keyWords } from './memory-line-words.js'

export type RecallSource = { file: string; title?: string | null; text: string; weight?: number }
export type RecallHit = { file: string; line: string; body: string; score: number }

const BULLET_DATE = /^\s*[-*]\s+(?:\d{4}-\d{2}-\d{2}(?:\s*[:\u2013\u2014-]\s*|\s+))?/
const KIND = /^(?:Rule|Prefers|Decided|Lesson|Fact)\s*[:：]\s*/i
const HAN = /^\p{Script=Han}+$/u
/** Words too common in requests to say what a message is about. */
const GENERIC = new Set(('fix add use make need want look see check file code change update new test done ok do no me my up can not please help ' +
  'should would could will get set let try run work thing some more about ' +
  '帮我 一下 这个 那个 问题 时候 需要 可以 怎么 什么 为什 如何 看看 现在 然后 还是 就是 没有 不是 修改 实现 项目 文件 代码 功能 使用 进行 如果 应该 已经 我们 一个').split(' '))
const THRESHOLD = 0.999

/** A fact's own words: no bullet, date, kind prefix, source mark or code pointer. */
export function recallBody(line: string): string {
  const body = line.replace(BULLET_DATE, '').trim()
  const at = body.lastIndexOf(MEMORY_SOURCE_SEPARATOR)
  return memoryFactRef(at > 0 ? body.slice(0, at) : body).text.replace(KIND, '').trim()
}

function recallWords(text: string): Map<string, number> {
  const words = new Map<string, number>()
  for (const word of keyWords(text)) {
    if (GENERIC.has(word) || /^[\d._-]+$/.test(word)) continue
    const han = HAN.test(word)
    if (word.length < 2) continue
    words.set(word, han || word.length === 2 ? 0.5 : 1)
  }
  return words
}

function shared(query: ReadonlyMap<string, number>, words: Iterable<string>, weigh: (word: string) => number): number {
  let total = 0
  for (const word of words) if (query.has(word)) total += weigh(word)
  return total
}

/** The stored lines `queryText` is about, best first: at most `limit`, `perFile` from one file. */
export function recallMemoryLines(
  sources: readonly RecallSource[], queryText: string | undefined,
  options: { limit?: number; perFile?: number; skip?: (body: string) => boolean } = {},
): RecallHit[] {
  const clean = queryText?.trim() ?? ''
  if (clean.length < 4 || sources.length === 0) return []
  const query = recallWords(clean)
  const queryLower = clean.toLowerCase()
  const rows: { file: string; line: string; body: string; words: Map<string, number>; boost: number; weight: number }[] = []
  for (const source of sources) {
    const stem = source.file.replace(/^memory\//, '').replace(/\.md$/i, '')
    const named = recallWords(`${source.title ?? ''} ${/^(?:journal\/|MEMORY$)/.test(stem) ? '' : stem}`)
    const boost = Math.min(1, shared(query, named.keys(), word => named.get(word)!))
    for (const raw of source.text.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#') || !/^[-*]\s/.test(line)) continue
      const body = recallBody(line)
      if (body) rows.push({ file: source.file, line, body, words: recallWords(body), boost, weight: source.weight ?? 1 })
    }
  }
  if (rows.length === 0) return []
  const seenIn = new Map<string, number>()
  for (const row of rows) for (const word of row.words.keys()) seenIn.set(word, (seenIn.get(word) ?? 0) + 1)
  const rarity = (word: string) => rows.length <= 1 ? 1 : Math.log(1 + rows.length / (seenIn.get(word) ?? 1)) / Math.log(1 + rows.length)
  const hits: RecallHit[] = []
  for (const row of rows) {
    const own = shared(query, row.words.keys(), word => row.words.get(word)! * rarity(word))
    let pointer = 0
    const { ref } = memoryFactRef(row.line)
    if (ref) {
      const path = ref.path.toLowerCase()
      const base = path.split(/[\/]/).pop() ?? path
      if (queryLower.includes(path) || (base.length >= 4 && queryLower.includes(base))) pointer = 2
      else if (ref.symbol && ref.symbol.length >= 3 && queryLower.includes(ref.symbol.toLowerCase())) pointer = 1.5
    }
    const score = (own + row.boost + pointer) * row.weight
    if (score >= THRESHOLD && !options.skip?.(row.body)) hits.push({ file: row.file, line: row.line, body: row.body, score })
  }
  hits.sort((a, b) => b.score - a.score)
  const picked: RecallHit[] = []
  const perFile = new Map<string, number>()
  const bodies = new Set<string>()
  for (const hit of hits) {
    if (picked.length >= (options.limit ?? 3)) break
    if ((perFile.get(hit.file) ?? 0) >= (options.perFile ?? 2) || bodies.has(hit.body)) continue
    bodies.add(hit.body)
    perFile.set(hit.file, (perFile.get(hit.file) ?? 0) + 1)
    picked.push(hit)
  }
  return picked
}

const CUES = [
  /以后|今后|下次|从现在起|记住|记一下|记下来|别再|不要再|不许|永远不要|一律|统一用|禁止|我们决定|就这么定|定了|改用|我(?:更)?喜欢|我习惯|我偏好|不对|错了|不是这样|我说的是|我说过|跟你说过/u,
  /\b(?:always|never|from now on|going forward|remember (?:that|to)|don'?t ever|stop doing|i prefer|we decided|that'?s wrong|i (?:said|told you)|as i said)\b/i,
]

/** Whether the person's message reads like a correction, a decision or a standing rule. */
export function looksLasting(text: string): boolean {
  const clean = text.trim()
  if (!clean || clean.startsWith('/') || clean.length > 2_000) return false
  return CUES.some(cue => cue.test(clean))
}
