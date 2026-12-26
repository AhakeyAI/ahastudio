import { useState } from 'react';
import type { ActOnObjective, SaveObjective } from '../../hooks/useWorkstreamObjective';
import { draftFromObjective, OBJECTIVE_FORM_LIMITS, parseObjectiveDraft, type ObjectiveDraft } from '../../lib/workstream-objective-model';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { useDeliveryReview } from '../../hooks/useDeliveryReview';
import type { WorkstreamDeliveryReview, WorkstreamObjectiveView } from '../../types';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, LoadingSpinner, Switch } from '../ui';
import '../agent-model-settings.css';
import './objective.css';

type Objective = NonNullable<WorkstreamObjectiveView['objective']>;

/** The acceptance criteria, each with the evidence the Orchestrator gave for it. */
export function CriteriaList({ objective }: { objective: Objective }) {
  return (
    <ol className="objective-criteria">
      {objective.criteria.map((criterion, index) => (
        <li key={index}>
          <span>{criterion}</span>
          {objective.evidence && <p className="objective-evidence"><span>证据</span>{objective.evidence[index] ?? '没有提供'}</p>}
        </li>
      ))}
    </ol>
  );
}

function saveHint(view: WorkstreamObjectiveView): string {
  if (view.objective?.status === 'paused') return '只保存时目标仍保持暂停。保存并继续会马上唤醒协调者，接着用剩下的预算；已经用完的重新计算。';
  if (view.objective?.status === 'draft') return '同意后会马上唤醒协调者开始工作，消耗额度。';
  if (view.objective?.status === 'active') return '保存后会通知协调者。已经用掉的预算保留。';
  return '保存后会马上唤醒协调者开始工作，消耗额度。';
}

export function ObjectiveEditDialog({ view, onSave, onResume, onSaved, onClose }: {
  view: WorkstreamObjectiveView; onSave: SaveObjective; onResume: () => Promise<string | null>; onSaved: (resumed: boolean) => void; onClose: () => void;
}) {
  const [draft, setDraft] = useState<ObjectiveDraft>(() => draftFromObjective(view));
  const [action, setAction] = useState<'save' | 'resume' | null>(null);
  const saving = action !== null;
  const paused = view.objective?.status === 'paused';
  const draftOffer = view.objective?.status === 'draft';
  const [error, setError] = useState<string | null>(null);
  const edit = (change: Partial<ObjectiveDraft>) => { setError(null); setDraft((current) => ({ ...current, ...change })); };
  const save = async (resume: boolean) => {
    const parsed = parseObjectiveDraft(draft);
    if (!parsed.ok) return setError(parsed.error);
    setAction(resume ? 'resume' : 'save');
    let problem = await onSave(parsed.value);
    if (!problem && resume) {
      const failed = await onResume();
      if (failed) problem = `目标已保存，但没能继续：${failed}`;
    }
    setAction(null);
    if (problem) return setError(problem);
    onSaved(resume);
    onClose();
  };
  const limit = (key: 'maxFollowUps' | 'maxHours' | 'maxAgentTurns', label: string, placeholder?: string) => (
    <label className="ams-field">
      <span>{label}</span>
      <Input
        inputMode="decimal" disabled={saving} value={draft[key]} {...(placeholder ? { placeholder } : {})}
        onChange={(event) => edit({ [key]: event.target.value })}
      />
    </label>
  );
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent busy={saving} className="ams-dialog">
        <DialogHeader>
          <DialogTitle>{draftOffer ? '修改提议的目标' : view.objective ? '编辑目标' : '设定目标'}</DialogTitle>
          <DialogDescription>所有 Agent 都空闲、又没有事情等你时，协调者会自动继续推进，直到你确认达成或预算用完。</DialogDescription>
        </DialogHeader>
        <div className="ams-form">
          <label className="ams-field">
            <span>目标</span>
            <textarea
              className="aha-ui-input ams-textarea" rows={2} disabled={saving} maxLength={OBJECTIVE_FORM_LIMITS.goal} value={draft.goal}
              placeholder="例如：把设置页迁移到新的表单组件"
              onChange={(event) => edit({ goal: event.target.value })}
            />
          </label>
          <label className="ams-field">
            <span>验收标准（每行一条）</span>
            <textarea
              className="aha-ui-input ams-textarea objective-criteria-input" rows={5} disabled={saving} value={draft.criteria}
              placeholder={'例如：\n旧表单组件不再被引用\ntypecheck 和设置页测试全部通过'}
              onChange={(event) => edit({ criteria: event.target.value })}
            />
          </label>
          <p className="ams-hint">写成能核对的结果。协调者报告完成时要为每条附证据；AhaStudio 不替你验证，由你核对后确认。</p>
          <div className="objective-limits" role="group" aria-label="预算">
            {limit('maxFollowUps', '自动推进次数')}
            {limit('maxHours', '最长时间（小时）', '不限')}
            {limit('maxAgentTurns', '子 Agent 轮次', '不限')}
          </div>
          <p className="ams-hint">任何一项用完就暂停。时间按钟表计算，不是金额上限；正在运行的一轮不会被打断。</p>
          <div className="objective-restart">
            <div>
              <span>重启应用后自动继续</span>
              <p className="ams-hint">关闭时，重启后目标会暂停，等你点「继续推进」。</p>
            </div>
            <Switch checked={draft.resumeOnRestart} size="sm" disabled={saving} aria-label="重启应用后自动继续" onCheckedChange={(resumeOnRestart) => edit({ resumeOnRestart })} />
          </div>
          <p className="ams-hint">{saveHint(view)}</p>
          {error && <p className="ams-error" role="alert">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="secondary" disabled={saving} onClick={onClose}>取消</Button>
          <Button variant={paused ? 'secondary' : 'default'} disabled={saving} onClick={() => void save(false)}>{action === 'save' && <LoadingSpinner size={12} />}{draftOffer ? '同意并开始' : '保存'}</Button>
          {paused && <Button disabled={saving} onClick={() => void save(true)}>{action === 'resume' && <LoadingSpinner size={12} />}保存并继续</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The files and commits that go into the target, and why they cannot yet. */
function DeliveryFacts({ review }: { review: WorkstreamDeliveryReview }) {
  return (
    <section className="delivery-facts" aria-label="要合入的内容">
      <p><strong>{review.commitCount} 个提交，{review.fileCount} 个文件</strong> · {review.branch} → {review.targetBranch}{review.sources.length > 0 && ` · 来自 ${review.sources.map((name) => `@${name}`).join('、')}`}</p>
      <details>
        <summary>查看提交和文件</summary>
        <ul>
          {review.commits.map((subject, index) => <li key={index}>{subject}</li>)}
          {review.commitCount > review.commits.length && <li>另有 {review.commitCount - review.commits.length} 个提交</li>}
        </ul>
        <ul>
          {review.files.map((file) => <li key={file.path}><code>{file.status} {file.path}</code></li>)}
          {review.fileCount > review.files.length && <li>另有 {review.fileCount - review.files.length} 个文件</li>}
        </ul>
      </details>
      {review.blocked && <p className="ams-error" role="status">{review.blocked}</p>}
    </section>
  );
}

/**
 * The person's one review at the end: the completion claim (when there is an objective) and the merge into
 * the target branch, settled together. Only the person confirms, or sends it back with what is missing.
 */
export function ObjectiveReviewDialog({ workstreamId, view, objective, onAct, onClose, onNotify }: {
  workstreamId: string; view: WorkstreamObjectiveView | null; objective: Objective | null; onAct?: ActOnObjective; onClose: () => void; onNotify?: (message: string) => void;
}) {
  const { review, loading, refresh } = useDeliveryReview(workstreamId);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<'deliver' | 'confirm' | 'reject' | 'update' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const deliverable = review && !review.blocked ? review : null;
  const finish = async (work: () => Promise<string | null>, action: NonNullable<typeof busy>) => {
    setBusy(action);
    setError(null);
    const problem = await work();
    setBusy(null);
    if (!problem) return onClose();
    setError(problem);
    void refresh();
  };
  const settle = (action: 'confirm' | 'reject') => finish(async () => (
    onAct ? onAct(action, action === 'reject' ? note.trim() : undefined) : null
  ), action);
  const deliver = (target: WorkstreamDeliveryReview) => finish(async () => {
    const res = await getWorkstreamTransport().deliver({ workstreamId, headOid: target.headOid, targetOid: target.targetOid });
    if (!res.ok) return res.error;
    onNotify?.(`已合入 ${target.targetBranch}，没有推送。可以在 Workstream 设置里撤销`);
    const problem = objective && onAct ? await onAct('confirm') : null;
    return problem ? `已合入 ${target.targetBranch}，但目标没能标记为达成：${problem}` : null;
  }, 'deliver');
  const askUpdate = () => finish(async () => {
    const res = await getWorkstreamTransport().requestTargetUpdate({ workstreamId });
    if (res.ok) onNotify?.('已让协调者更新整合结果，完成后会再请你审查');
    return res.ok ? null : res.error;
  }, 'update');
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent busy={busy !== null} className="ams-dialog">
        <DialogHeader>
          <DialogTitle>{objective ? '验收' : '审查并合入'}</DialogTitle>
          <DialogDescription>{objective ? '以下证据由协调者提供，AhaStudio 没有验证。' : '检查结果来自 Agent 的报告，AhaStudio 没有验证。'}</DialogDescription>
        </DialogHeader>
        <div className="ams-form">
          {view && objective && <p className="objective-goal">{view.goal}</p>}
          {objective && <CriteriaList objective={objective} />}
          {review && <DeliveryFacts review={review} />}
          {loading && <p className="ams-hint"><LoadingSpinner size={12} /> 正在读取要合入的内容…</p>}
          {!loading && !review && !objective && <p>没有等待合入的内容。</p>}
          {objective && (
            <label className="ams-field">
              <span>还差什么（退回时必填）</span>
              <textarea
                className="aha-ui-input ams-textarea" rows={2} disabled={busy !== null} maxLength={OBJECTIVE_FORM_LIMITS.note} value={note}
                onChange={(event) => { setError(null); setNote(event.target.value); }}
              />
            </label>
          )}
          {objective && <p className="ams-hint">退回后协调者会马上继续，接着用剩下的预算；已经用完的重新计算。</p>}
          {deliverable && <p className="ams-hint">合入只更新本地的 {deliverable.targetBranch}，不会推送。你未提交的修改会保留；和要合入的文件重叠时不会合入。</p>}
          {error && <p className="ams-error" role="alert">{error}</p>}
        </div>
        <DialogFooter>
          {objective && (
            <Button variant="secondary" disabled={busy !== null || !note.trim()} onClick={() => void settle('reject')}>
              {busy === 'reject' && <LoadingSpinner size={12} />}退回继续
            </Button>
          )}
          {review?.needsUpdate && <Button variant="secondary" disabled={busy !== null} onClick={() => void askUpdate()}>{busy === 'update' && <LoadingSpinner size={12} />}让协调者更新</Button>}
          {objective && (
            <Button variant={review ? 'secondary' : 'default'} disabled={busy !== null || loading} onClick={() => void settle('confirm')}>
              {busy === 'confirm' && <LoadingSpinner size={12} />}{review ? '只确认达成' : '确认达成'}
            </Button>
          )}
          {deliverable && (
            <Button disabled={busy !== null} onClick={() => void deliver(deliverable)}>
              {busy === 'deliver' && <LoadingSpinner size={12} />}{objective ? `确认并合入 ${deliverable.targetBranch}` : `合入 ${deliverable.targetBranch}`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
