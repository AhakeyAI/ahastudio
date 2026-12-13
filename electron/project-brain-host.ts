import { realpath } from 'node:fs/promises'
import { inspectGitRepo } from './git/git-service.js'
import type { AgentSessionManager } from './orchestration/agent-session-manager.js'
import type { SwarmRepository } from './swarm/swarm-store.js'
import type { WorkstreamService } from './workstream/workstream-service.js'
import type { BrainSession } from './project-brain/commands.js'
import type { TaskFact } from './project-brain/evidence.js'

export type BrainTarget = { kind: 'session'; id: string } | { kind: 'agent'; id: string; workstreamId: string }
  | { kind: 'member'; id: string; swarmId: string }

export interface BrainHostDeps {
  root: string
  sessions: Pick<AgentSessionManager, 'list'>
  swarm: SwarmRepository
  secrets: () => readonly string[]
}

// IPC and read-only MCP share session identity and current task facts, never write authority.
export function brainContext(deps: BrainHostDeps, ws?: WorkstreamService) {
  function resolve(target: BrainTarget): BrainSession {
    const unavailable = () => { throw new Error('brain_session_unavailable') }
    if (target.kind === 'session') {
      const info = deps.sessions.list().find(s => s.id === target.id)
      if (!info || info.status === 'closed' || info.handoff || info.sessionRole === 'member' ||
          (info.workstreamId && ws?.store.isWorkstreamReadOnly(info.workstreamId))) return unavailable()
      return { sessionId: info.id, cwd: info.cwd, role: info.sessionRole === 'orchestrator' ? 'orchestrator' : 'direct',
        workstreamId: info.workstreamId ?? undefined }
    }
    if (target.kind === 'agent') {
      const agent = ws?.store.getAgent(target.workstreamId, target.id)
      if (!agent || agent.archived || ws?.store.isWorkstreamReadOnly(target.workstreamId)) return unavailable()
      return { sessionId: agent.id, role: 'member', cwd: agent.worktreePath ?? agent.cwd,
        workstreamId: target.workstreamId, task: agent.taskId ?? undefined }
    }
    const member = deps.swarm.getMember(target.id)
    if (!member || member.swarmId !== target.swarmId || member.state === 'killed' ||
        deps.swarm.isSessionReadOnly(target.swarmId)) return unavailable()
    const workstreamId = ws ? deps.swarm.ownerOf(member.swarmId) : null
    const agent = workstreamId ? ws?.store.getAgent(workstreamId, member.id) : undefined
    if (ws && (!workstreamId || ws.store.isWorkstreamReadOnly(workstreamId) || !agent || agent.archived ||
        agent.role !== 'swarm-member' || agent.swarmSessionId !== member.swarmId || agent.swarmMemberId !== member.id)) {
      return unavailable()
    }
    return { sessionId: member.id, role: 'member', cwd: member.worktreePath ?? member.cwd,
      workstreamId: workstreamId ?? undefined, task: agent?.taskId ?? undefined }
  }
  async function tasks(session: BrainSession, commonDir: string): Promise<TaskFact[]> {
    if (!ws || !session.workstreamId) return []
    const owner = ws.store.getWorkstream(session.workstreamId)
    if (!owner) return []
    const actual = await realpath(commonDir)
    for (const repo of owner.repos) {
      const git = await inspectGitRepo(repo.rootPath)
      if (!git.ok || !git.commonDir || await realpath(git.commonDir) !== actual) continue
      return ws.tasks.listTasks(owner.id).filter(t => t.repoId === repo.repoId ||
        (!t.repoId && owner.repos.length === 1)).map(t => ({
        key: owner.id + '/' + t.id, id: t.id, title: t.title, status: t.status,
        paths: t.links.flatMap(link => link.kind === 'document' || link.kind === 'experiment' ? [link.path] : []),
      }))
    }
    return []
  }
  return { resolve, tasks }
}
