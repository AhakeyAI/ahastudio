import type { AgentSessionManager } from './orchestration/agent-session-manager.js'
import type { SwarmRepository } from './swarm/swarm-store.js'
import type { WorkstreamService } from './workstream/workstream-service.js'
import type { BrainTarget } from './agent-runtime/brain-prompt.js'
export type { BrainTarget }
/** What the person's memory IPC may name: a caller, or a Swarm by its own repository (board candidates). */
export type MemoryRepoTarget = BrainTarget | { kind: 'swarm'; id: string }

export interface BrainHostDeps {
  root: string
  sessions: Pick<AgentSessionManager, 'list'>
  swarm: SwarmRepository
  secrets: () => readonly string[]
}

/** Who a memory caller is: the person's conversation, an Orchestrator, or a sub-agent ('member'). */
export interface MemorySession {
  sessionId: string
  cwd: string
  role: 'direct' | 'orchestrator' | 'member'
  workstreamId?: string
  task?: string
  /** Human-readable attribution label for sub-agents (e.g. `@worker (TASK-3)` or `@reviewer`). */
  label?: string
  agentId?: string
}

// IPC and MCP share session identity, never write authority.
export function brainContext(deps: BrainHostDeps, ws?: WorkstreamService) {
  function resolve(target: BrainTarget): MemorySession {
    const unavailable = () => { throw new Error('memory_session_unavailable') }
    if (target.kind === 'session') {
      const info = deps.sessions.list().find(s => s.id === target.id)
      if (!info || info.status === 'closed' || info.handoff || info.sessionRole === 'member' ||
          (info.workstreamId && ws?.store.isWorkstreamReadOnly(info.workstreamId))) return unavailable()
      return { sessionId: info.id, cwd: info.cwd, role: info.sessionRole === 'orchestrator' ? 'orchestrator' : 'direct',
        workstreamId: info.workstreamId ?? undefined }
    }
    if (target.kind === 'agent') {
      const agent = ws?.store.getAgent(target.workstreamId, target.id)
      if (!agent || agent.archived || agent.remoteDeviceId || agent.remoteTaskId || ws?.store.isWorkstreamReadOnly(target.workstreamId)) return unavailable()
      const label = `@${agent.handle}${agent.taskId ? ` (${agent.taskId})` : ''}`
      return { sessionId: agent.id, agentId: agent.id, role: 'member', cwd: agent.worktreePath ?? agent.cwd,
        workstreamId: target.workstreamId, task: agent.taskId ?? undefined, label }
    }
    const member = deps.swarm.getMember(target.id)
    if (!member || member.remoteDeviceId || member.remoteTaskId || member.swarmId !== target.swarmId || member.state === 'killed' ||
        deps.swarm.isSessionReadOnly(target.swarmId)) return unavailable()
    const workstreamId = ws ? deps.swarm.ownerOf(member.swarmId) : null
    const agent = workstreamId ? ws?.store.getAgent(workstreamId, member.id) : undefined
    if (ws && (!workstreamId || ws.store.isWorkstreamReadOnly(workstreamId) || !agent || agent.archived ||
        agent.role !== 'swarm-member' || agent.swarmSessionId !== member.swarmId || agent.swarmMemberId !== member.id)) {
      return unavailable()
    }
    return { sessionId: member.id, agentId: member.id, role: 'member', cwd: member.worktreePath ?? member.cwd,
      workstreamId: workstreamId ?? undefined, task: agent?.taskId ?? undefined, label: `@${member.name}` }
  }
  /** The repository a target's memory lives in. A Swarm uses the repository it runs in, which in a
   *  multi-repo Workstream need not be the Orchestrator's, and stays usable after its coordinator closed. */
  function cwdOf(target: MemoryRepoTarget): string {
    if (target.kind !== 'swarm') return resolve(target).cwd
    const session = deps.swarm.getSession(target.id)
    if (!session || deps.swarm.isSessionReadOnly(target.id)) throw new Error('memory_session_unavailable')
    if (ws) {
      const owner = deps.swarm.ownerOf(target.id)
      if (!owner || ws.store.isWorkstreamReadOnly(owner)) throw new Error('memory_session_unavailable')
    }
    return session.repoRootPath
  }
  return { resolve, cwdOf }
}
