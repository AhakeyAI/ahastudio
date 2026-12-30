import { TriangleAlert, Wrench } from 'lucide-react';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { useFixDelivery, type FixActions } from '../../hooks/useFixDelivery';
import { useLinkOwners } from '../../hooks/useLinkOwners';
import { agentSessionClient } from '../../lib/agent-session-client';
import { defaultFixTarget, fixTargets, RELATION_LABELS, type FixItem } from '../../lib/fix-model';
import { failureText } from '../../lib/forge-model';
import type { ForgePullRequestSummary } from '../../types';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, LoadingSpinner, Select } from '../ui';

const GROUPS: readonly { label: string; kinds: readonly FixItem['kind'][] }[] = [
  { label: '失败的检查', kinds: ['check'] },
  { label: '未解决的代码评审', kinds: ['thread'] },
  { label: '评审和评论', kinds: ['review', 'comment'] },
];

/** Picks what an agent should fix and who gets it. The request lands in a composer; the person sends it. */
export function FixDialog({ pullRequest, items, picked: initial, actions, onClose }: {
  pullRequest: ForgePullRequestSummary;
  items: readonly FixItem[];
  picked: readonly string[];
  actions: FixActions;
  onClose: () => void;
}) {
  const repo = pullRequest.repo.path;
  const { number, headBranch } = pullRequest;
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getOverview);
  const { owners, ready } = useLinkOwners([repo, pullRequest.headRepo]);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(initial));
  const [choice, setChoice] = useState<string | null>(null);
  const { step, failure, deliver } = useFixDelivery(actions);

  const targets = useMemo(() => fixTargets({ owners, sessions, repo, number, headBranch }), [owners, sessions, repo, number, headBranch]);
  const target = targets.find(({ key }) => key === choice) ?? targets.find(({ key }) => key === defaultFixTarget(targets))!;
  const chosen = items.filter(({ id }) => picked.has(id));
  const toggle = (id: string) => setPicked((last) => {
    const next = new Set(last);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const submit = async () => {
    const ids = (check: boolean) => chosen.filter(({ kind }) => (kind === 'check') === check).map(({ id }) => id);
    const places = owners.flatMap((owner) => owner.places);
    if (await deliver({ repo, number, checks: ids(true), comments: ids(false) }, target, places)) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size="lg" className="fixd" busy={step !== null}>
        <DialogHeader>
          <DialogTitle>让 Agent 修复</DialogTitle>
          <DialogDescription>{repo}#{number} {pullRequest.title}</DialogDescription>
        </DialogHeader>
        <div className="fixd-items">
          {GROUPS.map(({ label, kinds }) => {
            const rows = items.filter(({ kind }) => kinds.includes(kind));
            const all = rows.every(({ id }) => picked.has(id));
            return rows.length > 0 && (
              <fieldset key={label} disabled={step !== null}>
                <legend>{label}</legend>
                {rows.length > 1 && (
                  <button
                    type="button" className="fixd-all"
                    onClick={() => setPicked((last) => new Set(all ? [...last].filter((id) => !rows.some((row) => row.id === id)) : [...last, ...rows.map(({ id }) => id)]))}
                  >
                    {all ? '取消全选' : '全选'}
                  </button>
                )}
                {rows.map((row) => (
                  <label key={row.id} className="fixd-item">
                    <input type="checkbox" checked={picked.has(row.id)} onChange={() => toggle(row.id)} />
                    <span>
                      <span className="fixd-item-head">
                        <strong>{row.title}</strong>
                        {row.author && <small data-outside={row.relation === 'outside' || undefined}>{row.author}{row.relation && row.relation !== 'self' ? ` · ${RELATION_LABELS[row.relation]}` : ''}</small>}
                      </span>
                      {row.excerpt && <span className="fixd-excerpt">{row.excerpt}</span>}
                    </span>
                  </label>
                ))}
              </fieldset>
            );
          })}
        </div>
        <div className="fixd-target">
          <span id="fixd-target">交给</span>
          <Select
            aria-label="交给" value={ready ? target.key : ''} placeholder="正在查找对话…" disabled={step !== null || !ready} onValueChange={setChoice}
            options={targets.map(({ key, label, hint }) => ({ value: key, label: <span className="fixd-choice"><span>{label}</span><small>{hint}</small></span> }))}
          />
          {ready && target.warning && <p className="fixd-warning" role="status"><TriangleAlert size={13} aria-hidden="true" />{target.warning}</p>}
        </div>
        {failure && <p className="fixd-error" role="alert">{failureText(failure)}</p>}
        <DialogFooter>
          <span className="fixd-note">{step ? <><LoadingSpinner size={12} /> {step}</> : '只填入输入框，由你检查后发送'}</span>
          <Button variant="outline" size="sm" disabled={step !== null} onClick={onClose}>取消</Button>
          <Button size="sm" disabled={step !== null || !ready || !chosen.length} onClick={() => void submit()}>
            <Wrench size={13} aria-hidden="true" />填入 {chosen.length} 条
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
