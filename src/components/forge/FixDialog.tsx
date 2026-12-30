import { useMemo, useSyncExternalStore } from 'react';
import { useFixDelivery, type FixActions } from '../../hooks/useFixDelivery';
import { useLinkOwners } from '../../hooks/useLinkOwners';
import { agentSessionClient } from '../../lib/agent-session-client';
import { defaultFixTarget, fixTargets, type FixItem, type FixTarget } from '../../lib/fix-model';
import type { ForgePullRequestSummary } from '../../types';
import { RequestDialog } from './RequestDialog';

const GROUPS: readonly { label: string; kinds: readonly FixItem['kind'][] }[] = [
  { label: '失败的检查', kinds: ['check'] },
  { label: '未解决的代码评审', kinds: ['thread'] },
  { label: '评审和评论', kinds: ['review', 'comment'] },
];

/** Asks an agent to fix failed checks and review comments of a pull request. */
export function FixDialog({ pullRequest, items, picked, actions, onClose }: {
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
  const { step, failure, deliver } = useFixDelivery(actions);
  const targets = useMemo(() => fixTargets({ owners, sessions, repo, number, headBranch }), [owners, sessions, repo, number, headBranch]);

  const submit = async (chosen: readonly FixItem[], target: FixTarget) => {
    const forge = window.vibeMeet.forge!;
    const ids = (check: boolean) => chosen.filter(({ kind }) => (kind === 'check') === check).map(({ id }) => id);
    const done = await deliver({
      reading: '正在读取日志和评论…',
      prompt: (coordinator) => forge.fixPrompt({ repo, number, checks: ids(true), comments: ids(false), ...(coordinator ? { coordinator } : {}) }),
      preparing: '正在准备 PR 分支的工作树…',
      checkout: (folders) => forge.openCheckout({ repo, number, folders }),
      // Its fixes are pushed from the pull request's page, which has to know where they are.
      connect: (owner, { free }) => (free ? forge.link({ owner, repo, number }) : null),
      apart: '没有关联到 PR',
    }, target, owners.flatMap((owner) => owner.places));
    if (done) onClose();
  };

  return (
    <RequestDialog
      title="让 Agent 修复" description={`${repo}#${number} ${pullRequest.title}`} groups={GROUPS} items={items} picked={picked}
      targets={targets} preferred={defaultFixTarget(targets)} ready={ready} step={step} failure={failure}
      canSubmit={(count) => count > 0} submitLabel={(count) => `填入 ${count} 条`} onSubmit={(chosen, target) => void submit(chosen, target)} onClose={onClose}
    />
  );
}
