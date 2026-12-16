// One-time, read-only import of confirmed Project Brain entries (brain.json v1/v2/v3) into MEMORY.md.
// The old file is only read: never written, migrated, renamed or deleted.
import { readFile } from 'node:fs/promises'
import { memoryDate } from './memory-lines.js'
import { looksSecret } from './memory-secrets.js'

/** The store Project Brain kept the person's cross-project preferences in. */
export const USER_LAYER_ID = '00000000-0000-4000-8000-000000000001'

const KIND_WORD: Record<string, string> = {
  decision: 'Decided', rejection: 'Decided', preference: 'Prefers', experience: 'Lesson', pointer: 'Fact',
}
const LINE_LIMIT = 400

type LegacyEntry = {
  id?: unknown; revision?: unknown; status?: unknown; kind?: unknown; title?: unknown; body?: unknown
  hardConstraint?: unknown; expiresAt?: unknown; confirmedAt?: unknown; revisedAt?: unknown
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
const clip = (text: string) => (text.length > LINE_LIMIT ? `${text.slice(0, LINE_LIMIT - 1)}…` : text)

/** The latest revision of each entry that is confirmed and not expired, as MEMORY.md lines: hard
 *  constraints undated (`Rule:`, person-owned), the rest dated by their confirmation. */
export function legacyBrainLines(raw: unknown, now: number, secrets: readonly string[] = []): string[] {
  const entries = (raw as { entries?: unknown })?.entries
  if (!Array.isArray(entries)) return []
  const latest = new Map<string, LegacyEntry>()
  for (const entry of entries as LegacyEntry[]) {
    if (typeof entry?.id !== 'string' || typeof entry.revision !== 'number') continue
    const seen = latest.get(entry.id)
    if (!seen || (seen.revision as number) < entry.revision) latest.set(entry.id, entry)
  }
  const lines: { line: string; at: number }[] = []
  for (const entry of latest.values()) {
    if (entry.status !== 'confirmed' || typeof entry.title !== 'string') continue
    if (typeof entry.expiresAt === 'number' && entry.expiresAt <= now) continue
    const title = oneLine(entry.title)
    const body = typeof entry.body === 'string' ? oneLine(entry.body) : ''
    const words = clip(body && body !== title ? `${title} — ${body}` : title)
    if (!words || looksSecret(words, secrets)) continue
    const at = typeof entry.confirmedAt === 'number' ? entry.confirmedAt : typeof entry.revisedAt === 'number' ? entry.revisedAt : now
    const line = entry.hardConstraint === true
      ? `- Rule: ${words}`
      : `- ${memoryDate(new Date(at))} ${KIND_WORD[String(entry.kind)] ?? 'Fact'}: ${words}`
    lines.push({ line, at: entry.hardConstraint === true ? Number.MAX_SAFE_INTEGER : at })
  }
  // Rules first, then newest first, as MEMORY.md reads.
  return lines.sort((a, b) => b.at - a.at).map(({ line }) => line)
}

export type LegacyBrainReadResult =
  | { status: 'missing' }
  | { status: 'ok'; lines: string[] }
  | { status: 'error' }

/** Reads `file` (a brain.json) and distinguishes missing, readable, and temporarily unreadable/corrupt. */
export async function readLegacyBrainStatus(file: string, now: number, secrets: readonly string[] = []): Promise<LegacyBrainReadResult> {
  let raw: string
  try { raw = await readFile(file, 'utf8') }
  catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? { status: 'missing' } : { status: 'error' }
  }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return { status: 'error' } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'error' }
  const entries = (parsed as { entries?: unknown }).entries
  if (entries !== undefined && !Array.isArray(entries)) return { status: 'error' }
  return { status: 'ok', lines: legacyBrainLines(parsed, now, secrets) }
}

/** The lines `file` (a brain.json) would import; empty when it is missing or unreadable. */
export async function readLegacyBrain(file: string, now: number, secrets: readonly string[] = []): Promise<string[]> {
  const result = await readLegacyBrainStatus(file, now, secrets)
  return result.status === 'ok' ? result.lines : []
}
