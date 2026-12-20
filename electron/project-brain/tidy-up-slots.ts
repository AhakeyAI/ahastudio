// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-tidy-up-slots.ts and
// src/shared/concurrency/priority-semaphore.ts — MIT. See THIRD_PARTY_NOTICES.md.
// The few tidy-ups that run at once across projects; the rest wait their turn, 立即整理 first.

/** Tidy-ups running at once across projects. */
export const TIDY_UP_CONCURRENCY = 2

/** A run's claim on a slot; `now` is a 立即整理, which goes ahead of scheduled runs. */
export type TidyUpTurn = { now: boolean }

type Waiter = { key: string; turn: TidyUpTurn; sequence: number; resolve: (release: () => void) => void }

export class TidyUpSlots {
  private available: number
  private readonly waiters: Waiter[] = []
  private sequence = 0

  constructor(concurrency = TIDY_UP_CONCURRENCY) {
    this.available = Math.max(1, concurrency)
  }

  /** The project's run waits for a slot. */
  waiting(key: string): boolean {
    return this.waiters.some(waiter => waiter.key === key)
  }

  /** A 立即整理 waits for its slot: shown as running, since it was asked for and goes next. A
   *  scheduled run waiting is not, so its 立即整理 stays there to move it ahead. */
  waitingNow(key: string): boolean {
    return this.waiters.some(waiter => waiter.key === key && waiter.turn.now)
  }

  /** The project's waiting run becomes a 立即整理 and goes next; false when none waits. */
  promote(key: string): boolean {
    const waiter = this.waiters.find(entry => entry.key === key)
    if (!waiter) return false
    waiter.turn.now = true
    return true
  }

  /** Waits for a slot; its release is safe to call more than once. */
  take(key: string, turn: TidyUpTurn): Promise<() => void> {
    if (this.available > 0) {
      this.available -= 1
      return Promise.resolve(this.permit())
    }
    return new Promise(resolve => { this.waiters.push({ key, turn, sequence: this.sequence++, resolve }) })
  }

  private permit(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.release()
    }
  }

  private release() {
    // Read at release time, so a run promoted while waiting goes next.
    let best = -1
    for (const [index, waiter] of this.waiters.entries()) {
      const top = best === -1 ? null : this.waiters[best]!
      if (!top || (waiter.turn.now && !top.turn.now) || (waiter.turn.now === top.turn.now && waiter.sequence < top.sequence)) best = index
    }
    if (best === -1) {
      this.available += 1
      return
    }
    const [next] = this.waiters.splice(best, 1)
    next!.resolve(this.permit())
  }
}
