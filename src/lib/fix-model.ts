import type { AgentSessionInfo, ForgeActivity, ForgeComment, ForgeFixPrompt, ForgeIssueDetail, ForgeLinkOwner, ForgePullRequestDetail, ForgePushState, ForgeRelation } from '../types';
import { isSessionWritable } from './agent-prompt-targets';
import { splitLinkOwners, type LinkOwner } from './link-owners-model';

/** Something of a pull request an agent can be asked to fix. */
export interface FixItem {
  id: string;
  kind: 'check' | 'thread' | 'review' | 'comment';
  title: string;
  author: string | null;
  relation: ForgeRelation | null;
  excerpt: string;
  /** Picked when everything is offered at once. */
  suggested: boolean;
}

export const RELATION_LABELS: Record<ForgeRelation, string> = {
  self: '你', owner: '仓库所有者', member: '组织成员', collaborator: '协作者', outside: '外部用户',
};

const excerptOf = (body: string) => body.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
const outside = (comments: readonly ForgeComment[]) => comments.find(({ relation }) => relation === 'outside');

/**
 * Failed checks, open threads and everything people wrote, in the order the page shows them. Anyone can comment on a
 * public repository, so what an outside user had a part in is offered but never suggested.
 */
export function fixItems({ checkRuns, activity }: Pick<ForgePullRequestDetail, 'checkRuns' | 'activity'>): FixItem[] {
  const items: FixItem[] = checkRuns.filter(({ state }) => state === 'failed').map(({ id, name, group }) => ({
    id, kind: 'check', title: group ? `${group} / ${name}` : name, author: null, relation: null, excerpt: '', suggested: true,
  }));
  // A reviewer who approved later no longer asks for the earlier changes.
  const verdicts = new Map<string, string>();
  for (const item of activity) if (item.kind === 'review' && (item.state === 'approved' || item.state === 'changes_requested')) verdicts.set(item.author, item.id);
  for (const item of activity) {
    const described = describe(item, verdicts);
    if (described) items.push(described);
  }
  return items;
}

function describe(item: ForgeActivity, verdicts: ReadonlyMap<string, string>): FixItem | null {
  if (item.kind === 'thread') {
    const [first] = item.comments;
    if (item.resolved || !first) return null;
    const stranger = outside(item.comments);
    const { author, relation } = stranger ?? first;
    return {
      id: item.id, kind: 'thread', title: `${item.path}${item.line ? `:${item.line}` : ''}`, author, relation,
      excerpt: excerptOf(first.body), suggested: !stranger,
    };
  }
  if ((item.kind !== 'review' && item.kind !== 'comment') || !item.body.trim()) return null;
  if (item.kind === 'review' && item.state === 'dismissed') return null;
  const { id, kind, author, relation, body } = item;
  const asks = item.kind === 'review' && item.state === 'changes_requested';
  return {
    id, kind, title: asks ? '要求修改' : kind === 'review' ? '评审意见' : '评论', author, relation, excerpt: excerptOf(body),
    suggested: asks && relation !== 'outside' && verdicts.get(author) === id,
  };
}

/** What people wrote below an issue. Its text always goes along; the comments of outside users are never suggested. */
export function issueItems({ discussion }: Pick<ForgeIssueDetail, 'discussion'>): FixItem[] {
  return discussion.filter(({ body }) => body.trim()).map(({ id, author, relation, body }) =>
    ({ id, kind: 'comment', title: '评论', author, relation, excerpt: excerptOf(body), suggested: relation !== 'outside' }));
}

/** Where a request can go. `new`: a conversation started for it in a checkout of the branch. */
export interface FixTarget {
  key: ForgeLinkOwner | 'new';
  /** The conversation that receives it; null for a new one. */
  sessionId: string | null;
  label: string;
  hint: string;
  /** Worth knowing before it is sent there. */
  warning: string | null;
  /** It belongs to this pull request. */
  linked: boolean;
  /** It belongs to no pull request yet. */
  free: boolean;
  /** An Orchestrator, which hands the work out. */
  coordinator: boolean;
}

/** The conversation that receives what is sent to `owner`, when it can take a message. */
export function sessionOf(owner: ForgeLinkOwner, sessions: readonly AgentSessionInfo[]): AgentSessionInfo | null {
  const id = owner.slice(owner.indexOf(':') + 1);
  const session = sessions.find((one) => (owner.startsWith('workstream:') ? one.sessionRole === 'orchestrator' && one.workstreamId === id : one.id === id));
  return session && isSessionWritable(session) ? session : null;
}

/** Those already on the issue first, then others in its repository, then a new one on a branch of its own. */
export function issueTargets({ owners, sessions, working, number }: {
  owners: readonly LinkOwner[];
  sessions: readonly AgentSessionInfo[];
  working: readonly ForgeLinkOwner[];
  number: number;
}): FixTarget[] {
  const found = owners.filter(({ owner, places }) => working.includes(owner) || places.length > 0).flatMap((entry): FixTarget[] => {
    const session = sessionOf(entry.owner, sessions);
    if (!session) return [];
    const coordinator = entry.owner.startsWith('workstream:');
    const linked = working.includes(entry.owner);
    const branch = entry.places[0]?.branch;
    const own = branch !== null && branch !== undefined && new RegExp(`^fix/issue-${number}(?:-|$)`).test(branch);
    const warning = coordinator || own || linked ? null
      : entry.link ? `这个对话已关联 PR #${entry.link.number}，新的改动会和它混在一起。`
        : `这个对话的目录当前在${branch ? `分支 ${branch} ` : '游离提交'}上，改动会留在那里。`;
    return [{
      key: entry.owner, sessionId: session.id, label: entry.title, linked, free: !entry.link, coordinator, warning,
      hint: [linked ? '正在处理' : '', coordinator ? 'Workstream 协调者' : [entry.folder, branch].filter(Boolean).join(' · '), session.status === 'running' ? '运行中' : ''].filter(Boolean).join(' · '),
    }];
  });
  const rank = ({ linked, warning }: FixTarget) => (linked ? 0 : warning ? 2 : 1);
  return [
    ...found.sort((a, b) => rank(a) - rank(b)),
    { key: 'new', sessionId: null, label: '新建对话', hint: '在这个 Issue 的新分支工作树里', warning: null, linked: false, free: true, coordinator: false },
  ];
}

/** Whoever has it already, else a new conversation: an issue is new work. */
export function defaultIssueTarget(targets: readonly FixTarget[]): FixTarget['key'] {
  return (targets.find(({ linked }) => linked) ?? targets.find(({ coordinator, warning }) => !coordinator && !warning) ?? targets[0]).key;
}

/** What the coordinator is asked once issues became tasks. */
export const importedTasksDraft = (taskIds: readonly string[]): string =>
  `请安排处理从 GitHub Issue 导入的任务：${taskIds.join('、')}。先读每个任务的说明，信息不够时先问我；做好后用 GitMerge 整合，不要推送，也不要合入目标分支。`;

/** What belongs to the pull request first, then other conversations in its repository, then a new one. */
export function fixTargets({ owners, sessions, repo, number, headBranch }: {
  owners: readonly LinkOwner[];
  sessions: readonly AgentSessionInfo[];
  repo: string;
  number: number;
  headBranch: string;
}): FixTarget[] {
  const { linked, here } = splitLinkOwners(owners, repo, number);
  const target = (entry: LinkOwner): FixTarget[] => {
    const session = sessionOf(entry.owner, sessions);
    if (!session) return [];
    const coordinator = entry.owner.startsWith('workstream:');
    const isLinked = linked.includes(entry);
    const branch = entry.places[0]?.branch;
    const warning = coordinator ? (isLinked ? null : '这个 Workstream 没有关联这个 PR，协调者可能不了解这些改动。')
      : !entry.places.length ? '没有确认这个对话在 PR 的仓库里工作。'
        : branch === headBranch ? null
          : `这个对话的目录当前在${branch ? `分支 ${branch} ` : '游离提交'}上，PR 的分支是 ${headBranch}。`;
    return [{
      key: entry.owner, sessionId: session.id, label: entry.title, linked: isLinked, free: !entry.link, coordinator, warning,
      hint: [isLinked ? '已关联' : '', coordinator ? 'Workstream 协调者' : [entry.folder, branch].filter(Boolean).join(' · '), session.status === 'running' ? '运行中' : ''].filter(Boolean).join(' · '),
    }];
  };
  // Among the others, those already on the branch are the likeliest.
  const others = here.flatMap(target).sort((a, b) => Number(Boolean(a.warning)) - Number(Boolean(b.warning)));
  return [
    ...linked.flatMap(target), ...others,
    { key: 'new', sessionId: null, label: '新建对话', hint: '在 PR 分支的工作树里', warning: null, linked: false, free: true, coordinator: false },
  ];
}

/** What belongs to the pull request, else another conversation already on its branch, else a new one. */
export function defaultFixTarget(targets: readonly FixTarget[]): FixTarget['key'] {
  return (targets.find(({ linked }) => linked) ?? targets.find(({ warning }) => !warning) ?? targets[0]).key;
}

/** What did not make it into the draft; null when everything did. */
export function fixPromptNote({ included, total, notes }: Pick<ForgeFixPrompt, 'included' | 'total' | 'notes'>): string | null {
  return [included < total ? `内容较多，已包含 ${included} / ${total} 条，其余的可以之后再发` : '', ...notes].filter(Boolean).join('\n') || null;
}

export function pushStateText(state: ForgePushState): string | null {
  const uncommitted = 'uncommitted' in state && state.uncommitted ? `${state.uncommitted} 个文件有改动，尚未提交` : '';
  if (state.kind === 'ready') return [`本地领先 ${state.ahead} 个提交，尚未推送`, uncommitted && `另有 ${uncommitted}`].filter(Boolean).join('；');
  if (state.kind === 'up-to-date') return uncommitted || null;
  if (state.kind === 'blocked') return state.reason;
  return state.kind === 'behind' ? '本地落后于 PR 的分支，要先拉取' : '本地和 PR 的分支已经分叉，不能直接推送。请在对话里先合并远端的提交';
}
