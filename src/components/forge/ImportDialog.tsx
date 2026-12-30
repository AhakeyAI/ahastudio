import { ListPlus } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import type { FixActions } from '../../hooks/useFixDelivery';
import { useLinkOwners } from '../../hooks/useLinkOwners';
import { agentSessionClient } from '../../lib/agent-session-client';
import { refKey } from '../../lib/code-review-model';
import { composerTargets } from '../../lib/composer-targets';
import { importedTasksDraft, sessionOf } from '../../lib/fix-model';
import { failureText } from '../../lib/forge-model';
import { toast } from '../../lib/toast';
import type { ForgeFailure, ForgeImportResult, ForgeIssueRef } from '../../types';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, LoadingSpinner, Select } from '../ui';

/** Files issues as tasks of a Workstream. Nothing starts until the person asks its coordinator. */
export function ImportDialog({ issues, actions, onClose }: {
  issues: readonly (ForgeIssueRef & { title: string })[];
  actions: FixActions;
  /** `done`: at least one is a task now. */
  onClose: (done: boolean) => void;
}) {
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getOverview);
  // The host looks up two repositories at once; they only decide which Workstream is offered first.
  const { owners, ready } = useLinkOwners([...new Set(issues.map(({ repo }) => repo))].slice(0, 2));
  const workstreams = owners.filter(({ owner }) => owner.startsWith('workstream:'));
  const [choice, setChoice] = useState<string | null>(null);
  const target = workstreams.find(({ owner }) => owner === choice) ?? workstreams.find(({ places }) => places.length > 0) ?? workstreams[0];
  const [results, setResults] = useState<ReadonlyMap<string, ForgeImportResult>>(new Map());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ForgeFailure | null>(null);

  const taskOf = (issue: ForgeIssueRef) => {
    const result = results.get(refKey(issue));
    return result && result.status !== 'failed' ? result.taskId : null;
  };
  const left = issues.filter((issue) => !taskOf(issue));
  const taskIds = issues.flatMap((issue) => taskOf(issue) ?? []);
  const done = taskIds.length > 0;
  const coordinator = target ? sessionOf(target.owner, sessions) : null;

  const run = async () => {
    setBusy(true);
    setFailure(null);
    const reply = await window.vibeMeet.forge?.importIssues({ workstreamId: target.owner.slice('workstream:'.length), issues: left.map(({ repo, number }) => ({ repo, number })) }).catch(() => null);
    setBusy(false);
    if (!reply?.ok) return setFailure(reply?.failure ?? { code: 'bad_response', message: '没有导入，请重试' });
    setResults((last) => new Map([...last, ...reply.value.map((result): [string, ForgeImportResult] => [refKey(result), result])]));
  };
  const hand = () => {
    composerTargets.deliver(coordinator!.id, importedTasksDraft(taskIds));
    onClose(true);
    actions.open(target.owner);
    toast.success('已填入协调者的输入框，检查后发送');
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(done); }}>
      <DialogContent size="lg" className="fixd" busy={busy}>
        <DialogHeader>
          <DialogTitle>导入为任务</DialogTitle>
          <DialogDescription>每个 Issue 建一个任务，已导入过的不会重复创建。</DialogDescription>
        </DialogHeader>
        <ul className="fixd-items fixd-results">
          {issues.map((issue) => (
            <li key={refKey(issue)}>
              <span><strong>{issue.title}</strong><small>{issue.repo}#{issue.number}</small></span>
              <Result result={results.get(refKey(issue))} />
            </li>
          ))}
        </ul>
        {ready && !target ? <p className="fixd-warning">还没有 Workstream，请先新建一个再导入。</p> : (
          <div className="fixd-target">
            <span>导入到</span>
            <Select
              aria-label="导入到" value={ready && target ? target.owner : ''} placeholder="正在查找 Workstream…" disabled={busy || !ready || done} onValueChange={setChoice}
              options={workstreams.map(({ owner, title, places }) => ({ value: owner, label: <span className="fixd-choice"><span>{title}</span>{places.length > 0 && <small>包含这个仓库</small>}</span> }))}
            />
          </div>
        )}
        {failure && <p className="fixd-error" role="alert">{failureText(failure)}</p>}
        <DialogFooter>
          <span className="fixd-note">{busy ? <><LoadingSpinner size={12} /> 正在导入…</> : done ? '任务已建好，由你告诉协调者何时开始' : '只创建任务，不会自动开始'}</span>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onClose(done)}>{done ? '完成' : '取消'}</Button>
          {left.length > 0 && <Button variant={done ? 'outline' : undefined} size="sm" disabled={busy || !ready || !target} onClick={() => void run()}><ListPlus size={13} aria-hidden="true" />{results.size ? '重试' : '导入'} {left.length} 个</Button>}
          {done && <Button size="sm" disabled={busy || !coordinator} title={coordinator ? undefined : '协调者现在不能接收消息'} onClick={hand}>交给协调者…</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Result({ result }: { result: ForgeImportResult | undefined }) {
  if (!result) return null;
  if (result.status === 'failed') return <span className="fixd-result" data-tone="danger" role="alert">失败：{result.message}</span>;
  return <span className="fixd-result" data-tone={result.note ? 'warning' : 'success'}>{result.taskId} {result.status === 'created' ? '已创建' : '之前已导入'}{result.note && `，${result.note}`}</span>;
}
