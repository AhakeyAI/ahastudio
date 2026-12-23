import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { workstreamClient } from '../../lib/workstream-client';
import { objectivePauseScope } from '../../lib/workstream-panel-model';
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui';

export function usePauseScope(workstreamId: string) {
  const subscribe = useCallback(
    (listener: () => void) => workstreamClient.subscribeSpace(workstreamId, listener),
    [workstreamId],
  );
  const space = useSyncExternalStore(subscribe, () => workstreamClient.spaceSnapshot(workstreamId));
  const agents = space?.agents;
  return useMemo(() => objectivePauseScope(agents?.filter((agent) => agent.workstreamId === workstreamId) ?? []), [agents, workstreamId]);
}

/** Pauses the objective; while sub-agents are at work the person first says what happens to them. */
export function ObjectivePauseButton({ workstreamId, variant, disabled, onPause }: {
  workstreamId: string; variant: 'ghost' | 'secondary'; disabled: boolean; onPause: (stopAgents: boolean) => void;
}) {
  const { running, swarmRunning } = usePauseScope(workstreamId);
  if (running.length === 0) return <Button variant={variant} size="sm" disabled={disabled} onClick={() => onPause(false)}>暂停</Button>;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant={variant} size="sm" disabled={disabled}>暂停</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="objective-pause-menu">
        <DropdownMenuItem onSelect={() => onPause(false)}>
          <span>只暂停目标<small>{running.length} 个子 Agent 跑完这一轮</small></span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onPause(true)}>
          <span>一并暂停子 Agent<small>马上停下 {running.length} 个，目标继续时接着工作{swarmRunning > 0 ? '；Swarm 成员不会停下' : ''}</small></span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
