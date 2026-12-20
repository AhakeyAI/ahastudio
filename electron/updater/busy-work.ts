import type { BusyWorkItem, BusyWorkSummary } from './update-types.js';

export interface BusyWorkSources {
  agentSessions?: () => ReadonlyArray<{
    id: string;
    title?: string;
    provider?: string;
    status: string;
  }>;
  workstreamAgents?: () => ReadonlyArray<{
    id: string;
    handle?: string;
    title?: string;
    status: string;
    archived?: string;
    swarmMemberId?: string | null;
  }>;
  swarmMembers?: () => ReadonlyArray<{
    id: string;
    name: string;
    state: string;
    swarmTitle?: string;
  }>;
  workstreamTasks?: () => ReadonlyArray<{
    id: string;
    title: string;
    status: string;
  }>;
  terminals?: () => ReadonlyArray<{
    ptyId: string;
    title?: string;
    cliId?: string | null;
    shellId?: string | null;
    alive: boolean;
  }>;
  backgroundJobs?: () => ReadonlyArray<{
    id: string;
    label: string;
  }>;
}

/**
 * Inspects live agents, Swarm members, Workstream tasks, live PTY terminals and background jobs
 * so the updater never force-restarts while work is still running.
 */
export function collectBusyWork(sources: BusyWorkSources): BusyWorkSummary {
  const items: BusyWorkItem[] = [];
  let agents = 0;
  let terminals = 0;
  let tasks = 0;
  let backgroundJobs = 0;

  const seenSwarmMemberIds = new Set<string>();

  for (const session of sources.agentSessions?.() ?? []) {
    if (session.status !== 'running' && session.status !== 'starting') continue;
    agents += 1;
    items.push({
      kind: 'agent-session',
      id: session.id,
      label: session.title?.trim() || `${session.provider ?? 'Agent'} 会话`,
      detail: session.status === 'starting' ? '正在启动' : '运行中',
    });
  }

  for (const agent of sources.workstreamAgents?.() ?? []) {
    if (agent.archived) continue;
    if (agent.status !== 'running' && agent.status !== 'pending') continue;
    if (agent.swarmMemberId) seenSwarmMemberIds.add(agent.swarmMemberId);
    agents += 1;
    items.push({
      kind: 'workstream-agent',
      id: agent.id,
      label: agent.title?.trim() || (agent.handle ? `@${agent.handle}` : agent.id),
      detail: agent.status === 'pending' ? '排队执行中' : '运行中',
    });
  }

  for (const member of sources.swarmMembers?.() ?? []) {
    if (seenSwarmMemberIds.has(member.id)) continue;
    if (member.state !== 'working') continue;
    agents += 1;
    items.push({
      kind: 'swarm-member',
      id: member.id,
      label: member.swarmTitle ? `${member.swarmTitle} · @${member.name}` : `@${member.name}`,
      detail: '协作执行中',
    });
  }

  for (const task of sources.workstreamTasks?.() ?? []) {
    if (task.status !== 'in_progress') continue;
    tasks += 1;
    items.push({
      kind: 'workstream-task',
      id: task.id,
      label: `${task.id} ${task.title}`.trim(),
      detail: '进行中',
    });
  }

  for (const term of sources.terminals?.() ?? []) {
    if (!term.alive) continue;
    terminals += 1;
    items.push({
      kind: 'terminal',
      id: term.ptyId,
      label: term.title?.trim() || term.cliId || term.shellId || '终端',
      detail: '活动终端',
    });
  }

  for (const job of sources.backgroundJobs?.() ?? []) {
    backgroundJobs += 1;
    items.push({
      kind: 'background-job',
      id: job.id,
      label: job.label,
      detail: '后台执行中',
    });
  }

  return {
    busy: items.length > 0,
    agents,
    terminals,
    tasks,
    backgroundJobs,
    items,
  };
}

export function formatBusyWorkBrief(summary: BusyWorkSummary): string {
  if (!summary.busy) return '当前没有运行中的 Agent、终端或任务。';
  const parts: string[] = [];
  if (summary.agents > 0) parts.push(`${summary.agents} 个运行中的 Agent`);
  if (summary.terminals > 0) parts.push(`${summary.terminals} 个活动终端`);
  if (summary.tasks > 0) parts.push(`${summary.tasks} 个进行中的任务`);
  if (summary.backgroundJobs > 0) parts.push(`${summary.backgroundJobs} 个后台任务`);
  return `当前有 ${parts.join('、')}。`;
}
