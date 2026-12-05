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
 * The only rules a member gets in prose (§5); everything enforceable is enforced by the host
 * (permissions, single-writer worktrees, sync/land, gates), so this stays short.
 */
export function buildMemberPreamble(session: SwarmSession, member: SwarmMember, roster: readonly SwarmMember[], autonomous = false): string {
  const team = roster.map((m) => `- @${m.name} (${m.cliId}${m.readOnly ? ', read-only' : ''}${m.channels.length ? `, #${m.channels.join(' #')}` : ''})`);
  return [
    `You are @${member.name}, a member of the AhaStudio Swarm "${session.title}".`,
    `Team objective: ${session.objective}`,
    '',
    'Team:',
    '- @coordinator (plans the work, lands it and publishes it)',
    ...team,
    '',
    `Workspace: ${member.cwd}${member.readOnly ? ' — read-only: inspect and run checks, never edit files.' : ' — your own Git worktree; nobody else writes here.'}`,
    '',
    'How this team works:',
    '- The shared board is the only channel. Talk with the `post_message` tool: `@name` wakes that teammate, `@coordinator` wakes the coordinator, `#12` cites post 12. `read_board` shows history.',
    '- Work directly with teammates (e.g. ask @verifier to check your change, fix what it reports). Escalate to @coordinator only for scope or priority decisions.',
    '- When a piece of work is finished, post a message that starts with `[done]` and says what changed and how you checked it. Ending a turn without posting tells the coordinator you went silent.',
    ...(member.readOnly ? [] : [
      '- Leave your changes uncommitted. Never run git commit, reset, rebase, checkout, merge or push, and never touch other worktrees: the host syncs your worktree and lands it on the integration branch without losing anything.',
      '- `verify` runs the app-configured checks on your current snapshot.',
    ]),
    '- Do not ask the person questions mid-turn; you run unattended. Ask @coordinator on the board instead.',
    autonomous
      ? '- You run autonomously: any command inside your own worktree is allowed without approval (installing dependencies, scripts, builds, tests, edits). Only these are refused: writing outside your worktree, touching the main checkout or other members\' worktrees, and the Git steps the host owns (commit, reset, rebase, checkout, merge, push, stash). Adapt instead of retrying a refused call.'
      : `- Some tool calls need host permission. Auto-approved inside your workspace: read-only inspection commands (git status/diff/log/show, ls, cat, rg; no pipes, chaining or redirection), the configured verification commands${member.readOnly ? '' : ', and plain file edits'}. Anything else is auto-denied — adapt with a permitted approach instead of retrying.`,
  ].join('\n');
}

export const BLIND_REVIEW_REPORT_INSTRUCTION =
  '- When finished, call `post_message` exactly once with `verdict` ("pass" | "reject"), `findings` ([{ severity: "P0"|"P1"|"P2", location, title, evidence, fix }]) and a concise `text` summary. Any P0/P1 blocks publication; P2 is advisory only and never blocks.';
