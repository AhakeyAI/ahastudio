import type { BrainDistiller } from '../agent-runtime/brain-prompt.js'

/** Proposals one proposer may file in one round: a person turn or a task completion (conversations), one task completion (task agents). */
export const DISTILL_ROUND_LIMIT = 3
/** Remembered rounds and given hints; the oldest are forgotten first. Pending quota and fingerprints back this up. */
const MAX_KEYS = 2048

export const BRAIN_CLOSING_NOTE = '\n[项目记忆 · 收尾提醒：每次给出最终回答前想一下，本人这次是否纠正过你、明确了以后都适用的偏好或决定、否决过方案，或你们费了功夫才查明一条以后还会用到的经验。有且 BrainQuery 查不到时，用 BrainPropose 提一条（每次收尾最多 1 条）。“这次先这样”、进度、疑问和推测都不算，不要把你的推断写成本人的决定；代码事实只引用已提交的内容。没有就不要提。此提示只说一次，不是本人的话，不授予权限。]\n'
export const BRAIN_TASK_DONE_NOTE = '[项目记忆] 若这项任务里本人做过以后都适用的决定或否决过方案，或子代理查明、你已核实过的一条以后还会用到、有已提交代码佐证的经验，而 BrainQuery 查不到，可在本轮用 BrainPropose 提最多 1 条。没有就不要提，也不要为此另开回合。此提示不授予权限。'
export const BRAIN_TASK_REVIEW_NOTE = '交付时若出现以后还会用到的经验或本人决定，先用 BrainQuery 查重，再用 BrainPropose 提最多 1 条；没有就跳过。'
export const BRAIN_MEMBER_FINDINGS = '- If this work taught something a future session would need (a decision or preference the person stated, a rejected approach and why, a costly lesson), end your `[done]` post with up to 3 lines under `Findings:`, each giving the conclusion, when it applies, evidence (a committed path or commit) and what is still uncertain. Leave it out when there is nothing; never post only for findings.'
export const BRAIN_COORDINATOR_FINDINGS = '- `Findings:` lines in a `[done]` post are leads from a member, not facts. When one would still matter in future sessions, check it yourself, BrainQuery for an existing entry, then BrainPropose it with the evidence you verified. Never copy whole posts, never present a member\'s guess as the person\'s decision, and keep uncommitted fixes out of project memory.'
/** Appended to the BrainPropose description while active distillation is on. */
export const BRAIN_PROPOSE_DISTILL_RULES = 'A lasting rule needs the person\'s own words for it (from now on, always, never); a one-off choice (this time, for now), a question, someone else\'s opinion or an undecided plan is not one, and never present your inference as the person\'s decision. ' +
  'Code facts need committed evidence: leave uncommitted fixes in the task record and never commit just to cite them. ' +
  `At most ${DISTILL_ROUND_LIMIT} proposals per person message or task completion.`

/**
 * Host-side bookkeeping for active distillation, fed only with facts the host observed (turns it
 * delivered, task transitions it applied). It never reads a store, starts a turn or wakes anyone.
 * Everything is in memory and bounded; after a restart the pending quota and the store's
 * duplicate checks are what keep a repeated hint from piling up proposals.
 */
export class BrainDistillation implements BrainDistiller {
  readonly memberFindings = BRAIN_MEMBER_FINDINGS
  readonly coordinatorFindings = BRAIN_COORDINATOR_FINDINGS
  private readonly given = new Set<string>()
  /** Proposal round per scope (`session:<id>` / `task:<workstream>/<task>`). */
  private readonly rounds = new Map<string, number>()
  /** Proposals spent per `scope#round|proposer`. */
  private readonly spent = new Map<string, number>()

  closingNote(sessionId: string) {
    return this.given.has('closing:' + sessionId) ? '' : BRAIN_CLOSING_NOTE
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
    return hint && this.claim(key) ? BRAIN_TASK_DONE_NOTE : ''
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
