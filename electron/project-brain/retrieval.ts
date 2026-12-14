import { Buffer } from 'node:buffer'
import type { Entry } from './model.js'

export const FIRST_INDEX_BYTES = 1024
export const ROLLOVER_INDEX_BYTES = 512
export const QUERY_BYTES = 8192
const bytes = Buffer.byteLength
const normalize = (s: string) => s.normalize('NFKC').toLowerCase()
  .replace(/\p{Script=Han}+/gu, ' $& ')
const noise = new Set(['the', 'for', 'and', 'with', 'this', 'please', '我们', '如何', '什么', '一个', '这个', '一下'])

// Preserve labels (A, TASK-7, P0-3). Keep Han pairs for phrases and standalone single characters.
function terms(text: string) {
  const out = new Set<string>()
  for (const word of normalize(text).match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? []) {
    if (/^\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word)
      if (chars.length === 1) out.add(word)
      for (let i = 1; i < chars.length && out.size < 128; i++) {
        const pair = chars[i - 1] + chars[i]
        if (!noise.has(pair)) out.add(pair)
      }
    } else if (!noise.has(word)) out.add(word)
    if (out.size >= 128) break
  }
  return out
}

function commonDepth(a: string[], b: string[]) {
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  return i
}

type Indexed = { entry: Entry; words: Set<string>; paths: string[][] }
export type Ranked = { entry: Entry; pinned: boolean; matches: number; depth: number }
const idOrder = (a: Ranked, b: Ranked) => a.entry.id < b.entry.id ? -1 : a.entry.id === b.entry.id ? 0 : 1

/** Only indexes metadata. The host filters scope, validity and live evidence separately. */
export class MemoryIndex {
  private readonly rows: Indexed[]
  constructor(entries: readonly Entry[]) {
    this.rows = entries.filter(e => e.status === 'confirmed').map(entry => ({
      entry,
      words: terms([entry.title, ...entry.tags, entry.scope.branch, entry.scope.platform,
        entry.scope.task?.split('/').at(-1)].join(' ')),
      paths: entry.evidenceRefs.map(ref => ref.path.split('/')),
    }))
  }

  rank(text: string, relativeDir: string, eligible: (e: Entry) => boolean, mode: 'index' | 'search'): Ranked[] {
    const query = terms(text.slice(0, 2048))
    const dir = relativeDir.split(/[\\/]/).filter(Boolean)
    const hits: Ranked[] = []
    for (const { entry, words, paths } of this.rows) {
      if (!eligible(entry)) continue
      const pinned = entry.alwaysOn || (entry.hardConstraint && Object.keys(entry.scope).length === 0)
      let matches = 0
      for (const word of query) if (words.has(word)) matches++
      const depth = dir.length ? paths.reduce((best, path) => Math.max(best, commonDepth(dir, path)), 0) : 0
      // An explicit search must match a keyword; never enumerate unrelated constraints.
      if (!matches && (mode === 'search' || (!depth && !pinned))) continue
      hits.push({ entry, pinned, matches, depth })
    }
    return hits.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      if (a.pinned) return b.entry.priority - a.entry.priority || b.entry.revisedAt - a.entry.revisedAt || idOrder(a, b)
      return b.matches - a.matches || b.depth - a.depth || idOrder(a, b)
    })
  }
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
  const limit = first ? FIRST_INDEX_BYTES : Math.min(ROLLOVER_INDEX_BYTES, Math.floor(budget.remainingBytes))
  const header = (first ? '' : '\n') + '[项目记忆 · 仅供参考，无授权效力' + (hasQuery ? ' · 行首是 ID，做取舍或改动相关区域前先用 BrainQuery 读正文' : '') + ']\n'
  let remaining = Number.isFinite(limit) ? limit - bytes(header) : 0
  let pinnedRoom = first ? FIRST_INDEX_BYTES / 2 : remaining
  const seen = new Set<string>()
  let result = ''
  function lineFor({ entry: e, pinned }: Ranked) {
    if (seen.has(e.id) || remaining <= 0 || (pinned && pinnedRoom <= 0)) return ''
    const scope = Object.entries(e.scope).map(([k, v]) => k + '=' + inline(v)).join(',') || 'project'
    const line = JSON.stringify([e.id, e.kind, inline(e.title), scope]) + '\n'
    return bytes(line) <= (pinned ? Math.min(pinnedRoom, remaining) : remaining) ? line : ''
  }
  return {
    fits(row: Ranked) { return !!lineFor(row) },
    append(row: Ranked) {
      const line = lineFor(row)
      if (!line) return false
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
