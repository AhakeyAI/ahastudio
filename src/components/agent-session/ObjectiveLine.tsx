// A quiet line above the Orchestrator's composer: where the objective stands and the one step it needs from the person.
import { useState } from 'react';
import { Target } from 'lucide-react';
import { useWorkstreamObjective } from '../../hooks/useWorkstreamObjective';
import { objectiveLineText, pauseNeedsAttention } from '../../lib/workstream-objective-model';
import { openWorkstreamSettings } from '../../lib/workstream-client';
import { Button } from '../ui';
import { ObjectiveReviewDialog } from '../workstream/ObjectiveDialogs';
import { ObjectivePauseButton } from '../workstream/ObjectivePauseButton';

export function ObjectiveLine({ workstreamId, locked, onNotify }: { workstreamId: string; locked: boolean; onNotify?: (message: string) => void }) {
  const { view, act } = useWorkstreamObjective(workstreamId);
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const objective = view?.objective;
  const text = view && objectiveLineText(view);
  if (!view || !objective || !text) return null;
  const run = async (action: 'pause' | 'resume', stopAgents = false) => {
    setBusy(true);
    const problem = await act(action, undefined, { stopAgents });
    setBusy(false);
    if (problem) onNotify?.(problem);
  };
  return (
    <div className="objective-line" role="status" data-attention={objective.status === 'draft' || objective.status === 'proposed' || pauseNeedsAttention(objective) || undefined}>
      <button type="button" className="objective-line-main" title={(objective.status === 'paused' && objective.note) || view.goal} onClick={() => openWorkstreamSettings(workstreamId)}>
        <Target size={12} aria-hidden="true" />
        <span className="objective-line-text tnum">{text}</span>
      </button>
      {objective.status === 'draft' && <Button variant="outline" size="sm" onClick={() => openWorkstreamSettings(workstreamId)}>查看</Button>}
      {objective.status === 'proposed' && <Button variant="outline" size="sm" disabled={locked} onClick={() => setReviewing(true)}>核对</Button>}
      {objective.status === 'paused' && <Button variant="outline" size="sm" disabled={busy || locked} onClick={() => void run('resume')}>继续推进</Button>}
      {objective.status === 'active' && <ObjectivePauseButton workstreamId={workstreamId} variant="ghost" disabled={busy || locked} onPause={(stopAgents) => void run('pause', stopAgents)} />}
      {reviewing && objective.status === 'proposed' && (
        <ObjectiveReviewDialog workstreamId={workstreamId} view={view} objective={objective} onAct={act} onClose={() => setReviewing(false)} onNotify={onNotify} />
      )}
    </div>
  );
}
