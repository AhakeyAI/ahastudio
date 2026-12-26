import { useCallback, useState, useSyncExternalStore } from 'react';
import { useWorkstreamObjective } from '../../hooks/useWorkstreamObjective';
import { workstreamClient } from '../../lib/workstream-client';
import { OBJECTIVE_FORM_LIMITS, objectiveProgress, objectiveStatus, pauseAdvice, pauseNeedsAttention, pauseText, resumeBudgetHint, stoppedAtText, usageItems } from '../../lib/workstream-objective-model';
import type { WorkstreamObjectiveAction, WorkstreamObjectiveView, WorkstreamTask } from '../../types';
import { Badge, Button } from '../ui';
import { CriteriaList, ObjectiveEditDialog, ObjectiveReviewDialog } from './ObjectiveDialogs';
import { ObjectivePauseButton, usePauseScope } from './ObjectivePauseButton';

const TITLES_SHOWN = 3;

const names = (agents: readonly { handle: string }[]) => agents.map((agent) => `@${agent.handle}`).join('、');

function TaskTitles({ label, tasks }: { label: string; tasks: readonly WorkstreamTask[] }) {
  if (tasks.length === 0) return null;
  return (
    <div>
      <dt>{label}</dt>
      {tasks.slice(0, TITLES_SHOWN).map((task) => <dd key={task.id} title={task.title}>{task.title}</dd>)}
      {tasks.length > TITLES_SHOWN && <dd className="objective-more">另有 {tasks.length - TITLES_SHOWN} 个</dd>}
    </div>
  );
}

/** Done, under way and next, from the Workstream's own tasks. */
function ObjectiveProgressView({ workstreamId, objective }: { workstreamId: string; objective: NonNullable<WorkstreamObjectiveView['objective']> }) {
  const subscribe = useCallback(
    (listener: () => void) => workstreamClient.subscribeSpace(workstreamId, listener),
    [workstreamId],
  );
  const space = useSyncExternalStore(subscribe, () => workstreamClient.spaceSnapshot(workstreamId));
  const tasks = space?.tasks.filter((task) => task.workstreamId === workstreamId) ?? [];
  const progress = objectiveProgress(objective, tasks);
  if (!progress) return null;
  return (
    <div className="objective-progress">
      <p className="tnum"><span>任务</span><span>已完成 {progress.done} / {progress.total}</span></p>
      <div className="objective-bar" role="progressbar" aria-label="任务进度" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
        <span style={{ transform: `scaleX(${progress.done / progress.total})` }} />
      </div>
      <dl>
        <TaskTitles label="进行中" tasks={progress.now} />
        <TaskTitles label="接下来" tasks={progress.next} />
      </dl>
    </div>
  );
}

/** What this Workstream keeps working towards; only the person sets, resumes, confirms or removes it. */
export function ObjectiveSection({ workstreamId, locked, onNotify }: { workstreamId: string; locked: boolean; onNotify?: (message: string) => void }) {
  const { view, error, save, act } = useWorkstreamObjective(workstreamId);
  const [dialog, setDialog] = useState<'edit' | 'review' | null>(null);
  const [clearing, setClearing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const scope = usePauseScope(workstreamId);
  const objective = view?.objective ?? null;
  const status = view && objectiveStatus(view);
  const resume = async () => {
    const failed = await act('resume', note.trim() || undefined);
    if (!failed) setNote('');
    return failed;
  };
  /** Approves exactly what is on screen, whatever the Orchestrator proposed since. */
  const approve = async () => {
    if (!view || !objective) return;
    setBusy(true);
    const failed = await save({ goal: view.goal, criteria: objective.criteria, limits: objective.limits, resumeOnRestart: objective.resumeOnRestart });
    setProblem(failed);
    setBusy(false);
    if (!failed) onNotify?.('已同意目标，协调者开始推进');
  };
  const run = async (action: WorkstreamObjectiveAction, stopAgents = false) => {
    setBusy(true);
    setProblem(action === 'resume' ? await resume() : await act(action, undefined, { stopAgents }));
    setBusy(false);
    setClearing(false);
  };
  return (
    <section className="ams-section" aria-label="目标">
      <div className="ams-section-head">
        <h3>目标{status && <Badge tone={status.tone}>{status.label}</Badge>}</h3>
        {objective?.status !== 'draft' && <Button variant="outline" size="sm" disabled={locked || !view} onClick={() => setDialog('edit')}>{objective ? '编辑' : '设定目标'}</Button>}
      </div>
      {error && <p className="ams-error" role="alert">{error}</p>}
      {!view && !error && <p>正在读取…</p>}
      {view && !objective && <p>还没有设定。可以在对话里告诉协调者要做到什么，让它提议目标，你同意后开始；也可以在这里自己写。之后协调者会在所有 Agent 空闲时自动继续，直到你确认达成。</p>}
      {view && objective && (
        <div className="objective-card">
          {objective.status === 'draft' && (
            <div className="objective-pause" data-attention>
              <p><strong>协调者提议了这个目标</strong><time className="tnum">{stoppedAtText(objective.stoppedAt)}</time></p>
              <p>同意后马上开始，会消耗额度。也可以在对话里直接回复同意，或说明要改什么。</p>
            </div>
          )}
          {objective.status === 'paused' && (
            <div className="objective-pause" data-attention={pauseNeedsAttention(objective) || undefined}>
              <p><strong>{pauseText(objective)}</strong><time className="tnum">{stoppedAtText(objective.stoppedAt)}</time></p>
              {objective.note && <p>{objective.note}</p>}
              {pauseAdvice(objective) && <p>{pauseAdvice(objective)}</p>}
              {scope.withObjective.length > 0 && <p>{names(scope.withObjective)} 已一并暂停，目标继续时会接着工作。</p>}
              {scope.running.length > 0 && <p>{names(scope.running)} 还在跑完这一轮。</p>}
            </div>
          )}
          <p className="objective-goal">{view.goal}</p>
          <CriteriaList objective={objective} />
          {objective.status !== 'draft' && <ObjectiveProgressView workstreamId={workstreamId} objective={objective} />}
          <dl className="objective-usage tnum" aria-label={objective.status === 'draft' ? '预算上限' : '预算'}>
            {usageItems(view).map((item) => (
              <div key={item.label} data-spent={item.spent || undefined}>
                <dt>{item.label}</dt>
                <dd>{item.used}<span>{item.limit}</span></dd>
              </div>
            ))}
          </dl>
          {objective.status === 'active' && view.waiting === 'person' && <p>有事情在等你处理，处理后协调者会继续。{scope.byPerson.length > 0 ? `你暂停了 ${names(scope.byPerson)}，也可以让它们继续。` : ''}</p>}
          {objective.status === 'active' && view.waiting === 'agents' && <p>子 Agent 正在工作。</p>}
          {objective.status === 'active' && objective.note && <p>你的说明：{objective.note}</p>}
          {objective.status === 'paused' && !clearing && (
            <label className="ams-field">
              <span>补充说明（可选）</span>
              <textarea
                className="aha-ui-input ams-textarea" rows={2} disabled={busy || locked} maxLength={OBJECTIVE_FORM_LIMITS.note} value={note}
                placeholder="例如：先做完迁移，测试下一步再补" onChange={(event) => setNote(event.target.value)}
              />
              <span className="ams-hint">{resumeBudgetHint(view)}。也可以在对话里直接说继续。</span>
            </label>
          )}
          {objective.status === 'active' && <p>暂停后，协调者不会自动继续，也不能自行派发新工作；正在运行的子 Agent 可以跑完这一轮，也可以一并停下。{objective.resumeOnRestart ? '重启应用后会自动继续。' : '重启应用后会先暂停，等你确认。'}</p>}
          {problem && <p className="ams-error" role="alert">{problem}</p>}
          <div className="objective-actions">
            {clearing ? (
              <>
                <span>清除验收标准和预算？目标文字会保留。</span>
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => setClearing(false)}>不清除</Button>
                <Button variant="destructive" size="sm" disabled={busy || locked} onClick={() => void run('clear')}>确认清除</Button>
              </>
            ) : (
              <>
                {objective.status === 'draft' && <Button size="sm" disabled={busy || locked} onClick={() => void approve()}>同意并开始</Button>}
                {objective.status === 'draft' && <Button variant="secondary" size="sm" disabled={busy || locked} onClick={() => setDialog('edit')}>修改</Button>}
                {objective.status === 'proposed' && <Button size="sm" disabled={locked} onClick={() => setDialog('review')}>验收</Button>}
                {objective.status === 'paused' && <Button size="sm" disabled={busy || locked} onClick={() => void run('resume')}>继续推进</Button>}
                {objective.status === 'paused' && objective.pauseReason === 'budget' && <Button variant="secondary" size="sm" disabled={busy || locked} onClick={() => setDialog('edit')}>调整预算</Button>}
                {objective.status === 'active' && <ObjectivePauseButton workstreamId={workstreamId} variant="secondary" disabled={busy || locked} onPause={(stopAgents) => void run('pause', stopAgents)} />}
                <Button className="objective-clear" variant="ghost" size="sm" disabled={busy || locked} onClick={() => (objective.status === 'draft' ? void run('clear') : setClearing(true))}>{objective.status === 'draft' ? '不采用' : '清除'}</Button>
              </>
            )}
          </div>
        </div>
      )}
      {dialog === 'edit' && view && !locked && (
        <ObjectiveEditDialog
          view={view}
          onSave={save}
          onResume={resume}
          onSaved={(resumed) => onNotify?.(resumed ? '目标已保存，已继续推进' : '目标已保存')}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'review' && view && objective?.status === 'proposed' && !locked && (
        <ObjectiveReviewDialog workstreamId={workstreamId} view={view} objective={objective} onAct={act} onClose={() => setDialog(null)} onNotify={onNotify} />
      )}
    </section>
  );
}
