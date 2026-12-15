// Ported from stablyai/orca (9632b2a32d1) src/shared/bot-memory-anchors.ts — MIT. See THIRD_PARTY_NOTICES.md.
// Where a fact put back into MEMORY.md goes: after the line it followed, never inside a code fence.
import { insertMemoryNonFenceLine, memoryFenceOpeners } from './memory-fences.js'

/** Whether a fact can come right after line `index`; `openers` is null for a file with no fence. */
function isAnchorLine(openers: readonly number[] | null, index: number): boolean {
  return openers === null || openers[index + 1] === -1
}

function lastNonBlank(lines: readonly string[]): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim() !== '') return index
  }
  return -1
}

/**
 * Puts facts back into `lines`, in place and one by one: after the last copy of the line it
 * followed (`after`; null: the top) that is no fence opener and no line inside a fence, else after
 * the last fact line with the same collapsed key when `keyOf` is given, else at the end; above a
 * fence that place is in.
 */
export function memoryPutBack(
  lines: string[],
  keyOf?: (raw: string) => string | null
): (line: string, after: string | null) => void {
  const found = memoryFenceOpeners(lines)
  const openers = found.some(opener => opener !== -1) ? found : null
  let byKey: Map<string, number> | null = null
  const keyIndex = (): Map<string, number> => {
    if (byKey !== null) return byKey
    byKey = new Map()
    for (let index = 0; index < lines.length; index += 1) {
      if ((openers === null || openers[index] === -1) && isAnchorLine(openers, index)) {
        const key = keyOf?.(lines[index]) ?? null
        if (key !== null) byKey.set(key, index)
      }
    }
    return byKey
  }
  const place = (after: string | null): number => {
    if (after === null) return 0
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (lines[index] === after && isAnchorLine(openers, index)) return index + 1
    }
    const afterKey = keyOf?.(after) ?? null
    if (afterKey !== null) {
      const matched = keyIndex().get(afterKey)
      if (matched !== undefined) return matched + 1
    }
    return lastNonBlank(lines) + 1
  }
  return (line, after) => {
    const wanted = place(after)
    const at = openers === null || openers[wanted] === -1 ? wanted : openers[wanted]
    lines.splice(at, 0, line)
    if (openers !== null) insertMemoryNonFenceLine(openers, at)
    if (byKey !== null) {
      for (const [key, index] of byKey) {
        if (index >= at) byKey.set(key, index + 1)
      }
      const lineKey = keyOf?.(line) ?? null
      if (lineKey !== null && at >= (byKey.get(lineKey) ?? -1)) byKey.set(lineKey, at)
    }
  }
}
