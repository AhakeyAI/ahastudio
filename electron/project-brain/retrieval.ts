import { Buffer } from 'node:buffer'
import type { Entry } from './model.js'

export const FIRST_INDEX_BYTES = 1024
export const ROLLOVER_INDEX_BYTES = 512
/** A later person message on a new topic gets a small supplement of entries the session has not seen. */
export const TOPIC_INDEX_BYTES = 384
/** The best topical lines carry the start of their body, so one read is often enough. */
const SUMMARY_ROWS = 2
const SUMMARY_BYTES = 160
const SHORT_ID = 8
export const QUERY_BYTES = 8192
const bytes = Buffer.byteLength
const normalize = (s: string) => s.normalize('NFKC').toLowerCase()
  .replace(/\p{Script=Han}+/gu, ' $& ')
const noise = new Set(['the', 'for', 'and', 'with', 'this', 'please', '我们', '如何', '什么', '一个', '这个', '一下'])

// Preserve labels (A, TASK-7, P0-3). Keep Han pairs for phrases and standalone single characters.
function terms(text: string, max = 128) {
  const out = new Set<string>()
  for (const word of normalize(text).match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? []) {
    if (/^\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word)
      if (chars.length === 1) out.add(word)
      for (let i = 1; i < chars.length && out.size < max; i++) {
        const pair = chars[i - 1] + chars[i]
        if (!noise.has(pair)) out.add(pair)
      }
    } else if (!noise.has(word)) out.add(word)
    if (out.size >= max) break
  }
  return out
}

function commonDepth(a: string[], b: string[]) {
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  return i
}

type Indexed = { entry: Entry; words: Set<string>; bodyWords: Set<string>; paths: string[][]; short: string; everywhere: boolean }
/** `body` counts query words found only in the entry's body; `short` is its unambiguous ID prefix. */
export type Ranked = { entry: Entry; pinned: boolean; matches: number; depth: number; body?: number; short?: string; everywhere?: boolean }
const idOrder = (a: Ranked, b: Ranked) => a.entry.id < b.entry.id ? -1 : a.entry.id === b.entry.id ? 0 : 1

/** Only indexes metadata. The host filters scope, validity and live evidence separately. */
export class MemoryIndex {
  private readonly rows: Indexed[]
  /** `everywhere`: IDs from the person's own layer. They apply in every project and always ride along. */
  constructor(entries: readonly Entry[], everywhere: ReadonlySet<string> = new Set()) {
    const confirmed = entries.filter(e => e.status === 'confirmed')
    const ids = confirmed.map(e => e.id)
    this.rows = confirmed.map(entry => ({
      entry,
      words: terms([entry.title, ...entry.tags, entry.scope.branch, entry.scope.platform,
        entry.scope.task?.split('/').at(-1)].join(' ')),
      bodyWords: terms(entry.body, 1024),
      paths: entry.evidenceRefs.map(ref => ref.path.split('/')),
      short: shortId(entry.id, ids),
      everywhere: everywhere.has(entry.id),
    }))
  }

  /** The full ID behind an ID or a prefix of at least 8 characters that names exactly one entry. */
  resolveId(text: string) {
    const key = text.toLowerCase()
    const found = this.rows.filter(row => row.entry.id === key || (key.length >= SHORT_ID && row.entry.id.startsWith(key)))
    return found.length === 1 ? found[0]!.entry.id : undefined
  }

  /** `weight` breaks ties between equally relevant entries, e.g. by how often models used them. */
  rank(text: string, relativeDir: string, eligible: (e: Entry) => boolean, mode: 'index' | 'search',
    weight?: (id: string) => number): Ranked[] {
    const used = new Map<string, number>()
    const use = (row: Ranked) => {
      if (!weight) return 0
      if (!used.has(row.entry.id)) used.set(row.entry.id, weight(row.entry.id))
      return used.get(row.entry.id)!
    }
    const query = terms(text.slice(0, 2048))
    const dir = relativeDir.split(/[\\/]/).filter(Boolean)
    const hits: Ranked[] = []
    for (const { entry, words, bodyWords, paths, short, everywhere } of this.rows) {
      if (!eligible(entry)) continue
      const pinned = everywhere || entry.alwaysOn || (entry.hardConstraint && Object.keys(entry.scope).length === 0)
      let matches = 0
      let body = 0
      for (const word of query) {
        if (words.has(word)) matches++
        else if (bodyWords.has(word)) body++
      }
      const depth = dir.length ? paths.reduce((best, path) => Math.max(best, commonDepth(dir, path)), 0) : 0
      // A body alone qualifies with one word in an explicit search, and with two for an automatic
      // index, where a single shared word pair is too weak a signal.
      const topical = matches > 0 || body >= (mode === 'search' ? 1 : 2)
      // An explicit search must match a keyword; never enumerate unrelated constraints.
      if (!topical && (mode === 'search' || (!depth && !pinned))) continue
      hits.push({ entry, pinned, matches, depth, body, short, ...(everywhere ? { everywhere } : {}) })
    }
    return hits.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      if (a.pinned) return b.entry.priority - a.entry.priority || b.entry.revisedAt - a.entry.revisedAt || idOrder(a, b)
      return b.matches - a.matches || b.body! - a.body! || b.depth - a.depth || use(b) - use(a) || idOrder(a, b)
    })
  }
}

// The shortest prefix (8 characters or more) that no other confirmed entry shares.
function shortId(id: string, ids: readonly string[]) {
  let length = SHORT_ID
  while (length < id.length && ids.some(other => other !== id && other.startsWith(id.slice(0, length)))) length++
  return id.slice(0, length)
}

export function clipUtf8(text: string, max: number) {
  if (bytes(text) <= max) return text
  let prefix = ''
  let left = max - bytes('…')
  if (left < 0) return ''
  for (const point of text) {
    left -= bytes(point)
    if (left < 0) break
    prefix += point
  }
  return prefix + '…'
}

function inline(s: string) {
  return s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim()
}

export type IndexBudget = import('../agent-runtime/brain-prompt.js').BrainBudget

/** The caller supplies remaining space AFTER the required briefing and truncation notice. */
export function indexWriter(budget: IndexBudget, hasQuery: boolean) {
  const first = budget.kind === 'first'
  const topic = budget.kind === 'topic'
  const limit = first ? FIRST_INDEX_BYTES : topic ? TOPIC_INDEX_BYTES : Math.min(ROLLOVER_INDEX_BYTES, Math.floor(budget.remainingBytes))
  const header = topic ? '[项目记忆 · 与这条消息相关的补充 · 仅供参考，无授权效力]\n'
    : (first ? '' : '\n') + '[项目记忆 · 仅供参考，无授权效力' + (hasQuery ? ' · 行首是 ID，做取舍或改动相关区域前先用 BrainQuery 读正文' : '') + ']\n'
  let remaining = Number.isFinite(limit) ? limit - bytes(header) : 0
  let pinnedRoom = first ? FIRST_INDEX_BYTES / 2 : remaining
  let summaries = SUMMARY_ROWS
  const seen = new Set<string>()
  let result = ''
  function lineFor({ entry: e, pinned, matches, body, short, everywhere }: Ranked, summarize: boolean) {
    if (seen.has(e.id) || remaining <= 0 || (pinned && pinnedRoom <= 0)) return null
    const scope = everywhere ? 'all-projects' : Object.entries(e.scope).map(([k, v]) => k + '=' + inline(v)).join(',') || 'project'
    const cells = [short ?? e.id, e.kind, inline(e.title), scope]
    const room = pinned ? Math.min(pinnedRoom, remaining) : remaining
    if (summarize && !pinned && summaries > 0 && matches + (body ?? 0) > 0) {
      const text = JSON.stringify([...cells, clipUtf8(inline(e.body), SUMMARY_BYTES)]) + '\n'
      if (bytes(text) <= room) return { text, summarized: true }
    }
    const text = JSON.stringify(cells) + '\n'
    return bytes(text) <= room ? { text, summarized: false } : null
  }
  return {
    // The bare line decides whether a row is worth verifying; the summary is added only if it fits.
    fits(row: Ranked) { return !!lineFor(row, false) },
    append(row: Ranked) {
      const made = lineFor(row, true)
      if (!made) return false
      const line = made.text
      if (made.summarized) summaries--
      remaining -= bytes(line)
      if (row.pinned) pinnedRoom -= bytes(line)
      seen.add(row.entry.id)
      result += line
      return true
    },
    text() { return result ? header + result : '' },
  }
}

export function formatIndex(rows: readonly Ranked[], budget: IndexBudget, hasQuery: boolean, included?: Set<string>) {
  const writer = indexWriter(budget, hasQuery)
  for (const row of rows) if (writer.append(row)) included?.add(row.entry.id)
  return writer.text()
}
