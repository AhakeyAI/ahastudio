// Watches each memory on disk (a project's MEMORY.md and memory/, the person's USER_MEMORY.md), so an
// edit made outside AhaStudio (the person's editor, a sync tool) lands in History as the person's
// and the panel shows it at once, instead of waiting for the next turn or panel open to notice it.
import { existsSync, watch as fsWatch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { MemoryFilesystem } from './memory-fs.js'
import type { MemoryPaths } from './auto-memory.js'

export const MEMORY_WATCH_DEBOUNCE_MS = 300
/** How soon a change held back by a running turn is looked at again. */
export const MEMORY_WATCH_RETRY_MS = 3_000

type Watch = (path: string, options: { recursive: boolean }, listener: (event: string, filename: string | Buffer | null) => void) => FSWatcher

export interface MemoryWatcherOptions {
  memory: {
    paths: (key: string) => MemoryPaths
    fs: Pick<MemoryFilesystem, 'readText'>
    /** False while the change is held back, true when there is nothing new (see `AutoMemory.noteOutside`). */
    noteOutside: (key: string, text: string) => boolean | Promise<void>
    record: { historySettled: () => Promise<void> }
  }
  /** The memories to watch now; the user layer is `userKey`. */
  keys: () => readonly string[]
  userKey: string
  changed: (key: string) => void
  watch?: Watch
  debounceMs?: number
  retryMs?: number
}

type Watched = { path: string; watcher: FSWatcher }

export class MemoryWatcher {
  private readonly watched = new Map<string, Watched>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private closed = false

  constructor(private readonly options: MemoryWatcherOptions) {}

  /** Starts watching memories that appeared, stops those that went away; cheap to call often. */
  refresh(): void {
    if (this.closed) return
    const wanted = new Set(this.options.keys())
    for (const [key, entry] of this.watched) {
      if (!wanted.has(key) || !existsSync(entry.path)) this.stop(key)
    }
    for (const key of wanted) {
      if (this.watched.has(key)) continue
      const target = this.target(key)
      if (!existsSync(target.path)) continue
      try {
        const watcher = (this.options.watch ?? (fsWatch as unknown as Watch))(target.path, { recursive: target.recursive }, (_event, filename) => {
          const name = filename ? basename(filename.toString()) : null
          if (target.only && name !== null && name !== target.only) return
          this.schedule(key, this.options.debounceMs ?? MEMORY_WATCH_DEBOUNCE_MS)
        })
        // A folder deleted under the watcher ends it; the next refresh starts over once it is back.
        watcher.on('error', () => this.stop(key))
        this.watched.set(key, { path: target.path, watcher })
      } catch (error) {
        console.warn('[memory] could not watch', target.path, error)
      }
    }
  }

  /** A project's memory folder holds MEMORY.md and memory/; the user layer is one file in the root. */
  private target(key: string): { path: string; recursive: boolean; only?: string } {
    const { folder, file } = this.options.memory.paths(key)
    return key === this.options.userKey
      ? { path: dirname(file), recursive: false, only: basename(file) }
      : { path: folder, recursive: true }
  }

  private schedule(key: string, delay: number) {
    if (this.closed) return
    clearTimeout(this.timers.get(key))
    const timer = setTimeout(() => { this.timers.delete(key); void this.settle(key, true) }, delay)
    timer.unref?.()
    this.timers.set(key, timer)
  }

  private async settle(key: string, announce: boolean) {
    if (this.closed) return
    if (announce) this.options.changed(key)
    const text = await this.options.memory.fs.readText(this.options.memory.paths(key).file).catch(() => null)
    if (this.closed || text === null) return
    const made = this.options.memory.noteOutside(key, text)
    // Held back while a turn that may be writing it runs; that turn's end attributes it first.
    if (made === false) {
      clearTimeout(this.timers.get(key))
      const timer = setTimeout(() => { this.timers.delete(key); void this.settle(key, false) }, this.options.retryMs ?? MEMORY_WATCH_RETRY_MS)
      timer.unref?.()
      this.timers.set(key, timer)
      return
    }
    if (made === true) return
    await made
    await this.options.memory.record.historySettled().catch(() => {})
    if (!this.closed) this.options.changed(key)
  }

  private stop(key: string) {
    const entry = this.watched.get(key)
    if (!entry) return
    this.watched.delete(key)
    try { entry.watcher.close() } catch { /* Already closed. */ }
  }

  watching(): string[] { return [...this.watched.keys()] }

  close(): void {
    this.closed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const key of [...this.watched.keys()]) this.stop(key)
  }
}
