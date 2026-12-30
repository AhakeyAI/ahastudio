import { ExternalLink, GitPullRequest, Unlink } from 'lucide-react';
import type { ComponentType, ReactNode } from 'react';
import { useForgeLinks } from '../../hooks/useForgeLinks';
import { failureText, linkedPullRequestLook } from '../../lib/forge-model';
import { toast } from '../../lib/toast';
import type { ForgeLinkedPullRequest, ForgeLinkOwner } from '../../types';
import { openWebPage } from './ForgeMarkdown';

/** The pull request of a conversation, inside its sidebar row. */
export function PullRequestChip({ link }: { link: ForgeLinkedPullRequest }) {
  const { tone, title } = linkedPullRequestLook(link);
  return (
    <span className="forge-chip tnum" data-tone={tone} title={title} aria-label={title.replaceAll('\n', '，')}>
      <GitPullRequest size={11} aria-hidden="true" />#{link.number}
    </span>
  );
}

/** The group of a row's menu about its pull request; nothing while it has none. */
export function PullRequestMenuItems({ owner, Item, Separator }: {
  owner: ForgeLinkOwner;
  Item: ComponentType<{ onSelect?: (event: Event) => void; children?: ReactNode }>;
  Separator: ComponentType<object>;
}) {
  const link = useForgeLinks().links[owner];
  if (!link) return null;
  return (
    <>
      <Separator />
      {link.pullRequest && (
        <Item onSelect={() => openWebPage(link.pullRequest?.url)}>
          <ExternalLink size={14} aria-hidden="true" />
          在 GitHub 打开 PR #{link.number}
        </Item>
      )}
      <Item onSelect={() => void unlinkPullRequest(owner, link.number)}>
        <Unlink size={14} aria-hidden="true" />
        取消关联 PR #{link.number}
      </Item>
    </>
  );
}

/** Both only follow a click by the person. The new state arrives with the next push from the host. */
export async function linkPullRequest(owner: ForgeLinkOwner, repo: string, number: number): Promise<void> {
  report(await window.vibeMeet.forge?.link({ owner, repo, number }).catch(() => null), `已关联 PR #${number}`);
}

export async function unlinkPullRequest(owner: ForgeLinkOwner, number: number): Promise<void> {
  report(await window.vibeMeet.forge?.unlink({ owner }).catch(() => null), `已取消关联 PR #${number}`);
}

function report(reply: Awaited<ReturnType<NonNullable<typeof window.vibeMeet.forge>['link']>> | null | undefined, done: string) {
  if (reply?.ok) toast.success(done);
  else toast.error(reply ? failureText(reply.failure) : '操作没有完成，请重试');
}
