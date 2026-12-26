import { useState } from 'react';
import { useDeliveryReview } from '../../hooks/useDeliveryReview';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { Badge, Button } from '../ui';
import { ObjectiveReviewDialog } from './ObjectiveDialogs';

const when = (iso: string) => new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/** The result waiting to be merged, and what the person already merged; hidden while there is neither. */
export function DeliveriesSection({ workstreamId, locked, onNotify }: { workstreamId: string; locked: boolean; onNotify?: (message: string) => void }) {
  const { review, deliveries, error, refresh } = useDeliveryReview(workstreamId);
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (!review && !deliveries.length) return null;
  const undo = async (deliveryId: string, target: string) => {
    setBusy(true);
    const res = await getWorkstreamTransport().undoDelivery({ workstreamId, deliveryId });
    setBusy(false);
    setProblem(res.ok ? null : res.error);
    if (res.ok) onNotify?.(`已撤销，${target} 回到合入前的版本`);
    void refresh();
  };
  return (
    <section className="ams-section" aria-label="合入">
      <div className="ams-section-head">
        <h3>合入</h3>
        {review && <Button size="sm" disabled={locked} onClick={() => setReviewing(true)}>审查并合入</Button>}
      </div>
      {review && <p>{review.commitCount} 个提交、{review.fileCount} 个文件等待合入 {review.targetBranch}。</p>}
      {(problem || error) && <p className="ams-error" role="alert">{problem ?? error}</p>}
      {deliveries.length > 0 && (
        <ul className="ws-trusted-commands">
          {deliveries.map((one, index) => (
            <li key={one.id}>
              <span className="tnum">{when(one.at)} · {one.commits} 个提交合入 {one.targetBranch}</span>
              {one.undoneAt ? <Badge tone="neutral">已撤销</Badge> : index === 0 && (
                <Button variant="ghost" size="sm" disabled={locked || busy} title="没有推送、之后也没有新提交时可以撤销；你未提交的修改会保留" onClick={() => void undo(one.id, one.targetBranch)}>撤销合入</Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {reviewing && <ObjectiveReviewDialog workstreamId={workstreamId} view={null} objective={null} onClose={() => setReviewing(false)} onNotify={onNotify} />}
    </section>
  );
}
