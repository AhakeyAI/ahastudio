import type { GraphqlError, PullRequestNode } from './github-adapter.js';
import {
  GITHUB_HOST,
  type ForgeActivity, type ForgeCheck, type ForgeComment, type ForgeFileChange, type ForgePullRequestDetail,
  type ForgePullRequestItem, type ForgePullRequestList, type ForgePullRequestQuery, type ForgeRelation, type ForgeReviewer, type ForgeReviewSection,
} from './forge-types.js';

export const FILES_PER_PAGE = 100;
const PAGE = 30;

const SECTION_QUERY: Record<ForgeReviewSection, string> = {
  mine: 'author:@me',
  requested: 'user-review-requested:@me',
  team: 'review-requested:@me -user-review-requested:@me',
};

/** One aliased search per section, so opening the page costs a single request. */
export function listQuery({ sections, text, state, cursor }: ForgePullRequestQuery): { query: string; variables: Record<string, string | null> } {
  const filter = state === 'open' ? 'is:open' : 'is:closed';
  const variables: Record<string, string | null> = { cursor: cursor ?? null };
  for (const section of sections) {
    variables[section] = `is:pr ${filter} archived:false ${SECTION_QUERY[section]} sort:updated-desc ${text.replace(/\s+/g, ' ').trim()}`.trim();
  }
  return {
    variables,
    query: `query($cursor: String, ${sections.map(section => `$${section}: String!`).join(', ')}) {
      ${sections.map(section => `${section}: search(type: ISSUE, first: ${PAGE}, after: $cursor, query: $${section}) { ...Page }`).join('\n')}
    }
    fragment Page on SearchResultItemConnection {
      issueCount pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest {
        number title url state isDraft createdAt updatedAt author { login } repository { nameWithOwner }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      } }
    }`,
  };
}

export interface Actor { login: string }
interface ListNode {
  number?: number; title: string; url: string; state: PullRequestNode['state']; isDraft: boolean; createdAt: string; updatedAt: string;
  author: Actor | null; repository: { nameWithOwner: string };
  commits: { nodes: ({ commit: { statusCheckRollup: { state: string } | null } | null } | null)[] } | null;
}
export interface ListPage { issueCount: number; pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (ListNode | null)[] }

export function toList(page: ListPage | null | undefined): ForgePullRequestList {
  return {
    total: page?.issueCount ?? 0,
    cursor: page?.pageInfo.hasNextPage ? page.pageInfo.endCursor : null,
    items: (page?.nodes ?? []).flatMap((node): ForgePullRequestItem[] => (node?.number ? [{
      repo: { host: GITHUB_HOST, path: node.repository.nameWithOwner },
      number: node.number,
      title: node.title,
      url: node.url,
      author: loginOf(node.author),
      state: stateOf(node.state),
      draft: node.isDraft,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
      checks: checksState(node.commits?.nodes[0]?.commit?.statusCheckRollup?.state),
    }] : [])),
  };
}

export const COMMENT = 'id body createdAt url viewerDidAuthor authorAssociation author { login }';

export const DETAIL = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      title url state isDraft headRefOid baseRefName reviewDecision
      body createdAt updatedAt additions deletions changedFiles mergeable headRefName
      author { login } headRepository { nameWithOwner }
      labels(first: 50) { nodes { name color } }
      reviewRequests(first: 50) { nodes { requestedReviewer { ... on User { login } ... on Team { name } ... on Bot { login } ... on Mannequin { login } } } }
      latestReviews(first: 50) { nodes { state author { login } } }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { id isResolved isOutdated path line comments(first: 50) { totalCount nodes { ${COMMENT} } } }
      }
      commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) {
        totalCount
        checkRunCountsByState { state count }
        statusContextCountsByState { state count }
        nodes {
          __typename
          ... on CheckRun { databaseId name status conclusion detailsUrl checkSuite { workflowRun { workflow { name } } } }
          ... on StatusContext { context state targetUrl }
        }
      } } } } }
      timelineItems(last: 100, itemTypes: [
        ISSUE_COMMENT, PULL_REQUEST_REVIEW, PULL_REQUEST_COMMIT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT,
        READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, HEAD_REF_FORCE_PUSHED_EVENT
      ]) {
        pageInfo { hasPreviousPage }
        nodes {
          __typename
          ... on IssueComment { ${COMMENT} }
          ... on PullRequestReview { ${COMMENT} reviewState: state }
          ... on PullRequestCommit { id commit { oid messageHeadline committedDate author { name user { login } } } }
          ... on MergedEvent { id createdAt actor { login } }
          ... on ClosedEvent { id createdAt actor { login } }
          ... on ReopenedEvent { id createdAt actor { login } }
          ... on ReadyForReviewEvent { id createdAt actor { login } }
          ... on ConvertToDraftEvent { id createdAt actor { login } }
          ... on HeadRefForcePushedEvent { id createdAt actor { login } }
        }
      }
    }
  }
}`;

export interface CommentNode {
  id: string; body: string; createdAt: string; url: string; author: Actor | null; viewerDidAuthor?: boolean; authorAssociation?: string;
}
export interface CheckNode {
  __typename: string;
  databaseId?: number;
  name?: string; status?: string; conclusion?: string | null; detailsUrl?: string | null;
  checkSuite?: { workflowRun: { workflow: { name: string } } | null } | null;
  context?: string; state?: string; targetUrl?: string | null;
}
interface TimelineNode extends Partial<CommentNode> {
  __typename: string;
  id: string;
  reviewState?: string;
  actor?: Actor | null;
  commit?: { oid: string; messageHeadline: string; committedDate: string; author: { name: string | null; user: Actor | null } | null };
}
export interface Nodes<T> { nodes: (T | null)[] }
export interface DetailNode extends Omit<PullRequestNode, 'reviewThreads'> {
  body: string; createdAt: string; updatedAt: string; additions: number; deletions: number; changedFiles: number;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'; headRefName: string;
  author: Actor | null; headRepository: { nameWithOwner: string } | null;
  labels: Nodes<{ name: string; color: string }> | null;
  reviewRequests: Nodes<{ requestedReviewer: { login?: string; name?: string } | null }> | null;
  latestReviews: Nodes<{ state: string; author: Actor | null }> | null;
  reviewThreads: (Nodes<{
    id: string; isResolved: boolean; isOutdated: boolean; path: string; line: number | null;
    comments: Nodes<CommentNode> & { totalCount: number };
  }> & { pageInfo: { hasNextPage: boolean } }) | null;
  commits: PullRequestNode['commits'];
  timelineItems: (Nodes<TimelineNode> & { pageInfo: { hasPreviousPage: boolean } }) | null;
}

type DetailExtras = Omit<ForgePullRequestDetail, 'summary'>;

/** Everything the page shows beyond the summary the Git changes panel already uses. */
export function toDetail(pr: DetailNode, errors: readonly GraphqlError[]): DetailExtras {
  const threads = present(pr.reviewThreads);
  const contexts = pr.commits?.nodes[0]?.commit?.statusCheckRollup?.contexts;
  const checkRuns = present(contexts).map(toCheck);
  const requested = present(pr.reviewRequests).map(({ requestedReviewer }): ForgeReviewer => (
    { name: requestedReviewer?.login ?? requestedReviewer?.name ?? '无权查看的审查者', state: 'requested' }));
  // Someone asked again after a review is waiting, whatever they said before.
  const reviewed = present(pr.latestReviews).flatMap((review): ForgeReviewer[] => {
    const state = REVIEW_STATE[review.state];
    const name = loginOf(review.author);
    return state && !requested.some(reviewer => reviewer.name === name) ? [{ name, state }] : [];
  });
  const activity: ForgeActivity[] = [
    { kind: 'event', id: 'opened', event: 'opened', author: loginOf(pr.author), at: pr.createdAt },
    ...present(pr.timelineItems).flatMap(toActivity),
    ...threads.flatMap((thread): ForgeActivity[] => {
      const comments = present(thread.comments).map(toComment);
      return comments.length ? [{
        kind: 'thread', id: thread.id, at: comments[0].at, path: thread.path, line: thread.line,
        resolved: thread.isResolved, outdated: thread.isOutdated, comments, omitted: thread.comments.totalCount - comments.length,
      }] : [];
    }),
  ];
  return {
    body: pr.body,
    author: loginOf(pr.author),
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    conflicting: pr.state === 'OPEN' && pr.mergeable === 'CONFLICTING',
    labels: present(pr.labels).map(({ name, color }) => ({ name, color: /^[0-9a-f]{6}$/i.test(color) ? `#${color}` : null })),
    reviewers: [...requested, ...reviewed],
    checkRuns,
    checkRunsOmitted: Math.max(0, (contexts?.totalCount ?? 0) - checkRuns.length),
    activity: activity.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    activityIncomplete: Boolean(pr.timelineItems?.pageInfo.hasPreviousPage || pr.reviewThreads?.pageInfo.hasNextPage)
      || errors.some(error => error.path?.includes('timelineItems') || error.path?.includes('reviewThreads')),
  };
}

const REVIEW_STATE: Record<string, Exclude<ForgeReviewer['state'], 'requested'> | undefined> = {
  APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested', COMMENTED: 'commented', DISMISSED: 'dismissed',
};
const EVENTS = {
  MergedEvent: 'merged', ClosedEvent: 'closed', ReopenedEvent: 'reopened', ReadyForReviewEvent: 'ready',
  ConvertToDraftEvent: 'drafted', HeadRefForcePushedEvent: 'force_pushed',
} as const;

function toActivity(node: TimelineNode): ForgeActivity[] {
  if (node.__typename === 'IssueComment') return [{ kind: 'comment', ...toComment(node as CommentNode) }];
  if (node.__typename === 'PullRequestReview') {
    const state = REVIEW_STATE[node.reviewState ?? ''];
    // A pending review is the person's own unsent draft; a comment-only one without text is just its threads.
    if (!state || (state === 'commented' && !node.body?.trim())) return [];
    return [{ kind: 'review', state, ...toComment(node as CommentNode) }];
  }
  if (node.__typename === 'PullRequestCommit' && node.commit) {
    const { oid, messageHeadline, committedDate, author } = node.commit;
    return [{ kind: 'commit', id: node.id, oid, title: messageHeadline, author: author?.user?.login ?? author?.name ?? 'ghost', at: committedDate }];
  }
  const event = EVENTS[node.__typename as keyof typeof EVENTS];
  return event && node.createdAt ? [{ kind: 'event', id: node.id, event, author: loginOf(node.actor), at: node.createdAt }] : [];
}

export function toComment(node: CommentNode): ForgeComment {
  return { id: node.id, author: loginOf(node.author), relation: relationOf(node), body: node.body, at: node.createdAt, url: node.url };
}

/** Someone who contributed before, or a bot, still cannot write to the repository. */
function relationOf({ viewerDidAuthor, authorAssociation = '' }: Partial<CommentNode>): ForgeRelation {
  if (viewerDidAuthor) return 'self';
  return ({ OWNER: 'owner', MEMBER: 'member', COLLABORATOR: 'collaborator' } as Record<string, ForgeRelation>)[authorAssociation] ?? 'outside';
}

/** The names of the checks that failed; a cancelled one usually only made room for a newer run. */
export const failedNames = (nodes: Partial<Nodes<CheckNode>> | null | undefined): string[] =>
  present(nodes).map(toCheck).filter(check => check.state === 'failed').map(check => check.name);

function toCheck(node: CheckNode): ForgeCheck {
  if (node.__typename === 'StatusContext') return { id: `status:${node.context ?? ''}`, name: node.context ?? '', group: null, state: checkState(node.state), url: webUrl(node.targetUrl) };
  return {
    id: `run:${node.databaseId ?? node.name ?? ''}`,
    name: node.name ?? '',
    group: node.checkSuite?.workflowRun?.workflow.name ?? null,
    state: node.status === 'COMPLETED' ? checkState(node.conclusion) : 'pending',
    url: webUrl(node.detailsUrl),
  };
}

function checkState(state: string | null | undefined): ForgeCheck['state'] {
  if (state === 'SUCCESS') return 'passed';
  if (state === 'SKIPPED' || state === 'NEUTRAL') return 'skipped';
  if (state === 'CANCELLED') return 'cancelled';
  if (['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(state ?? '')) return 'failed';
  return 'pending';
}

function checksState(state: string | undefined): ForgePullRequestItem['checks'] {
  if (!state) return 'none';
  return state === 'SUCCESS' ? 'passing' : state === 'FAILURE' || state === 'ERROR' ? 'failing' : 'pending';
}

export function stateOf(state: PullRequestNode['state']): 'open' | 'closed' | 'merged' {
  return state === 'MERGED' ? 'merged' : state === 'CLOSED' ? 'closed' : 'open';
}

/** Check links come from whichever service reported the check, so anything but a web page is dropped. */
function webUrl(url: string | null | undefined): string | null {
  return url && /^https?:\/\//i.test(url) ? url : null;
}

export const loginOf = (actor: Actor | null | undefined): string => actor?.login ?? 'ghost';
export const present = <T>(connection: Partial<Nodes<T>> | null | undefined): T[] => (connection?.nodes ?? []).flatMap(node => (node === null ? [] : [node]));

export interface FileRow {
  filename: string; previous_filename?: string; status: string; additions: number; deletions: number; patch?: string;
}

export function toFile(row: FileRow): ForgeFileChange {
  const status = row.status === 'added' || row.status === 'removed' || row.status === 'renamed' ? row.status : 'modified';
  return {
    path: row.filename,
    previousPath: row.previous_filename ?? null,
    status,
    additions: row.additions,
    deletions: row.deletions,
    // GitHub leaves the patch out for binary and very large files.
    patch: row.patch ?? null,
  };
}
