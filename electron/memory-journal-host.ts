// What closes into a project's memory journal: a Workstream task that reached done / canceled, and a
// Swarm that completed with no task of its own (a task's close already covers its Swarm).
import type { JournalClose } from './project-brain/memory-journal.js'
import type { SwarmSession } from './swarm/swarm-types.js'
import type { Workstream, WorkstreamTask } from './workstream/workstream-types.js'

/** The task's close, in the checkout of its repository (else the Workstream's only one); null while
 *  it is open, deleted, or bound to no repository. */
export function workstreamTaskClose(ws: Workstream, task: WorkstreamTask): JournalClose | null {
  if (task.deletedAt || !task.completedAt || (task.status !== 'done' && task.status !== 'canceled')) return null
  const closedAt = Date.parse(task.completedAt)
  if (!Number.isFinite(closedAt)) return null
  const repoId = task.repoId ?? ws.primaryRepoId
  const repo = ws.repos.find(r => r.repoId === repoId) ?? (ws.repos.length === 1 ? ws.repos[0] : undefined)
  if (!repo) return null
  return {
    ref: `${ws.id}/${task.id}`,
    title: task.title,
    status: task.status,
    closedAt,
    prs: task.links.flatMap(link => (link.kind === 'pr' ? [link.prUrl] : [])),
    ...(ws.isDefault ? {} : { where: ws.title }),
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
