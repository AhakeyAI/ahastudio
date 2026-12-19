// Ported in spirit from stablyai/orca (9632b2a32d1) src/main/bots/bot-memory-tidy-up-runner.ts — MIT.
// See THIRD_PARTY_NOTICES.md.
// Starts each project's scheduled tidy-up and the person's "立即整理": one run per project at a time
// and at most two across the host (立即整理 first), never while the machine sleeps. The reply is checked and written through
// the memory record, memory/ files first, as one History row whose Undo puts MEMORY.md back. Ten
// failures in a row turn the schedule off for that project until the person turns it on again.
import { z } from 'zod'
import type { AutoMemory } from './auto-memory.js'
import { memoryDate } from './memory-lines.js'
import { MEMORY_JOURNAL_PREFIX } from './memory-topics.js'
import { tidyUpFormat, type TidyUpOutcome } from './tidy-up-apply.js'
import {
  TIDY_UP_FAILURES, TIDY_UP_FAILURES_TO_TURN_OFF, TIDY_UP_FIRST_LOOKBACK_MS, TIDY_UP_MEMORY_FILES, TIDY_UP_RUN_LIMIT_MS, TIDY_UP_ARCHIVE,
  tidyUpChangeCount, tidyUpDue, tidyUpState, type TidyUpChat, type TidyUpMemoryFile, type TidyUpSetting, type TidyUpState,
  type TidyUpSummary,
} from './tidy-up.js'
import { TidyUpSlots, type TidyUpTurn } from './tidy-up-slots.js'


export interface TidyUpRunnerDeps {
  memory: AutoMemory
  /** Project keys whose memory may be tidied. */
  projects: () => string[]
  setting: () => TidyUpSetting
  /** The person's own conversations in the project since `since`, newest first; null when unreadable. */
  chats: (key: string, since: number) => Promise<TidyUpChat[] | null>
  /** One tool-less model turn; rejects when it could not run. */
  run: (prompt: string, signal: AbortSignal) => Promise<string>
  /** False while the machine is suspended. */
  awake: () => boolean
  /** True when the machine went to sleep at or after `at`, even if it is awake again now. */
  sleptSince?: (at: number) => boolean
  /** True while a conversation or agent of the project is running a turn: a scheduled run waits. */
  busy?: (key: string) => boolean | Promise<boolean>
  now?: () => number
  changed?: (key: string) => void
  applied?: (key: string, summary: TidyUpSummary) => void
  /** Runs at once across projects (default `TIDY_UP_CONCURRENCY`). */
  concurrency?: number
  /** Salvage: which status lines stay (the person's decisions), and where the moved ones are noted. */
  salvage?: {
    exempt: (key: string) => Promise<(text: string) => boolean>
    recordMoved: (key: string, month: string, lines: readonly string[]) => Promise<void>
  }
}

export type TidyUpView = {
  setting: TidyUpSetting
  last: (TidyUpSummary & { undone: boolean }) | null
  running: boolean
  turnedOff: string | null
  error: string | null
}

export class TidyUpRunner {
  /** Projects with a run under way, waiting for a slot included. */
  private readonly held = new Set<string>()
  /** Projects whose run holds a slot. */
  private readonly started = new Set<string>()
  private readonly inflight = new Set<Promise<void>>()
  private readonly slots: TidyUpSlots
  private ticking = false
  private closing = false
  private checkedAbandoned = false
  /** Runs this process started (`<key>:<startedAt>`): any other run left open was cut off by a restart. */
  private readonly own = new Set<string>()
  private readonly active = new Set<AbortController>()
  private updates = Promise.resolve()
  private readonly now: () => number

  constructor(private readonly deps: TidyUpRunnerDeps) {
    this.now = deps.now ?? Date.now
    this.slots = new TidyUpSlots(deps.concurrency)
  }

  async state(key: string): Promise<TidyUpState> {
    return tidyUpState.parse((await this.deps.memory.database.readTidy(key)).state)
  }

  private async update(key: string, next: (state: TidyUpState) => TidyUpState) {
    const db = this.deps.memory.database
    const write = this.updates.then(async () => {
      const { state, revision } = await db.readTidy(key)
      await db.saveTidy({ scope: key, revision, state: next(tidyUpState.parse(state)) })
    })
    this.updates = write.catch(() => undefined)
    await write
    this.deps.changed?.(key)
  }

  async view(key: string): Promise<TidyUpView> {
    const state = await this.state(key)
    const lastRun = state.runs[state.runs.length - 1]
    let undone = false
    if (state.last?.rowId) {
      const rows = await this.deps.memory.history(key).catch(() => [])
      undone = rows.some(row => row.by.kind === 'undo' && row.by.of === state.last!.rowId)
    }
    return {
      setting: this.deps.setting(),
      last: state.last ? { ...state.last, undone } : null,
      running: this.started.has(key) || this.slots.waitingNow(key),
      turnedOff: state.turnedOff ?? null,
      error: lastRun?.endedAt === undefined ? null : lastRun.error ?? null,
    }
  }

  /** The person turned the schedule on again: a project it turned off for failing tries again, and
   *  only failures from now on count toward turning it off again. */
  async resume(key: string) {
    await this.update(key, ({ turnedOff: _off, ...state }) => ({ ...state, resumedAt: this.now() }))
  }

  /** The panel's "立即整理": a run now, on whatever is new; refused while the project is mid-turn. */
  async tidyNow(key: string): Promise<{ started: true } | { refused: 'running' | 'busy' | 'closing' }> {
    if (this.closing) return { refused: 'closing' }
    if (this.held.has(key) && !this.slots.waiting(key)) return { refused: 'running' }
    if (await this.isBusy(key)) return { refused: 'busy' }
    if (this.promoted(key)) return { started: true }
    if (this.held.has(key)) return { refused: 'running' }
    void this.enqueue(key, 'now')
    return { started: true }
  }

  /** Stops starting runs and cuts off those in flight (recorded as unfinished); resolves once they
   *  have ended, or after `waitMs`. */
  close(waitMs = 5_000): Promise<void> {
    this.closing = true
    for (const controller of this.active) controller.abort(TIDY_UP_FAILURES.unfinished)
    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); timer.unref?.() })
    return Promise.race([Promise.allSettled([...this.inflight]).then(() => this.updates), waited]).finally(() => clearTimeout(timer))
  }

  /** A scheduled run still waiting for a slot becomes a 立即整理: it goes next. */
  private promoted(key: string) {
    if (!this.slots.promote(key)) return false
    this.deps.changed?.(key)
    return true
  }

  private async isBusy(key: string) {
    try { return (await this.deps.busy?.(key)) === true } catch { return true }
  }

  /** Called every minute; starts the runs that are due. */
  async tick() {
    if (this.ticking || this.closing) return
    this.ticking = true
    try {
      await this.closeAbandoned()
      if (!this.deps.awake()) return
      const setting = this.deps.setting()
      if (!setting.on) return
      for (const key of this.deps.projects()) {
        if (this.held.has(key) || this.closing) continue
        const state = await this.state(key)
        if (state.turnedOff || !tidyUpDue(state, this.now(), setting)) continue
        // A project mid-turn is tried again on a later tick of the same window.
        if (await this.isBusy(key)) continue
        if (!this.held.has(key)) void this.enqueue(key, 'scheduled')
      }
    } finally {
      this.ticking = false
    }
  }

  /** Once per process: a run recorded without an end that this process never started was cut off by
   *  a quit or crash, so it ends now as unfinished instead of staying open for good. */
  private async closeAbandoned() {
    if (this.checkedAbandoned) return
    this.checkedAbandoned = true
    const endedAt = this.now()
    for (const key of this.deps.projects()) {
      const state = await this.state(key)
      const open = (run: TidyUpState['runs'][number]) => run.endedAt === undefined && !this.own.has(`${key}:${run.startedAt}`)
      if (!state.runs.some(open)) continue
      await this.update(key, current => ({ ...current,
        runs: current.runs.map(run => open(run) ? { ...run, endedAt, error: TIDY_UP_FAILURES.unfinished } : run) }))
    }
  }

  private enqueue(key: string, by: 'scheduled' | 'now') {
    this.held.add(key)
    this.deps.changed?.(key)
    const turn: TidyUpTurn = { now: by === 'now' }
    const run: Promise<void> = this.slots.take(key, turn).then(async release => {
      this.started.add(key)
      this.deps.changed?.(key)
      try {
        // A scheduled run promoted while it waited runs as the person's 立即整理.
        await this.run(key, turn.now ? 'now' : 'scheduled')
      } finally {
        this.started.delete(key)
        release()
      }
    }).catch(error => console.warn('[memory] tidy-up failed', error))
      .finally(() => { this.held.delete(key); this.inflight.delete(run); this.deps.changed?.(key) })
    this.inflight.add(run)
    return run
  }

  private async readFiles(key: string): Promise<TidyUpMemoryFile[]> {
    const topics = await this.deps.memory.topics(key)
    const files: TidyUpMemoryFile[] = []
    for (const { topic, path } of topics) {
      if (topic.startsWith(MEMORY_JOURNAL_PREFIX)) continue
      const text = await this.deps.memory.fs.readText(path).catch(() => null)
      if (text === null) continue
      files.push({ name: topic, text: topic === TIDY_UP_ARCHIVE ? text.slice(-TIDY_UP_MEMORY_FILES.archive) : text.slice(0, TIDY_UP_MEMORY_FILES.topic) })
    }
    return files
  }

  private async run(key: string, by: 'scheduled' | 'now') {
    if (this.closing) return
    if (by === 'scheduled' && (!this.deps.awake() || !this.deps.setting().on || await this.isBusy(key))) return
    const at = await this.state(key)
    const readAt = this.now()
    const readFrom = at.through ?? at.firstFrom ?? readAt - TIDY_UP_FIRST_LOOKBACK_MS
    if (at.through === undefined && at.firstFrom === undefined) await this.update(key, state => ({ ...state, firstFrom: readFrom }))
    const chats = await this.deps.chats(key, readFrom).catch(() => null)
    if (this.closing) return
    if (chats === null) {
      if (by === 'now') await this.end(key, readAt, { error: TIDY_UP_FAILURES.unreadChats })
      return
    }
    if (chats.length === 0 && by === 'scheduled') {
      await this.update(key, state => ({ ...state, checkedAt: readAt }))
      return
    }
    if (this.closing) return
    const startedAt = this.now()
    this.own.add(`${key}:${startedAt}`)
    await this.update(key, state => ({ ...state, runs: [...state.runs, { startedAt }] }))
    const controller = new AbortController()
    this.active.add(controller)
    if (this.closing) controller.abort(TIDY_UP_FAILURES.unfinished)
    const timer = setTimeout(() => controller.abort(TIDY_UP_FAILURES.timedOut), TIDY_UP_RUN_LIMIT_MS)
    let outcome: TidyUpOutcome = { error: TIDY_UP_FAILURES.unfinished }
    let mode: 'draft' | 'ops' = 'draft'
    try {
      const { text: memory } = await this.deps.memory.read(key)
      const exempt = await this.deps.salvage?.exempt(key).catch(() => undefined)
      const format = tidyUpFormat({ memory, files: await this.readFiles(key), chats, today: memoryDate(new Date(this.now())), exempt })
      mode = format.mode
      controller.signal.throwIfAborted()
      const reply = await this.deps.run(format.prompt, controller.signal).catch((error: unknown) => {
        outcome = { error: controller.signal.aborted ? TIDY_UP_FAILURES.timedOut
          : `${TIDY_UP_FAILURES.couldNotStart}${error instanceof Error && error.message ? ` ${error.message.slice(0, 300)}` : ''}` }
        return null
      })
      if (reply !== null) {
        const paths = this.deps.memory.paths(key)
        const salvage = this.deps.salvage
        const moved = salvage ? (k: string, month: string, lines: readonly string[]) => salvage.recordMoved(k, month, lines) : undefined
        outcome = await format.apply({ record: this.deps.memory.record, fs: this.deps.memory.fs, moved },
          { key, folder: paths.folder, file: paths.file, reply, signal: controller.signal })
      }
    } catch (error) {
      outcome = { error: controller.signal.aborted ? TIDY_UP_FAILURES.timedOut : TIDY_UP_FAILURES.notApplied }
      console.warn('[memory] tidy-up run failed', error)
    } finally {
      clearTimeout(timer)
      this.active.delete(controller)
      // A sleep in the middle counts even when the machine is awake again by now.
      const slept = !this.deps.awake() || this.deps.sleptSince?.(startedAt) === true
      if ('error' in outcome) {
        const interrupted = controller.signal.reason === TIDY_UP_FAILURES.unfinished
          || (this.closing && controller.signal.reason !== TIDY_UP_FAILURES.timedOut)
        const error = slept ? TIDY_UP_FAILURES.asleep : interrupted ? TIDY_UP_FAILURES.unfinished : outcome.error
        await this.end(key, startedAt, { error, asleep: slept })
      } else {
        const rows = await this.deps.memory.history(key).catch(() => [])
        const row = rows.find(entry => entry.by.kind === 'tidy-up' && entry.at >= startedAt)
        const summary: TidyUpSummary = { at: this.now(), tookMs: this.now() - startedAt, chats: chats.length, rowId: row?.id ?? null,
          learned: outcome.learned, replaced: outcome.replaced, filed: outcome.filed, moved: outcome.moved, merged: outcome.merged,
          ...(outcome.skipped?.length ? { skipped: outcome.skipped } : {}), mode }
        const changed = tidyUpChangeCount(summary) > 0
        // Ops that failed leave their conversations unread: only the status move applied, so the watermark stays.
        await this.end(key, startedAt, { through: outcome.opsFailed ? undefined : readAt, ...(changed ? { last: summary } : {}),
          ...(outcome.opsFailed ? { error: outcome.opsFailed } : {}) })
        if (changed) this.deps.applied?.(key, summary)
      }
    }
  }

  private async end(key: string, startedAt: number, result: { error: string; asleep?: boolean } | { through: number | undefined; last?: TidyUpSummary; error?: string }) {
    const endedAt = this.now()
    await this.update(key, state => {
      // The runner serializes runs per project. Only its last open row can be completed.
      const runs = [...state.runs]
      const active = runs.at(-1)
      const completed = { endedAt, ...(result.error ? { error: result.error } : {}) }
      if (active && active.endedAt === undefined) runs[runs.length - 1] = { ...active, ...completed }
      else runs.push({ startedAt, ...completed })
      const next: TidyUpState = { ...state, runs }
      if ('through' in result) {
        if (result.through !== undefined) next.through = result.through
        if (result.last) next.last = result.last
      } else if (!result.asleep && result.error !== TIDY_UP_FAILURES.unfinished) {
        // Only runs since the person last turned the schedule on count: an old streak never ends a new one.
        const tail = runs.filter(run => run.startedAt >= (state.resumedAt ?? 0)).slice(-TIDY_UP_FAILURES_TO_TURN_OFF)
        if (tail.length >= TIDY_UP_FAILURES_TO_TURN_OFF && tail.every(run => run.error && run.error !== TIDY_UP_FAILURES.asleep && run.error !== TIDY_UP_FAILURES.unfinished)) {
          next.turnedOff = result.error
        }
      }
      return next
    })
  }
}

export const tidyUpSettingInput = z.object({ on: z.boolean().optional(), every: z.enum(['night', 'week']).optional(),
  at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional() }).strict()
