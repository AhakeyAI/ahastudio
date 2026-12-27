import { buildMemoryProtocol } from '../agent-runtime/brain-prompt.js';
import type { SwarmMember, SwarmPost, SwarmSession } from './swarm-types.js';

const MAX_POST_CHARS = 4_000;

/** Board posts as a member reads them in its next turn: `#seq [channel] @from: text`. */
export function formatPostsForPrompt(posts: readonly SwarmPost[]): string {
  if (posts.length === 0) return 'New board activity: (none)';
  const lines = posts.map((p) => {
    const text = p.text.length > MAX_POST_CHARS ? `${p.text.slice(0, MAX_POST_CHARS)}…（截断，用 read_board seqs=[${p.seq}] 看全文）` : p.text;
    return `#${p.seq} [${p.channel}] @${p.from}${p.replyToSeq ? ` (re #${p.replyToSeq})` : ''}: ${text}`;
  });
  return ['New board activity:', ...lines, '', 'Reply on the board with `post_message`.'].join('\n');
}

/**
 * The only rules a member gets in prose; everything enforceable is enforced by the host
 * (permissions, single-writer worktrees), so this stays short.
 */
export function buildMemberPreamble(session: SwarmSession, member: SwarmMember, roster: readonly SwarmMember[], autonomous = false, findings = ''): string {
  const team = roster.map((m) => `- @${m.name} (${m.cliId}${m.readOnly ? ', read-only' : ''}${m.channels.length ? `, #${m.channels.join(' #')}` : ''})`);
  return [
    `You are @${member.name}, a member of the AhaStudio Swarm "${session.title}".`,
    `Team objective: ${session.objective}`,
    '',
    'Team:',
    '- @coordinator (plans the work and reports back to the person)',
    ...team,
    '',
    `Workspace: ${member.cwd}${member.readOnly ? ' — read-only: inspect and run checks, never edit files.' : member.workspaceMode === 'shared-folder' ? ' — shared folder with a single-writer lock and automatic snapshots.' : ' — your own Git worktree; nobody else writes here.'}`,
    '',
    'How this team works:',
    '- The shared board is the only channel. Talk with the `post_message` tool: `@name` wakes that teammate, `@coordinator` wakes the coordinator, `#12` cites post 12. `read_board` shows history.',
    '- Work directly with teammates (e.g. ask @verifier to check your change, fix what it reports). Escalate to @coordinator only for scope or priority decisions.',
    '- When a piece of work is finished, post a message that starts with `[done]` and says what changed and how you checked it. Ending a turn without posting tells the coordinator you went silent.',
    ...(findings ? [findings] : []),
    ...(member.readOnly ? [] : [
      ...(member.workspaceMode === 'shared-folder' ? [
        '- Keep edits inside the shared folder. Do not initialize Git or call GitCommit, GitPush, GitMerge, GitMergePreview or GitCleanup.',
      ] : member.integrationId ? [
        '- You are a temporary integration member: your directory is the coordinator\'s integration worktree with a merge stopped on conflicts. Resolve only the conflicted files, never commit, push or run git merge yourself, then post `[done]` with the files you resolved; the coordinator stops you and continues the merge.',
      ] : [
        '- Never run git commit, reset, rebase, checkout, merge or push yourself, and never touch other worktrees. By default leave your changes uncommitted for the person to review. When the coordinator asks for commits, use the `GitCommit` tool (exact paths, a message, the HEAD you reviewed) and `GitPush` only for your own branch; the host refuses them unless the person\'s delivery ceiling allows it (older Swarms: keep-changes).',
      ]),
    ]),
    '- Do not ask the person questions mid-turn; you run unattended. Ask @coordinator on the board instead.',
    member.workspaceMode === 'shared-folder'
      ? '- Follow the permission level set by the host and report refused operations on the board.'
      : autonomous
      ? '- You run autonomously: any command inside your own worktree is allowed without approval (installing dependencies, scripts, builds, tests, edits). Only these are refused: writing outside your worktree, touching the main checkout or other members\' worktrees, and shell Git steps (commit, reset, rebase, checkout, merge, push, stash) — managed commits and pushes go only through GitCommit / GitPush. Adapt instead of retrying a refused call.'
      : `- Some tool calls need host permission. Auto-approved inside your workspace: read-only inspection commands (git status/diff/log/show, ls, cat, rg; no pipes, chaining or redirection)${member.readOnly ? '' : ' and plain file edits'}. Anything else is auto-denied — adapt with a permitted approach instead of retrying.`,
    '',
    buildMemoryProtocol('swarm-member'),
  ].join('\n');
}
