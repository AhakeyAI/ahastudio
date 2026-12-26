import { useState } from 'react';
import { useWorkstreamObjective } from '../../hooks/useWorkstreamObjective';
import { getSwarmTransport } from '../../lib/swarm-transport';
import type { WorkstreamAttention } from '../../types';
import { CriteriaList, ObjectiveReviewDialog } from '../workstream/ObjectiveDialogs';

type Run = (work: () => Promise<{ ok: boolean; error?: string } | undefined>, success: string) => void;
const result = (problem: string | null) => (problem ? { ok: false, error: problem } : { ok: true });

/** Settles one Workstream-level decision without leaving the Activity Center. */
export function AttentionDetail({ workstreamId, attention, locked, run, onNotify }: {
  workstreamId: string; attention: WorkstreamAttention; locked: boolean; run: Run; onNotify: (message: string) => void;
}) {
  const { view, save, act } = useWorkstreamObjective(attention.kind.startsWith('objective') ? workstreamId : null);
  const [reviewing, setReviewing] = useState(false);
  const objective = view?.objective ?? null;
  const button = (label: string, onClick: () => void) => (
    <div className="activity-actions"><button type="button" className="activity-btn is-primary" disabled={locked} onClick={onClick}>{label}</button></div>
  );
  switch (attention.kind) {
    case 'objective-draft':
      if (!view || objective?.status !== 'draft') return null;
      return (
        <>
          <CriteriaList objective={objective} />
          {button('同意并开始', () => run(async () => result(await save({
            goal: view.goal, criteria: objective.criteria, limits: objective.limits, resumeOnRestart: objective.resumeOnRestart,
          })), '已同意目标，协调者开始推进'))}
        </>
      );
    case 'objective-paused':
      return button('继续推进', () => run(async () => result(await act('resume')), '目标已继续推进'));
    case 'plan':
      return button('批准蓝图', () => run(() => getSwarmTransport().approvePlan({ swarmId: attention.swarmId!, proposedAt: attention.at }), '已批准，团队开始工作'));
    case 'objective-review':
    case 'deliver':
      return (
        <>
          {button(attention.kind === 'deliver' ? '审查并合入' : '验收', () => setReviewing(true))}
          {reviewing && (attention.kind === 'deliver' || objective?.status === 'proposed') && (
            <ObjectiveReviewDialog workstreamId={workstreamId} view={view} objective={attention.kind === 'deliver' ? null : objective} onAct={act}
              onClose={() => setReviewing(false)} onNotify={onNotify} />
          )}
        </>
      );
  }
}
