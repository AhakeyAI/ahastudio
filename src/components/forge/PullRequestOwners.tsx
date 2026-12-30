import { ArrowUpFromLine, Link2, MessageSquareText, Unlink, Waypoints } from 'lucide-react';
import { Fragment, useState, useSyncExternalStore } from 'react';
import { useLinkOwners } from '../../hooks/useLinkOwners';
import { usePushState } from '../../hooks/usePushState';
import { agentSessionClient } from '../../lib/agent-session-client';
import { pushStateText } from '../../lib/fix-model';
import { splitLinkOwners, type LinkOwner } from '../../lib/link-owners-model';
import type { ForgeLinkOwner, ForgePullRequestSummary } from '../../types';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../ui';
import { linkPullRequest, unlinkPullRequest } from './LinkedPullRequest';

/** The conversations and Workstreams of a pull request: go there, take one away, add another. */
export function PullRequestOwners({ pullRequest, onOpen, onPushed }: {
  pullRequest: ForgePullRequestSummary;
  onOpen: (owner: ForgeLinkOwner) => void;
  /** Local commits went to its branch. */
  onPushed: () => void;
}) {
  const { number } = pullRequest;
  const repo = pullRequest.repo.path;
  const { linked, here, elsewhere } = splitLinkOwners(useLinkOwners([repo, pullRequest.headRepo]).owners, repo, number);
  const [busy, setBusy] = useState(false);
  const run = async (work: Promise<void>) => {
    setBusy(true);
    await work;
    setBusy(false);
  };
  const choice = (entry: LinkOwner) => (
    <DropdownMenuItem key={entry.owner} onSelect={() => void run(linkPullRequest(entry.owner, repo, number))}>
      <OwnerIcon owner={entry.owner} />
      <span className="crv-owner-choice">
        <span>{entry.title}</span>
        <small>{[ownerPlace(entry), entry.link && `已关联 #${entry.link.number}，会改为这个 PR`].filter(Boolean).join(' · ')}</small>
      </span>
    </DropdownMenuItem>
  );
  return (
    <div className="crv-owners">
      {linked.map((entry) => (
        <Fragment key={entry.owner}>
        <p>
          <button type="button" className="crv-owner" title={`打开${ownerKind(entry.owner)}「${entry.title}」\n${ownerPlace(entry)}`} onClick={() => onOpen(entry.owner)}>
            <OwnerIcon owner={entry.owner} /><span className="crv-fact-name">{entry.title}</span>
            {!entry.link?.explicit && <small className="crv-muted">按分支</small>}
          </button>
          <button
            type="button" className="crv-icon-btn" disabled={busy} title="取消关联" aria-label={`取消关联「${entry.title}」`}
            onClick={() => void run(unlinkPullRequest(entry.owner, number))}
          >
            <Unlink size={13} />
          </button>
        </p>
        <LocalFixes owner={entry.owner} pullRequest={pullRequest} onPushed={onPushed} />
        </Fragment>
      ))}
      {here.length + elsewhere.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="crv-link crv-owner-add" disabled={busy}><Link2 size={13} aria-hidden="true" />关联到…</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {here.length > 0 && <DropdownMenuLabel>在这个仓库中工作</DropdownMenuLabel>}
            {here.map(choice)}
            {here.length > 0 && elsewhere.length > 0 && <DropdownMenuSeparator />}
            {elsewhere.length > 0 && <DropdownMenuLabel>其他</DropdownMenuLabel>}
            {elsewhere.map(choice)}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : !linked.length && <p className="crv-muted">还没有可以关联的对话</p>}
    </div>
  );
}

/** What this conversation or Workstream committed and the pull request does not have yet. */
function LocalFixes({ owner, pullRequest, onPushed }: { owner: ForgeLinkOwner; pullRequest: ForgePullRequestSummary; onPushed: () => void }) {
  const id = owner.slice(owner.indexOf(':') + 1);
  const working = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getOverview).filter((session) => session.id === id || session.workstreamId === id).map(({ status }) => status).join();
  const { state, pushing, push } = usePushState(owner, pullRequest, working, onPushed);
  const text = state && pushStateText(state);
  if (!text) return null;
  return (
    <div className="crv-local" data-kind={state.kind}>
      <span>{text}</span>
      {state.kind === 'ready' && (
        <button type="button" className="crv-link" disabled={pushing} title={`把本地提交推送到 ${pullRequest.headBranch}`} onClick={() => void push()}>
          <ArrowUpFromLine size={12} aria-hidden="true" />{pushing ? '正在推送…' : '推送修复'}
        </button>
      )}
    </div>
  );
}

function OwnerIcon({ owner }: { owner: ForgeLinkOwner }) {
  const Icon = owner.startsWith('workstream:') ? Waypoints : MessageSquareText;
  return <Icon size={14} aria-hidden="true" />;
}

const ownerKind = (owner: ForgeLinkOwner) => (owner.startsWith('workstream:') ? ' Workstream ' : '对话');

function ownerPlace({ owner, folder, places }: LinkOwner): string {
  if (owner.startsWith('workstream:')) return 'Workstream';
  const branch = places[0]?.branch;
  return branch ? `${folder} · ${branch}` : folder;
}
