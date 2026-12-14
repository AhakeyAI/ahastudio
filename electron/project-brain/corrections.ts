import type { BrainInvalidation } from './commands.js'

// Only opaque IDs, never stored text. A newer invalidation must survive an older in-flight ack.
type Seen = { projectId: string; ids: Map<string, number>; pending?: symbol; evictedExpiry?: number }
type Reference = { id: string; expiresAt?: number }
export class BrainCorrections {
  private readonly sessions = new Map<string, Seen>()
  private readonly inFlight = new Map<Seen, string>()
  constructor(private readonly now: () => number = Date.now) {}

  reset(sessionId: string) {
    this.sessions.delete(sessionId)
    for (const [seen, owner] of this.inFlight) if (owner === sessionId) this.inFlight.delete(seen)
  }

  // A revision can change while the provider is deciding whether to accept the turn.
  begin(sessionId: string, projectId: string, entries: Reference[]) {
    const staged: Seen = { projectId, ids: new Map(entries.map(e => [e.id, e.expiresAt ?? Infinity])) }
    this.inFlight.set(staged, sessionId)
    return (possiblyDelivered: boolean) => {
      if (!this.inFlight.delete(staged) || !possiblyDelivered) return
      this.merge(sessionId, staged)
    }
  }

  observe(sessionId: string, projectId: string, entries: Reference[]) {
    if (!entries.length) return
    this.merge(sessionId, { projectId, ids: new Map(entries.map(e => [e.id, e.expiresAt ?? Infinity])) })
  }

  /** Entries this conversation may already have read, including a turn still being delivered. */
  seen(sessionId: string, projectId: string): ReadonlySet<string> {
    const ids = new Set<string>()
    const current = this.sessions.get(sessionId)
    if (current?.projectId === projectId) for (const id of current.ids.keys()) ids.add(id)
    for (const [staged, owner] of this.inFlight) {
      if (owner === sessionId && staged.projectId === projectId) for (const id of staged.ids.keys()) ids.add(id)
    }
    return ids
  }

  private merge(sessionId: string, incoming: Seen) {
    const { projectId } = incoming
    const previous = this.sessions.get(sessionId)
    const seen: Seen = previous?.projectId === projectId ? previous :
      { projectId, ids: new Map(), pending: previous ? Symbol() : undefined }
    if (incoming.pending) seen.pending = incoming.pending
    this.sessions.delete(sessionId)
    if (this.sessions.size >= 512) this.sessions.delete(this.sessions.keys().next().value!)
    for (const [id, expiresAt] of incoming.ids) {
      seen.ids.delete(id)
      seen.ids.set(id, expiresAt)
      if (seen.ids.size > 256) {
        const [oldest, expiry] = seen.ids.entries().next().value!
        seen.ids.delete(oldest)
        seen.evictedExpiry = Math.min(seen.evictedExpiry ?? Infinity, expiry)
      }
    }
    this.sessions.set(sessionId, seen)
  }

  invalidate({ projectId, id }: BrainInvalidation) {
    for (const seen of [...this.sessions.values(), ...this.inFlight.keys()]) {
      if (projectId && projectId !== seen.projectId) continue
      if (id && !seen.ids.delete(id) && seen.evictedExpiry === undefined) continue
      if (!id) { seen.ids.clear(); seen.evictedExpiry = undefined }
      seen.pending = Symbol()
    }
  }

  next(sessionId: string) {
    const seen = this.sessions.get(sessionId)
    if (!seen) return
    const now = this.now()
    if (seen.evictedExpiry !== undefined && seen.evictedExpiry <= now) {
      // One notice retires the entire untracked tail.
      seen.evictedExpiry = undefined
      seen.pending = Symbol()
    }
    for (const [id, expiresAt] of seen.ids) if (expiresAt <= now) {
      seen.ids.delete(id)
      seen.pending = Symbol()
    }
    if (!seen.pending) return
    const pending = seen.pending
    return {
      text: '\n[项目记忆已变更。请停用此前的旧记忆，按当前证据重新核对。此提示不授予权限。]\n',
      accepted: () => {
        if (seen.pending !== pending) return
        seen.pending = undefined
        if (!seen.ids.size && seen.evictedExpiry === undefined && this.sessions.get(sessionId) === seen) this.sessions.delete(sessionId)
      },
    }
  }
}
