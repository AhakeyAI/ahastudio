import type {
  BrowserBinding,
  BrowserLayout,
  BrowserLinkSource,
  SwarmSnapshotView,
  WorkstreamSnapshot,
} from '../types';
import type { StageAgentTarget } from './workstream-stage-tabs-model';
import type { AgentPromptTarget } from './agent-prompt-targets';

type Tab = BrowserLayout['tabs'][number];
export interface BrowserContext {
  scope: string;
  cwd: string;
  targetKey?: string;
  agent?: StageAgentTarget;
  space: (id: string) => WorkstreamSnapshot | null;
  swarm: (id: string) => Pick<SwarmSnapshotView, 'members' | 'session'> | undefined;
}

export function bindBrowserSource(context: BrowserContext, link?: BrowserLinkSource, path?: string, manual = false) {
  const { scope, agent } = context;
  const workstreamId = link?.workstreamId ?? (scope.startsWith('ws:') ? scope.slice(3) : undefined);
  const space = workstreamId ? context.space(workstreamId) : null;
  const ws = space?.workstreams.find((w) => w.id === workstreamId);
  const clickedTask = link?.taskId ? space?.tasks.find((t) => t.id === link.taskId) : undefined;
  const swarmTarget = !link?.taskId && agent?.kind === 'swarm-member' ? agent : undefined;
  const swarm = swarmTarget && context.swarm(swarmTarget.swarmId);
  const member = swarm?.members.find((m) => m.id === swarmTarget?.memberId);
  const agentId = link?.taskId
    ? (clickedTask && clickedTask.assigneeAgentId) || undefined
    : agent?.kind === 'workstream-agent'
      ? agent.agentId
      : undefined;
  const actor = agentId ? space?.agents.find((a) => a.id === agentId) : undefined;
  const taskId =
    link?.taskId ??
    actor?.taskId ??
    (swarmTarget ? space?.tasks.find((t) => t.swarmSessionId === swarmTarget.swarmId)?.id : undefined);
  const worker = member ?? actor;
  const cwd =
    worker?.worktreePath ||
    worker?.cwd ||
    (clickedTask && ws?.repos.find((r) => r.repoId === clickedTask.repoId)?.rootPath) ||
    path ||
    context.cwd;
  const coordinator = space?.orchestratorSessionId ?? swarm?.session.coordinatorSessionId;
  const targetKey =
    (workstreamId || swarmTarget) && coordinator ? 'session:' + coordinator : (link?.targetKey ?? context.targetKey);
  const binding: BrowserBinding = {
    ...(targetKey ? { targetKey } : {}),
    ...(workstreamId ? { workstreamId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(swarmTarget ? { swarmId: swarmTarget.swarmId, memberId: swarmTarget.memberId } : {}),
    ...(worker?.worktreePath ? { worktree: true } : {}),
  };
  const source = [
    manual ? '手动打开' : link?.targetKey?.startsWith('pty:') ? '终端链接' : taskId ? '任务链接' : '网页链接',
    ws?.title,
    taskId,
    actor ? '@' + actor.handle : member ? '@' + member.name : '',
    worker?.branch,
  ]
    .filter(Boolean)
    .join(' · ')
    .slice(0, 160);
  return { scope, cwd: cwd.slice(0, 1024), source, binding };
}

// Never infer a new owner from a port, a title or the currently focused conversation.
export function browserSourceStatus(tab: Tab, context: BrowserContext): 'valid' | 'pending' | 'expired' {
  const b = tab.binding;
  if (!b) return 'valid';
  if (b.workstreamId) {
    const space = context.space(b.workstreamId);
    if (!space) return 'pending';
    const ws = space.workstreams.find((w) => w.id === b.workstreamId);
    if (!ws || ws.status === 'archived') return 'expired';
    if (b.taskId) {
      const task = space.tasks.find((t) => t.id === b.taskId && t.workstreamId === b.workstreamId);
      if (
        !task ||
        task.deletedAt ||
        (b.agentId && task.assigneeAgentId !== b.agentId) ||
        (b.swarmId && task.swarmSessionId !== b.swarmId)
      )
        return 'expired';
    }
    if (b.agentId) {
      const actor = space.agents.find((a) => a.id === b.agentId && a.workstreamId === b.workstreamId);
      if (
        !actor ||
        actor.archived ||
        (actor.taskId && actor.taskId !== b.taskId) ||
        (b.worktree && actor.worktreePath !== tab.cwd)
      )
        return 'expired';
    }
  }
  if (b.swarmId) {
    const swarm = context.swarm(b.swarmId);
    if (!swarm) return 'pending';
    const member = swarm.members.find((m) => m.id === b.memberId);
    if (!member || member.killedAt || (b.worktree && member.worktreePath !== tab.cwd)) return 'expired';
  }
  return 'valid';
}

export function browserFeedbackTargets(tab: Tab | undefined, targets: readonly AgentPromptTarget[]) {
  const owner = tab?.binding;
  if (!owner?.workstreamId && !owner?.swarmId) return targets;
  return targets.filter(
    (t) =>
      t.kind === 'session' &&
      (owner.workstreamId
        ? t.workstreamId === owner.workstreamId && t.role === 'orchestrator'
        : t.key === owner.targetKey),
  );
}
