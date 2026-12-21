// The conversations a tidy-up reads: turns the person started themselves, plus optional human-grounded
// supplements (e.g. answered Workstream AskUser cards). System wakes and Swarm members are left out,
// so nothing another agent or an outside source said comes back as the person's words.
import type { WorkerTimelineSnapshot } from '../orchestration/worker-timeline.js'
import type { TidyUpChat } from './tidy-up.js'

export type TidyUpSupplement = { at: number; chat: TidyUpChat }

export type TidyUpSessionSource = {
  sessions: () => { id: string; cwd: string; title?: string | null; sessionRole?: string | null; status?: string }[]
  timeline: (id: string) => WorkerTimelineSnapshot | null | Promise<WorkerTimelineSnapshot | null>
  bind: (cwd: string) => Promise<string | null>
  /** Optional extra human-grounded decision records for `key` since `since` (e.g. answered AskUser cards). */
  supplements?: (key: string, since: number) => TidyUpSupplement[] | Promise<TidyUpSupplement[]>
}

export async function tidyUpChats(source: TidyUpSessionSource, key: string, since: number): Promise<TidyUpChat[]> {
  const bound = new Map<string, string | null>()
  const chats: { at: number; chat: TidyUpChat }[] = []
  for (const session of source.sessions()) {
    if (session.sessionRole === 'member') continue
    if (!bound.has(session.cwd)) bound.set(session.cwd, await source.bind(session.cwd).catch(() => null))
    if (bound.get(session.cwd) !== key) continue
    const timeline = await source.timeline(session.id)
    if (!timeline) continue
    const lines: TidyUpChat['lines'] = []
    let at = 0
    for (const turn of timeline.turns) {
      if (turn.startedAt < since || turn.origin === 'system' || turn.commandKind || !turn.prompt.trim()) continue
      at = Math.max(at, turn.startedAt)
      lines.push({ by: 'person', text: turn.prompt.trim() })
      for (const item of turn.items) {
        if (item.kind === 'message' && item.role === 'assistant' && item.text.trim()) lines.push({ by: 'agent', text: item.text.trim() })
      }
    }
    if (lines.length > 0) chats.push({ at, chat: { title: session.title ?? null, lines } })
  }
  if (source.supplements) {
    const extra = await Promise.resolve(source.supplements(key, since)).catch(() => [])
    for (const entry of extra) if (entry.chat.lines.length > 0) chats.push(entry)
  }
  return chats.sort((a, b) => b.at - a.at).map(({ chat }) => chat)
}
