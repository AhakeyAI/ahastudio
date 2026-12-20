// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-memory-line-words.ts — MIT. See THIRD_PARTY_NOTICES.md.
// How alike two memory lines are by their key words, so a line a tidy-up moved can't come back
// renamed at a turn end. Han runs split into single characters and pairs, as retrieval.ts does.

const STOPWORDS = new Set(
  ('a an the and or but of to in on at for by with from as is are was were be been being it its this that these those then than so if into over under via per their they them our we you your i he she his her has have had also just there here which who what when where how all any each every one ' +
    '的 了 是 在 和 与 及 或 也 都 就 要 把 被 我 你 他 她 它 们 这 那 个 一 有 不 我们 你们 他们 这个 那个 一个 一下 如何 什么').split(' ')
)

const HAN = /^\p{Script=Han}+$/u

export function lineWords(text: string): string[] {
  const words = text.toLowerCase().replace(/\u2019/g, "'").replace(/\p{Script=Han}+/gu, ' $& ')
    .match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) ?? []
  return words.flatMap(word => {
    if (!HAN.test(word)) return [word]
    const chars = Array.from(word)
    if (chars.length === 1) return chars
    const pairs: string[] = []
    for (let index = 1; index < chars.length; index += 1) pairs.push(chars[index - 1] + chars[index])
    return [...chars, ...pairs]
  })
}

/** A word's plain stem, so "merged" and "merges" read as "merge". */
function stem(word: string): string {
  return HAN.test(word) ? word : word.replace(/(?:'s|ing|ed|es|s)$/, '') || word
}

export const keyWords = (text: string): Set<string> =>
  new Set(lineWords(text).filter(word => !STOPWORDS.has(word)).map(stem))

/** Jaccard similarity of two key-word sets. */
export function wordSimilarity(x: ReadonlySet<string>, y: ReadonlySet<string>): number {
  if (x.size === 0 || y.size === 0) return 0
  const shared = [...x].filter(word => y.has(word)).length
  return shared / (x.size + y.size - shared)
}

/** How much of `line`'s key words `words` holds: 1 when every one is there. A line with no key
 *  words counts as held only when `words` contains it whole. */
export function lineCoverage(line: string, words: string): number {
  const wanted = keyWords(line)
  if (wanted.size === 0) {
    const whole = line.replace(/\s+/g, ' ').trim().toLowerCase()
    return whole !== '' && words.replace(/\s+/g, ' ').toLowerCase().includes(whole) ? 1 : 0
  }
  const have = keyWords(words)
  const text = words.toLowerCase()
  const held = (word: string): boolean =>
    have.has(word) || ([...word].some(char => char.charCodeAt(0) > 127) && text.includes(word))
  return [...wanted].filter(held).length / wanted.size
}
