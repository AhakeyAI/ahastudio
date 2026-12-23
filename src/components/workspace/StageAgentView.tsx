import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { swarmClient } from '../../lib/swarm-client';
import { openWorkstreamTask, workstreamClient } from '../../lib/workstream-client';
import type { StageAgentTarget } from '../../lib/workstream-stage-tabs-model';
import { SwarmMemberSessionView } from '../swarm/SwarmMemberSessionView';
import '../swarm/swarm-panel.css';

/**
 * A sub-agent opened as a center-stage tab: a Workstream task agent / listener, a nested Swarm member,
 * or a member of a Swarm a standalone conversation coordinates. Full width, beside its Orchestrator.
 */
export function StageAgentView({
  target,
  backLabel,
  onBack,
  onNotify,
  onUpgrade,
}: {
  target: StageAgentTarget;
  backLabel: { label: string; title: string };
  onBack: () => void;
  onNotify: (message: string) => void;
  /** A Workstream agent that turned out to be a nested Swarm member re-opens as that member. */
  onUpgrade: (target: StageAgentTarget) => void;
}) {
  const swarmId = target.kind === 'swarm-member' ? target.swarmId : null;
  const workstreamId = target.kind === 'workstream-agent' ? target.workstreamId : null;
  const subscribeSwarm = useCallback(
    (listener: () => void) => (swarmId ? swarmClient.subscribeSwarm(swarmId, listener) : () => {}),
    [swarmId],
  );
  const subscribeSpace = useCallback(
    (listener: () => void) => (workstreamId ? workstreamClient.subscribeSpace(workstreamId, listener) : () => {}),
    [workstreamId],
  );
  const swarmDetail = useSyncExternalStore(subscribeSwarm, () => swarmClient.getDetail(swarmId));
  const swarmError = useSyncExternalStore(subscribeSwarm, () => swarmClient.getError(swarmId));
  const wsSpace = useSyncExternalStore(subscribeSpace, () => workstreamClient.spaceSnapshot(workstreamId));

  const wsAgent = target.kind === 'workstream-agent'
    ? wsSpace?.agents.find((a) => a.id === target.agentId) ?? null
    : null;
  const upgradeTo = wsAgent?.role === 'swarm-member' && wsAgent.swarmSessionId && wsAgent.swarmMemberId
    ? { swarmId: wsAgent.swarmSessionId, memberId: wsAgent.swarmMemberId, workstreamId: wsAgent.workstreamId }
    : null;
  useEffect(() => {
    if (upgradeTo) onUpgrade({ kind: 'swarm-member', ...upgradeTo });
  }, [upgradeTo?.swarmId, upgradeTo?.memberId]);

  let body;
  if (target.kind === 'swarm-member') {
    const member = swarmDetail?.members.find((m) => m.id === target.memberId);
    body = swarmDetail && member ? (
      <SwarmMemberSessionView
        key={`swm:${member.id}`}
        detail={swarmDetail}
        member={member}
        onNotify={onNotify}
        onBackToSwarm={onBack}
        backLabel={backLabel}
        {...(target.workstreamId ? { onOpenTask: (taskId: string) => openWorkstreamTask(taskId, target.workstreamId ?? null) } : {})}
      />
    ) : (
      <div className="swarm-panel"><div className="swarm-empty">{swarmError ?? '正在加载 Swarm 成员会话…'}</div></div>
    );
  } else if (wsAgent && !upgradeTo) {
    body = (
      <SwarmMemberSessionView
        key={`wsa:${target.workstreamId}:${wsAgent.id}`}
        workstreamAgent={{ workstreamId: target.workstreamId, agent: wsAgent, readOnly: Boolean(wsSpace?.readOnly), availableClis: wsSpace?.availableClis ?? [] }}
        onNotify={onNotify}
        onBackToSwarm={onBack}
        backLabel={backLabel}
        onOpenTask={(taskId) => openWorkstreamTask(taskId, target.workstreamId)}
      />
    );
  } else {
    body = <div className="swarm-panel"><div className="swarm-empty">正在加载 Agent 会话…</div></div>;
  }
  return <div className="stage-agent-view">{body}</div>;
}
