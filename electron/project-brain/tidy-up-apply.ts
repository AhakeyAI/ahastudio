// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-memory-tidy-up-apply.ts and
// bot-memory-tidy-up-format.ts — MIT. See THIRD_PARTY_NOTICES.md.
// Writes a tidy-up's draft or ops: checked against the MEMORY.md the run read, then written onto the
// files as they are now, memory/ first, so a line MEMORY.md loses is always kept somewhere. The whole
// run is one History row (`tidy-up`), so one Undo puts MEMORY.md back.
import { dirname, join } from 'node:path'
import type { MemoryFilesystem } from './memory-fs.js'
import { applyMemoryChange, countMemoryLines, MEMORY_INDEX_LINE_CAP, NO_MEMORY_CHANGE, type MemoryChange, type MemoryLine } from './memory-lines.js'
import type { MemoryRecord } from './memory-record.js'
import { looksSecret } from './memory-secrets.js'
import { memoryFileText } from './memory-topics.js'
import { checkTidyUpOps, memoryFitsOps, memorySnapshot, parseTidyUpOps, statusMigrationPlan, TIDY_UP_KEEP_SKIP, tidyUpOpsPrompt } from './tidy-up-ops.js'
import { checkTidyUpDraft, tidyUpChangeFor, tidyUpDraft, tidyUpFileLines, TidyUpRefused, tidyUpSummaryOf, type TidyUpPlan } from './tidy-up-draft.js'
import { TIDY_UP_FAILURES, TIDY_UP_OPS_LINES, tidyUpPrompt, type TidyUpApplied, type TidyUpChat, type TidyUpMemoryFile } from './tidy-up.js'

export type TidyUpApplyDeps = {
  record: Pick<MemoryRecord, 'change'>
  fs: Pick<MemoryFilesystem, 'readText' | 'writeText' | 'replaceText' | 'makeDirectory'>
  /** Where the status move's lines MEMORY.md really lost are noted, for salvage. */
  moved?: (key: string, month: string, lines: string[]) => Promise<void>
}
export type TidyUpRun = { key: string; folder: string; file: string; reply: string; signal?: AbortSignal }
export type TidyUpOutcome = { error: string } | (TidyUpApplied & { opsFailed?: string })

const UNCHANGED = /^MEMORY\.md unchanged\b/i
const secretLine = ({ line, after }: MemoryLine) => looksSecret(line) || (after !== null && looksSecret(after))

/** Which reply the run asks for: the whole new MEMORY.md for a moderate file, or, past
 *  `TIDY_UP_OPS_LINES`, the status move then ops on numbered lines. */
export function tidyUpFormat(input: {
  memory: string; files: readonly TidyUpMemoryFile[]; chats: readonly TidyUpChat[]; today: string
  /** Lines the status move leaves in MEMORY.md and no op may touch (the person's decisions). */
  exempt?: (text: string) => boolean
}) {
  const { memory, files, chats, today } = input
  const ops = countMemoryLines(memory) > TIDY_UP_OPS_LINES && memoryFitsOps(memory)
  if (!ops) {
    return {
      mode: 'draft' as const,
      prompt: tidyUpPrompt({ memory, files, chats, today }),
      apply: (deps: TidyUpApplyDeps, run: TidyUpRun) => applyTidyUpDraft(deps, { ...run, memory, today }),
    }
  }
  const migration = statusMigrationPlan(memory, today, input.exempt)
  const shown = migration ? applyMemoryChange(memory, migration.change) : memory
  return {
    mode: 'ops' as const,
    prompt: tidyUpOpsPrompt({ snapshot: memorySnapshot(shown), files, chats, keep: input.exempt }),
    apply: (deps: TidyUpApplyDeps, run: TidyUpRun) => applyTidyUpOps(deps, { ...run, memory: shown, today, migration, exempt: input.exempt }),
  }
}

export async function applyTidyUpDraft(deps: TidyUpApplyDeps, run: TidyUpRun & { memory: string; today: string }): Promise<TidyUpOutcome> {
  const draft = tidyUpDraft(run.reply)
  if (!draft && UNCHANGED.test(run.reply.trim())) {
    return countMemoryLines(run.memory) > MEMORY_INDEX_LINE_CAP
      ? { error: TIDY_UP_FAILURES.tooLong }
      : { learned: [], replaced: [], filed: [], moved: 0, merged: 0 }
  }
  const checked = draft ? checkTidyUpDraft(run.memory, draft) : { refused: TIDY_UP_FAILURES.noDraft }
  return 'refused' in checked ? { error: checked.refused } : applyTidyUpPlan(deps, run, checked.plan)
}

/** Ops on `memory` (as the snapshot showed it, after `migration`), applied with the migration as one
 *  change. An unreadable reply applies only the migration. */
export async function applyTidyUpOps(deps: TidyUpApplyDeps,
  run: TidyUpRun & { memory: string; today: string; migration: TidyUpPlan | null; exempt?: (text: string) => boolean }): Promise<TidyUpOutcome> {
  const ops = parseTidyUpOps(run.reply)
  const checked = ops ? checkTidyUpOps(run.memory, ops, run.exempt) : null
  const asked = checked?.plan.change
  const realSkips = checked?.skipped.filter(why => !why.endsWith(TIDY_UP_KEEP_SKIP)) ?? []
  const failed = !checked ? TIDY_UP_FAILURES.noOps
    : asked?.removed.length === 0 && realSkips.length > 0 ? `${TIDY_UP_FAILURES.allSkipped}（${realSkips[0]}）` : null
  if (failed && !run.migration) return { error: failed }
  const plan = joinedPlans(run.migration, failed ? null : checked?.plan ?? null)
  let made: MemoryChange | null = null
  const applied = await applyTidyUpPlan(deps, run, plan, change => { made = change })
  if ('error' in applied) return applied
  if (run.migration && made) await recordMoved(deps, run, run.migration, made)
  return { ...applied, skipped: checked?.skipped ?? [], ...(failed ? { opsFailed: failed } : {}) }
}

/** The status move's lines MEMORY.md really lost, which the journal now holds, for salvage. A
 *  record that fails leaves those lines unoffered, never the tidy-up undone. */
async function recordMoved(deps: TidyUpApplyDeps, run: TidyUpRun & { today: string }, migration: TidyUpPlan, made: MemoryChange) {
  const moved = new Set(migration.change.removed.map(({ line }) => line.trimEnd()))
  const lines = made.removed.map(({ line }) => line.trimEnd()).filter(line => moved.has(line))
  if (lines.length === 0 || !deps.moved || run.signal?.aborted) return
  try {
    await deps.moved(run.key, run.today.slice(0, 7), lines)
  } catch (error) {
    console.warn('[memory] salvage could not record moved lines', error)
  }
}

function joinedPlans(first: TidyUpPlan | null, then: TidyUpPlan | null): TidyUpPlan {
  if (!first || !then) return (first ?? then)!
  const topics = new Map(first.topics)
  for (const [name, lines] of then.topics) topics.set(name, [...(topics.get(name) ?? []), ...lines])
  return {
    ...then,
    change: { added: [...first.change.added, ...then.change.added], removed: [...first.change.removed, ...then.change.removed] },
    topics,
    filed: new Set([...first.filed, ...then.filed]),
    replaced: new Set([...first.replaced, ...then.replaced]),
    groups: new Map([...(first.groups ?? []), ...(then.groups ?? [])]),
  }
}

async function applyTidyUpPlan(deps: TidyUpApplyDeps, run: TidyUpRun & { today: string }, plan: TidyUpPlan,
  onMade?: (made: MemoryChange) => void): Promise<TidyUpOutcome> {
  let asked: MemoryChange = NO_MEMORY_CHANGE
  const written = new Map<string, number>()
  try {
    run.signal?.throwIfAborted()
    const made = await deps.record.change(run.key, run.file, { kind: 'tidy-up' },
      file => (asked = tidyUpChangeFor(plan, file)),
      async willMake => {
        // A secret-looking line (added since the run read the file) would make the row non-undoable.
        if (willMake.removed.some(secretLine)) throw new TidyUpRefused(TIDY_UP_FAILURES.changed)
        await writeTidyUpFiles(deps.fs, run.folder, plan, willMake, run.today, written, run.signal)
      }, run.signal)
    onMade?.(made)
    return tidyUpSummaryOf(plan, asked, made, written)
  } catch (error) {
    if (run.signal?.aborted) return { error: TIDY_UP_FAILURES.timedOut }
    if (error instanceof TidyUpRefused) return { error: error.message }
    console.warn('[memory] tidy-up could not apply', error)
    return { error: TIDY_UP_FAILURES.notApplied }
  }
}

/** Each memory/ file with its new lines, guarded like MEMORY.md's own writes. */
async function writeTidyUpFiles(fs: TidyUpApplyDeps['fs'], folder: string, plan: TidyUpPlan, made: MemoryChange, today: string,
  written: Map<string, number>, signal?: AbortSignal) {
  for (const [name, lines] of tidyUpFileLines(plan, made.removed, today)) {
    signal?.throwIfAborted()
    const path = join(folder, 'memory', `${name}.md`)
    await fs.makeDirectory(dirname(path))
    const before = await fs.readText(path)
    const next = memoryFileText(name, before, lines)
    if (next === null) continue
    const had = new Set((before ?? '').split(/\r?\n/).map(line => line.trim()))
    const adding = lines.filter(line => !line.startsWith('# ') && !had.has(line.trim()))
    const wrote = before === null ? await fs.writeText(path, next, { exclusive: true }) : await fs.replaceText(path, before, next)
    if (!wrote) throw new Error(`memory/${name}.md changed or could not be read`)
    written.set(name, (written.get(name) ?? 0) + adding.length)
  }
}
