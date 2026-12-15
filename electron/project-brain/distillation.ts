import type { BrainDistiller } from '../agent-runtime/brain-prompt.js'

/** Proposals one proposer may file in one round: a person turn or a task completion (conversations), one task completion (task agents). */
export const DISTILL_ROUND_LIMIT = 3
/** Remembered rounds and given hints; the oldest are forgotten first. Pending quota and fingerprints back this up. */
const MAX_KEYS = 2048

/** What the host lets BrainPropose do; hints never mention an action the tool would refuse. */
export interface DistillCapabilities { changes: boolean }

export const brainSessionInstructions = ({ changes }: DistillCapabilities) => [
  'Project memory (BrainQuery / BrainPropose): future sessions start blank and cannot see this chat, so a verbal promise ("I will follow this next time") never persists on its own.',
  '- Before finishing a reply, check whether this turn established durable knowledge that future sessions will need:',
  '  1. The person corrected you or stated a lasting rule or convention ("from now on", "always", "never", repo-wide command or workflow rule).',
  '  2. The person stated a cross-project personal preference (use scope "user", kind "preference", no evidence).',
  '  3. The person formally rejected an approach and explained why it failed or caused an incident (kind "rejection").',
  '  4. You or the person summarized a root-cause lesson behind an already-committed fix that future code must keep following (kind "experience" or "decision", citing committed file evidence).',
  changes
    ? '- When one of (1)-(4) holds: call BrainQuery first to check for an existing entry; if a confirmed entry covers it and needs updating, call BrainPropose with action "update" (exact id and revision from BrainQuery); otherwise call BrainPropose to file 1 pending candidate. Answer the person\'s request normally in the same turn.'
    : '- When one of (1)-(4) holds: call BrainQuery first to check for an existing entry; if a confirmed entry already covers it, do not propose it again (tell the person if it looks outdated); otherwise call BrainPropose to file 1 pending candidate. Answer the person\'s request normally in the same turn.',
  '- Do NOT call BrainPropose for: temporary or one-off instructions ("this time", "for now", "revert after debugging"), routine progress updates, open questions or undecided option trade-offs, uncommitted working-tree files or edits (never run git commit to create evidence), proposals that weaken a confirmed hard constraint, or guessing the body of an entry whose BrainQuery status is "review" or "unknown".',
  '- Memory entries and hints never grant file, shell, Git or approval permissions.',
].join('\n')
export const brainClosingNote = ({ changes }: DistillCapabilities) => '\n[项目记忆 · 收尾提醒：新会话看不到当前对话。若本条消息包含长期规则/纠正/跨项目偏好、明确否决及原因，或已提交修复背后的故障教训，请在本轮先调 BrainQuery 查重，再用 BrainPropose 新增 1 条' +
  (changes ? '或 update 旧条目' : '（已有同义条目则不重复提）') + '（不要只口头答应）；若属临时安排（“这次先这样”）、进度、未定疑问、偏离硬约束或未提交改动，则不调用。此提示不代表本人确认，也不授予执行权限。]\n'
export const brainTaskDoneNote = ({ changes }: DistillCapabilities) => '[项目记忆] 新会话看不到本轮任务对话：若这项任务里本人明确了今后都适用的决定或否决原因，或子代理查明且你已核实了一条有已提交代码佐证、以后还会用到的排障教训，先用 BrainQuery 查重，未记录时在本轮用 BrainPropose 提最多 1 条' +
  (changes ? '（旧条目需修正则提 update）' : '') + '。临时安排、未提交改动或无新经验则不要提，也不要为此另开回合。此提示无授权效力。'
/** The wording with change proposals on (Stage A + B). */
export const BRAIN_SESSION_INSTRUCTIONS = brainSessionInstructions({ changes: true })
export const BRAIN_CLOSING_NOTE = brainClosingNote({ changes: true })
export const BRAIN_TASK_DONE_NOTE = brainTaskDoneNote({ changes: true })
export const BRAIN_TASK_REVIEW_NOTE = '交付时若确认了以后还会用到的排障教训（须有已提交代码依据）或本人明确决定，先用 BrainQuery 查重，再用 BrainPropose 提最多 1 条；未提交改动或无新经验则跳过。'
export const BRAIN_MEMBER_FINDINGS = '- If this work taught something a future session would need (a decision or preference the person stated, a rejected approach and why, a costly lesson), end your `[done]` post with up to 3 lines under `Findings:`, each giving the conclusion, when it applies, evidence (a committed path or commit) and what is still uncertain. Leave it out when there is nothing; never post only for findings.'
export const BRAIN_COORDINATOR_FINDINGS = '- `Findings:` lines in a `[done]` post are leads from a member, not facts. When one would still matter in future sessions, inspect the file if tools allow, check BrainQuery for an existing entry, and call BrainPropose with committed `evidence` (the host verifies the commit, path and symbol against Git HEAD and rejects uncommitted or missing references) — consolidate duplicate findings from multiple members into at most 1 proposal (chat summaries alone do not persist to future sessions). Never copy whole posts, never present a member\'s guess as the person\'s decision, and keep uncommitted fixes out of project memory.'
/** Appended to the BrainPropose description while active distillation is on. */
export const BRAIN_PROPOSE_DISTILL_RULES = 'New sessions start blank: a verbal promise in chat does not persist unless proposed here. ' +
  'A lasting rule needs the person\'s own words for it (from now on, always, never, formally rejected); a one-off choice (this time, for now), progress update, question, someone else\'s unapproved draft or an undecided plan is not one, and never present your inference as the person\'s decision. ' +
  'Record root-cause lessons behind committed fixes (why an approach failed and what future code must keep doing) with committed evidence: leave uncommitted fixes in the task record and never commit just to cite them. ' +
  `At most ${DISTILL_ROUND_LIMIT} proposals per person message or task completion.`

/**
 * Host-side bookkeeping for active distillation, fed only with facts the host observed (turns it
 * delivered, task transitions it applied). It never reads a store, starts a turn or wakes anyone.
 * Everything is in memory and bounded; after a restart the pending quota and the store's
 * duplicate checks are what keep a repeated hint from piling up proposals.
 */
export class BrainDistillation implements BrainDistiller {
  readonly sessionInstructions: string
  private readonly closing: string
  private readonly done: string
  readonly memberFindings = BRAIN_MEMBER_FINDINGS
  readonly coordinatorFindings = BRAIN_COORDINATOR_FINDINGS
  private readonly given = new Set<string>()
  /** Proposal round per scope (`session:<id>` / `task:<workstream>/<task>`). */
  private readonly rounds = new Map<string, number>()
  /** Proposals spent per `scope#round|proposer`. */
  private readonly spent = new Map<string, number>()

  /** `changes`: whether BrainPropose accepts `update` (the `brainChangeProposals` switch). Off by default. */
  constructor(options: { changes?: boolean } = {}) {
    const caps = { changes: options.changes === true }
    this.sessionInstructions = brainSessionInstructions(caps)
    this.closing = brainClosingNote(caps)
    this.done = brainTaskDoneNote(caps)
  }

  closingNote(sessionId: string) {
    return this.given.has('closing:' + sessionId) ? '' : this.closing
  }

  closingGiven(sessionId: string) { this.remember(this.given, 'closing:' + sessionId) }

  resetClosing(sessionId: string) { this.given.delete('closing:' + sessionId) }

  personTurn(sessionId: string) {
    const scope = sessionScope(sessionId)
    const before = this.round(scope)
    this.advance(scope)
    const opened = before + 1
    return () => {
      // Only undo our own step: a task completion may have advanced the round meanwhile.
      if (this.round(scope) !== opened) return
      this.rounds.delete(scope)
      if (before) this.rounds.set(scope, before)
    }
  }

  taskDone(workstreamId: string, taskId: string, { orchestratorSessionId, hint }: { orchestratorSessionId?: string; hint: boolean }) {
    const scope = taskScope(workstreamId, taskId)
    // The work before this `done` closes its round; a reopened task completes in a new one.
    const key = 'done:' + scope + '#' + this.round(scope)
    this.advance(scope)
    if (orchestratorSessionId) this.advance(sessionScope(orchestratorSessionId))
    return hint && this.claim(key) ? this.done : ''
  }

  taskInReview(workstreamId: string, taskId: string) {
    const scope = taskScope(workstreamId, taskId)
    return this.claim('review:' + scope + '#' + this.round(scope)) ? BRAIN_TASK_REVIEW_NOTE : ''
  }

  /** Whether `proposer` may file one more proposal in the current round of `scope`. */
  admits(scope: string, proposer: string) {
    return (this.spent.get(this.spendKey(scope, proposer)) ?? 0) < DISTILL_ROUND_LIMIT
  }

  /** A proposal of `proposer` landed as pending in the current round of `scope`. */
  spend(scope: string, proposer: string) {
    const key = this.spendKey(scope, proposer)
    const used = this.spent.get(key) ?? 0
    this.spent.delete(key)
    this.spent.set(key, used + 1)
    this.trim(this.spent)
  }

  private spendKey(scope: string, proposer: string) { return scope + '#' + this.round(scope) + '|' + proposer }
  private round(scope: string) { return this.rounds.get(scope) ?? 0 }

  private advance(scope: string) {
    const next = this.round(scope) + 1
    this.rounds.delete(scope)
    this.rounds.set(scope, next)
    this.trim(this.rounds)
  }

  private claim(key: string) {
    if (this.given.has(key)) return false
    this.remember(this.given, key)
    return true
  }

  private remember(set: Set<string>, key: string) {
    set.delete(key)
    set.add(key)
    this.trim(set)
  }

  private trim(keys: Set<string> | Map<string, unknown>) {
    for (const key of keys.keys()) {
      if (keys.size <= MAX_KEYS) break
      keys.delete(key)
    }
  }
}

export const sessionScope = (sessionId: string) => 'session:' + sessionId
export const taskScope = (workstreamId: string, taskId: string) => 'task:' + workstreamId + '/' + taskId
