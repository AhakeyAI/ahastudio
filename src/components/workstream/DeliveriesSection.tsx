import { useState } from 'react';
import { useDeliveryReview } from '../../hooks/useDeliveryReview';
import { useForgeLinks } from '../../hooks/useForgeLinks';
import { linkedPullRequestLook } from '../../lib/forge-model';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { Badge, Button } from '../ui';
import { WebLink } from '../forge/ForgeMarkdown';
import { ObjectiveReviewDialog } from './ObjectiveDialogs';

const when = (iso: string) => new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/** The result waiting to be merged, and what the person already merged; hidden while there is neither. */
export function DeliveriesSection({ workstreamId, locked, onNotify }: { workstreamId: string; locked: boolean; onNotify?: (message: string) => void }) {
  const { review, deliveries, mergedPullRequest, error, refresh } = useDeliveryReview(workstreamId);
  const link = useForgeLinks().links[`workstream:${workstreamId}`];
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const pr = review && link?.pullRequest ? link.pullRequest : null;
  if (!review && !deliveries.length && !mergedPullRequest) return null;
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
      {pr && link && (
        <p className="ws-delivery-pr" title={linkedPullRequestLook(link).title}>
          已关联 <WebLink url={pr.url} className="swarm-link">PR #{pr.number} {pr.title}</WebLink>
          {pr.state === 'merged' ? '，它已合入，但这里还有它没有包含的提交。' : pr.state === 'closed' ? '，它已关闭，没有合入。' : `，在 GitHub 合入 ${pr.baseBranch} 后这里会更新。`}
        </p>
      )}
      {mergedPullRequest && (
        <p className="ws-delivery-pr">
          {when(mergedPullRequest.at)} · 已通过 <WebLink url={mergedPullRequest.url} className="swarm-link">PR #{mergedPullRequest.number}</WebLink> 合入 {mergedPullRequest.targetBranch}。
          本地 {mergedPullRequest.targetBranch} 要先拉取才包含这次改动；整合工作树可以让协调者清理。
        </p>
      )}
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
