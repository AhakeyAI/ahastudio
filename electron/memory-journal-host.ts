// What closes into a project's memory journal: a Workstream task that reached done / canceled, and a
// Swarm that completed with no task of its own (a task's close already covers its Swarm).
// Also extracts human-answered AskUser cards as supplemental TidyUpChat entries for a project.
import type { JournalClose } from './project-brain/memory-journal.js'
import type { TidyUpChat } from './project-brain/tidy-up.js'
import type { SwarmSession } from './swarm/swarm-types.js'
import type { AskUserQueueItem, Workstream, WorkstreamTask } from './workstream/workstream-types.js'

/** Extracts the latest concise non-empty note entry from a task's notes (strips `[@handle timestamp]` header). */
function taskCloseSummary(notes: string | undefined): string | undefined {
  const trimmed = notes?.trim()
  if (!trimmed) return undefined
  const blocks = trimmed.split(/\n{2,}/).map(block => block.trim()).filter(Boolean)
  const latest = blocks.at(-1)
  if (!latest) return undefined
  const cleaned = latest.replace(/^\[@[^\]]+\]\s*/u, '').replace(/\s+/g, ' ').trim()
  return cleaned ? cleaned.slice(0, 160) : undefined
}

/** The task's close, in the checkout of its repository (else the Workstream's only one); null while
 *  it is open, deleted, or bound to no repository. */
export function workstreamTaskClose(ws: Workstream, task: WorkstreamTask): JournalClose | null {
  if (task.deletedAt || !task.completedAt || (task.status !== 'done' && task.status !== 'canceled')) return null
  const closedAt = Date.parse(task.completedAt)
  if (!Number.isFinite(closedAt)) return null
  const repoId = task.repoId ?? ws.primaryRepoId
  const repo = ws.repos.find(r => r.repoId === repoId) ?? (ws.repos.length === 1 ? ws.repos[0] : undefined)
  if (!repo) return null
  const summary = taskCloseSummary(task.notes)
  return {
    ref: `${ws.id}/${task.id}`,
    title: task.title,
    status: task.status,
    closedAt,
    prs: task.links.flatMap(link => (link.kind === 'pr' ? [link.prUrl] : [])),
    ...(ws.isDefault ? {} : { where: ws.title }),
    ...(summary ? { summary } : {}),
    cwd: repo.rootPath,
  }
}

/** A completed Swarm's close; its last update stands in for the time, so it is journaled once. */
export function swarmSessionClose(session: SwarmSession): JournalClose | null {
  if (session.phase !== 'completed' || !session.repoRootPath) return null
  const closedAt = Date.parse(session.updatedAt)
  if (!Number.isFinite(closedAt)) return null
  return { ref: `swarm ${session.id}`, title: session.title, status: 'completed', closedAt, cwd: session.repoRootPath, once: true }
}

/**
 * Turns human-answered Workstream AskUser cards (answered at or after `since`) into TidyUpChat
 * records so background tidy-ups capture explicit human decisions made in Workstreams too.
 */
export function askUserTidySupplements(
  ws: Pick<Workstream, 'title'>,
  items: readonly AskUserQueueItem[],
  since: number,
): { at: number; chat: TidyUpChat }[] {
  const results: { at: number; chat: TidyUpChat }[] = []
  for (const item of items) {
    if (item.status !== 'answered' || !item.answeredAt || !item.answers) continue
    const at = Date.parse(item.answeredAt)
    if (!Number.isFinite(at) || at < since) continue
    const lines: TidyUpChat['lines'] = []
    item.questions.forEach((q, index) => {
      const answer = item.answers?.[index]
      const reply = [...(answer?.selectedLabels ?? []), answer?.customText].filter(Boolean).join('、').trim()
      if (!reply) return
      lines.push({ by: 'agent', text: `[AskUser ${q.header}] ${q.question}` })
      lines.push({ by: 'person', text: `${q.header}：${reply}` })
    })
    if (lines.length > 0) {
      const label = item.taskId ? `${ws.title} · ${item.taskId} AskUser` : `${ws.title} · AskUser`
      results.push({ at, chat: { title: label, lines } })
    }
  }
  return results
}
