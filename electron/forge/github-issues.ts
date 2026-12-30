// Issues over GraphQL. `is:issue` and the `Issue` type keep pull requests out, which GitHub's REST lists mix in.

import type { GraphqlError } from './github-adapter.js';
import { COMMENT, loginOf, present, toComment, type Actor, type CommentNode, type Nodes } from './github-reviews.js';
import type { ForgeIssueDetail, ForgeIssueItem, ForgeIssueList, ForgeIssueQuery, ForgeIssueSection } from './forge-types.js';

const PAGE = 30;
const ITEM = `number title url state stateReason createdAt updatedAt author { login } repository { nameWithOwner }
  labels(first: 20) { nodes { name color } }`;

export function issuesQuery({ sections, text, state, cursor, repos }: ForgeIssueQuery): { query: string; variables: Record<string, string | null> } {
  const filter: Record<ForgeIssueSection, string> = {
    assigned: 'assignee:@me',
    mine: 'author:@me',
    // Several `repo:` words mean any of them.
    repos: repos.map(repo => `repo:${repo}`).join(' '),
  };
  const words = text.replace(/\s+/g, ' ').trim();
  return {
    variables: {
      cursor: cursor ?? null,
      ...Object.fromEntries(sections.map(section => [section, `is:issue is:${state} archived:false ${filter[section]} sort:updated-desc ${words}`.trim()])),
    },
    query: `query($cursor: String, ${sections.map(section => `$${section}: String!`).join(', ')}) {
      ${sections.map(section => `${section}: search(type: ISSUE, first: ${PAGE}, after: $cursor, query: $${section}) { ...Page }`).join('\n')}
    }
    fragment Page on SearchResultItemConnection {
      issueCount pageInfo { hasNextPage endCursor }
      nodes { ... on Issue { ${ITEM} comments { totalCount } } }
    }`,
  };
}

export const ISSUE = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    issue(number: $number) {
      ${ITEM} body viewerDidAuthor authorAssociation
      comments(last: 100) { totalCount nodes { ${COMMENT} } }
      assignees(first: 20) { nodes { login } }
      closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { number title state repository { nameWithOwner } } }
    }
  }
}`;

interface IssueNode {
  number?: number; title: string; url: string; state: 'OPEN' | 'CLOSED'; stateReason: string | null; createdAt: string; updatedAt: string;
  author: Actor | null; repository: { nameWithOwner: string }; comments: { totalCount: number };
  labels: Nodes<{ name: string; color: string }> | null;
}
export interface IssuePage { issueCount: number; pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (IssueNode | null)[] }
export interface IssueDetailNode extends IssueNode {
  number: number; body: string; viewerDidAuthor?: boolean; authorAssociation?: string;
  comments: { totalCount: number } & Nodes<CommentNode>;
  assignees: Nodes<Actor> | null;
  closedByPullRequestsReferences: Nodes<{ number: number; title: string; state: 'OPEN' | 'CLOSED' | 'MERGED'; repository: { nameWithOwner: string } }> | null;
}

export function toIssues(page: IssuePage | null | undefined): ForgeIssueList {
  return {
    total: page?.issueCount ?? 0,
    cursor: page?.pageInfo.hasNextPage ? page.pageInfo.endCursor : null,
    // Anything that is no issue comes back without these fields.
    items: (page?.nodes ?? []).flatMap(node => (node?.number ? [toItem(node, node.number)] : [])),
  };
}

export function toIssue(node: IssueDetailNode, defaultBranch: string | null): ForgeIssueDetail {
  const discussion = present(node.comments).map(toComment);
  const { relation } = toComment({ ...node, id: '' });
  return {
    ...toItem(node, node.number), body: node.body, relation, defaultBranch, discussion,
    omitted: Math.max(0, node.comments.totalCount - discussion.length),
    assignees: present(node.assignees).map(loginOf),
    pullRequests: present(node.closedByPullRequestsReferences).map(({ number, title, state, repository }) =>
      ({ repo: repository.nameWithOwner, number, title, state: state === 'MERGED' ? 'merged' : state === 'CLOSED' ? 'closed' : 'open' })),
  };
}

function toItem(node: IssueNode, number: number): ForgeIssueItem {
  return {
    repo: node.repository.nameWithOwner, number, title: node.title, url: node.url, author: loginOf(node.author),
    // Closed as a duplicate is not done either.
    state: node.state === 'OPEN' ? 'open' : !node.stateReason || node.stateReason === 'COMPLETED' ? 'completed' : 'not_planned',
    createdAt: node.createdAt, updatedAt: node.updatedAt, comments: node.comments.totalCount,
    labels: present(node.labels).map(({ name, color }) => ({ name, color: /^[0-9a-f]{6}$/i.test(color) ? `#${color}` : null })),
  };
}
