// Ported in spirit from stablyai/orca (9632b2a32d1) src/main/bots/bot-memory-tidy-up-runner.ts — MIT.
// See THIRD_PARTY_NOTICES.md.
// Starts each project's scheduled tidy-up and the person's "立即整理": one run per project at a time
// and one across the host, never while the machine sleeps. The reply is checked and written through
// the memory record, memory/ files first, as one History row whose Undo puts MEMORY.md back. Ten
// failures in a row turn the schedule off for that project until the person turns it on again.
import { join } from 'node:path'
import { z } from 'zod'
import type { AutoMemory } from './auto-memory.js'
import { memoryDate } from './memory-lines.js'
import { tidyUpFormat, type TidyUpOutcome } from './tidy-up-apply.js'
import {
  TIDY_UP_FAILURES, TIDY_UP_FAILURES_TO_TURN_OFF, TIDY_UP_FIRST_LOOKBACK_MS, TIDY_UP_MEMORY_FILES, TIDY_UP_RUN_LIMIT_MS, TIDY_UP_ARCHIVE,
  tidyUpChangeCount, tidyUpDue, tidyUpState, type TidyUpChat, type TidyUpMemoryFile, type TidyUpSetting, type TidyUpState,
  type TidyUpSummary,
} from './tidy-up.js'

const MAX_RUNS = 30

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
  now?: () => number
  changed?: (key: string) => void
  applied?: (key: string, summary: TidyUpSummary) => void
}

export type TidyUpView = {
  setting: TidyUpSetting
  last: (TidyUpSummary & { undone: boolean }) | null
  running: boolean
  turnedOff: string | null
  error: string | null
}

export class TidyUpRunner {
  private readonly running = new Set<string>()
  private queue: Promise<unknown> = Promise.resolve()
  private ticking = false
  private stopping = false
  private controller?: AbortController
  private updates = Promise.resolve()
  private readonly now: () => number

  constructor(private readonly deps: TidyUpRunnerDeps) {
    this.now = deps.now ?? Date.now
  }

  private statePath(key: string) { return join(this.deps.memory.paths(key).folder, '..', 'tidy-up-state.json') }

  async state(key: string): Promise<TidyUpState> {
    const db = this.deps.memory.database
    if (db) return tidyUpState.parse((await db.readTidy(key)).state)
    const text = await this.deps.memory.fs.readText(this.statePath(key)).catch(() => null)
    if (!text) return { runs: [] }
    try { return tidyUpState.parse(JSON.parse(text)) } catch { return { runs: [] } }
  }

  private async update(key: string, next: (state: TidyUpState) => TidyUpState) {
    const db = this.deps.memory.database
    const write = this.updates.then(async () => {
      if (db) {
        const { state, revision } = await db.readTidy(key)
        await db.saveTidy({ scope: key, revision, state: next(tidyUpState.parse(state)) })
      } else {
        const state = next(await this.state(key))
        await this.deps.memory.fs.writeText(this.statePath(key), JSON.stringify({ ...state, runs: state.runs.slice(-MAX_RUNS) }))
      }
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
      running: this.running.has(key),
      turnedOff: state.turnedOff ?? null,
      error: lastRun?.endedAt === undefined ? null : lastRun.error ?? null,
    }
  }

  /** The person turned the schedule on again: a project it turned off for failing tries again. */
  async resume(key: string) {
    await this.update(key, ({ turnedOff: _off, ...state }) => state)
  }

  /** The panel's "立即整理": a run now, on whatever is new. */
  tidyNow(key: string): { started: true } | { refused: 'running' } {
    if (this.stopping || this.running.has(key)) return { refused: 'running' }
    void this.enqueue(key, 'now')
    return { started: true }
  }

  /** Called every minute; starts the runs that are due. */
  async tick() {
    if (this.stopping || this.ticking || !this.deps.awake()) return
    this.ticking = true
    try {
      const setting = this.deps.setting()
      if (!setting.on) return
      for (const key of this.deps.projects()) {
        if (this.stopping) return
        if (this.running.has(key)) continue
        const state = await this.state(key)
        if (!state.turnedOff && tidyUpDue(state, this.now(), setting)) void this.enqueue(key, 'scheduled')
      }
    } finally {
      this.ticking = false
    }
  }

  async stop() {
    this.stopping = true
    this.controller?.abort(TIDY_UP_FAILURES.unfinished)
    await this.queue
    await this.updates
  }

  private enqueue(key: string, by: 'scheduled' | 'now') {
    if (this.stopping) return Promise.resolve()
    this.running.add(key)
    this.deps.changed?.(key)
    const run = this.queue.then(() => this.stopping ? undefined : this.run(key, by)).catch(error => console.warn('[memory] tidy-up failed', error))
      .finally(() => { this.running.delete(key); this.deps.changed?.(key) })
    this.queue = run
    return run
  }

  private async readFiles(key: string): Promise<TidyUpMemoryFile[]> {
    const topics = await this.deps.memory.topics(key)
    const files: TidyUpMemoryFile[] = []
    for (const { topic, path } of topics) {
      const text = await this.deps.memory.fs.readText(path).catch(() => null)
      if (text === null) continue
      files.push({ name: topic, text: topic === TIDY_UP_ARCHIVE ? text.slice(-TIDY_UP_MEMORY_FILES.archive) : text.slice(0, TIDY_UP_MEMORY_FILES.topic) })
    }
    return files
  }

  private async run(key: string, by: 'scheduled' | 'now') {
    if (by === 'scheduled' && (!this.deps.awake() || !this.deps.setting().on)) return
    const at = await this.state(key)
    const readAt = this.now()
    const readFrom = at.through ?? at.firstFrom ?? readAt - TIDY_UP_FIRST_LOOKBACK_MS
    if (at.through === undefined && at.firstFrom === undefined) await this.update(key, state => ({ ...state, firstFrom: readFrom }))
    const chats = await this.deps.chats(key, readFrom).catch(() => null)
    if (this.stopping) return
    if (chats === null) {
      if (by === 'now') await this.end(key, readAt, { error: TIDY_UP_FAILURES.unreadChats })
      return
    }
    if (chats.length === 0 && by === 'scheduled') {
      await this.update(key, state => ({ ...state, checkedAt: readAt }))
      return
    }
    const startedAt = this.now()
    await this.update(key, state => ({ ...state, runs: [...state.runs, { startedAt }] }))
    const controller = new AbortController()
    this.controller = controller
    if (this.stopping) controller.abort(TIDY_UP_FAILURES.unfinished)
    const timer = setTimeout(() => controller.abort(TIDY_UP_FAILURES.timedOut), TIDY_UP_RUN_LIMIT_MS)
    let outcome: TidyUpOutcome = { error: TIDY_UP_FAILURES.unfinished }
    let mode: 'draft' | 'ops' = 'draft'
    try {
      const { text: memory } = await this.deps.memory.read(key)
      const format = tidyUpFormat({ memory, files: await this.readFiles(key), chats, today: memoryDate(new Date(this.now())) })
      mode = format.mode
      controller.signal.throwIfAborted()
      const reply = await this.deps.run(format.prompt, controller.signal).catch((error: unknown) => {
        outcome = { error: controller.signal.aborted ? TIDY_UP_FAILURES.timedOut
          : `${TIDY_UP_FAILURES.couldNotStart}${error instanceof Error && error.message ? ` ${error.message.slice(0, 300)}` : ''}` }
        return null
      })
      if (reply !== null) {
        const paths = this.deps.memory.paths(key)
        outcome = await format.apply({ record: this.deps.memory.record, fs: this.deps.memory.fs },
          { key, folder: paths.folder, file: paths.file, reply, signal: controller.signal })
      }
    } catch (error) {
      outcome = { error: controller.signal.aborted ? TIDY_UP_FAILURES.timedOut : TIDY_UP_FAILURES.notApplied }
      console.warn('[memory] tidy-up run failed', error)
    } finally {
      this.controller = undefined
      clearTimeout(timer)
      const slept = !this.deps.awake()
      if ('error' in outcome) {
        const interrupted = controller.signal.reason === TIDY_UP_FAILURES.unfinished
        const error = slept ? TIDY_UP_FAILURES.asleep : outcome.error
        await this.end(key, startedAt, { error: interrupted ? TIDY_UP_FAILURES.unfinished : error })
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

  private async end(key: string, startedAt: number, result: { error: string } | { through: number | undefined; last?: TidyUpSummary; error?: string }) {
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
      } else {
        const tail = runs.slice(-TIDY_UP_FAILURES_TO_TURN_OFF)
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
