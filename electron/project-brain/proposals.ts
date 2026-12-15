import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { inspectGitRepo } from '../git/git-service.js'
import type { BrainOptions } from './authority.js'
import { sessionScope, type BrainSession } from './commands.js'
import { resolveHead, verifyEvidence, type TaskFact } from './evidence.js'
import { DISTILL_ROUND_LIMIT, type BrainDistillation } from './distillation.js'
import { assertClean, CHANGE_BASES, MAX_ADDED_REFS, MAX_ENTRY_REFS, type Candidate, type ChangePatch, type Entry, type Scope } from './model.js'
import type { BrainProjects } from './projects.js'
import { checkEntry, readsWhole, visibleTo } from './query.js'
import { MemoryIndex } from './retrieval.js'
import { LINKED_REASON, type BrainStore, type ChangeInput } from './store.js'

/** Pending model proposals one proposer may keep waiting for the person at a time. */
export const PROPOSALS_PER_PROPOSER = 5

const safePath = z.string().trim().min(1).max(512).refine(p =>
  !/[:\0\\]/.test(p) && p.split('/').every(s => s && s !== '.' && s !== '..' && !/^\.git$/i.test(s)))
export const brainProposeArgs = z.strictObject({
  action: z.literal('create').optional(),
  kind: z.enum(['decision', 'rejection', 'preference', 'experience', 'pointer']),
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(2000),
  evidence: z.array(z.strictObject({
    path: safePath,
    commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).optional(),
    symbol: z.string().trim().min(1).max(200).optional(),
  })).max(5).default([]),
  scope: z.enum(['project', 'branch', 'task', 'platform', 'user']).default('project'),
  tags: z.array(z.string().trim().min(1).max(40)).max(5).default([]),
})
const evidenceArg = z.strictObject({
  path: safePath,
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).optional(),
  symbol: z.string().trim().min(1).max(200).optional(),
})
const targetArg = z.strictObject({ id: z.uuid(), revision: z.int().positive() })
const reasonArg = z.string().trim().min(1).max(500)
/** A correction to one confirmed project entry, against the revision BrainQuery returned. */
export const brainUpdateArgs = z.strictObject({
  action: z.literal('update'),
  target: targetArg,
  patch: z.strictObject({
    title: z.string().trim().min(1).max(120).optional(),
    body: z.string().trim().min(1).max(2000).optional(),
    // Maintenance only. The host resolves the commit and never takes a digest from a model.
    addEvidence: z.array(evidenceArg).min(1).max(MAX_ADDED_REFS).optional(),
  }).refine(patch => patch.title !== undefined || patch.body !== undefined || patch.addEvidence !== undefined),
  reason: reasonArg,
  basis: z.enum(CHANGE_BASES),
})
/** Retire one confirmed entry: a concrete reason, optionally the confirmed entry that replaces it. */
export const brainRevokeArgs = z.strictObject({
  action: z.literal('revoke'), target: targetArg, reason: reasonArg, basis: z.enum(CHANGE_BASES),
  replacementId: z.uuid().optional(),
})
/** Move one confirmed entry to a scope the host derives from the caller's own context; never `user`. */
export const brainRescopeArgs = z.strictObject({
  action: z.literal('rescope'), target: targetArg, scope: z.enum(['project', 'branch', 'task', 'platform']),
  reason: reasonArg, basis: z.enum(CHANGE_BASES),
})
/** Related confirmed entries a create reply lists so the proposer compares meaning in the same turn. */
export const RELATED_ENTRIES = 5

/** Who is proposing, as resolved by the host from the caller's token. Never from tool arguments. */
export interface BrainProposer {
  /** Stable key for the per-proposer limit, e.g. `agent:session:<id>`. */
  key: string
  /** Shown to the person on the card. */
  label: string
  /** Where this proposer's rounds are counted while active distillation is on (`session:<id>` / `task:<ws>/<task>`). */
  round?: string
}

export type ProposalReply = {
  status: 'pending' | 'duplicate' | 'limit' | 'invalid' | 'evidence' | 'rejected' | 'unavailable' | 'stale'
  id?: string
  notice: string
  /** Why the person recently turned down model proposals in this project, newest first. */
  rejections?: { title: string; reason: string }[]
  /** Confirmed entries this session may read that look related: compare meaning before proposing more. */
  related?: { id: string; revision: number; kind: Entry['kind']; title: string }[]
}
/** Recent rejection reasons returned with a reply. */
export const REJECTION_FEEDBACK = 3

const duplicateNotice: Partial<Record<Entry['status'], string>> = {
  pending: '已有同名候选在等待本人审核，无需重复提交。',
  confirmed: '已有同名的已确认记忆，无需重复提交。',
  rejected: '本人此前驳回过同名条目，请不要再次提交。',
  revoked: '本人此前撤销过同名记忆，请不要再次提交。',
}
const normal = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '')
const reply = (status: ProposalReply['status'], notice: string, id?: string): ProposalReply => ({ status, notice, ...(id ? { id } : {}) })

const credentialNotice = '内容疑似包含凭据，已拦截。请去掉敏感信息后再提交。'
const roundNotice = `这一轮你已提交 ${DISTILL_ROUND_LIMIT} 条候选或修改建议。只留最重要的，其余不要再提。`
const unwritable = '项目记忆当前不可写。'
const changeNotice: Record<string, ProposalReply['status']> = {
  brain_proposer_limit: 'limit', brain_pending_limit: 'limit', brain_changes_paused: 'limit',
  brain_candidate_invalid: 'invalid', brain_credential_rejected: 'rejected',
}

// The only write path a model has. Everything lands as `pending`; nothing here can approve,
// rank or scope wider than the proposer's own context. An update only files a change proposal:
// the entry it names stays as it is until the person decides.
export class BrainProposals {
  constructor(private readonly projects: BrainProjects, private readonly options: BrainOptions,
    private readonly tasks: (session: BrainSession, commonDir: string) => Promise<TaskFact[]>,
    private readonly changed?: (projectId: string) => void,
    private readonly distill?: Pick<BrainDistillation, 'admits' | 'spend'>) {}

  /** Whether models may propose updates to confirmed entries. */
  get changes() { return this.projects.changes }
  /** Whether models may also add evidence, revoke and rescope (maintenance proposals). */
  get maintenance() { return this.projects.maintenance }

  /** The actions this host accepts besides `create`. */
  get actions(): string[] {
    return [...(this.changes || this.maintenance ? ['update'] : []), ...(this.maintenance ? ['revoke', 'rescope'] : [])]
  }

  async propose(resolve: () => BrainSession, proposer: BrainProposer, input: unknown): Promise<ProposalReply> {
    const action = input && typeof input === 'object' && !Array.isArray(input) ? (input as { action?: unknown }).action : undefined
    if (typeof action === 'string' && this.actions.includes(action)) return this.change(resolve, proposer, input)
    // Never fall back to creating an entry for an action this host does not offer.
    if (action !== undefined && action !== 'create') {
      return reply('invalid', this.actions.length ? '不支持该 action：只能省略（新增）或使用 ' + this.actions.join('、') + '。'
        : '不支持该 action：当前只能新增候选，请省略 action。')
    }
    const parsed = brainProposeArgs.safeParse(input)
    if (!parsed.success) {
      const extra = parsed.error.issues.flatMap(i => i.code === 'unrecognized_keys' ? i.keys : [])
      const hint = extra.length ? `（新增候选请去掉多余字段：${extra.join(', ')}）` : ''
      return reply('invalid', '参数无效：需要 kind、title（≤120 字）、body（≤2000 字），evidence 最多 5 条且使用仓库内相对路径' + hint + '。')
    }
    const args = parsed.data
    if (args.kind === 'pointer' && !args.evidence.length) return reply('invalid', 'pointer 类型必须附带至少一条 evidence。')
    // The person's own layer holds how they like to work, not facts about one repository.
    const everywhere = args.scope === 'user'
    if (everywhere && (args.kind !== 'preference' || args.evidence.length)) {
      return reply('invalid', 'scope 为 user 时 kind 必须是 preference，且不能附带 evidence。')
    }
    const session = resolve()
    if (this.projects.status !== 'ready') return reply('unavailable', '项目记忆当前不可写。')
    const repo = await inspectGitRepo(session.cwd)
    if (!repo.ok || !repo.isGitRepo || !repo.rootPath || !repo.commonDir) return reply('unavailable', '当前目录不是 Git 仓库，无法提交候选。')
    const root = repo.rootPath
    const context = sessionScope(session, repo.branch ?? undefined)
    const scope = args.scope === 'branch' ? (context.branch ? { branch: context.branch } : null)
      : args.scope === 'task' ? (context.task ? { task: context.task } : null)
        : args.scope === 'platform' ? { platform: process.platform } : {}
    if (!scope) return reply('invalid', args.scope === 'branch' ? '当前不在任何分支上，不能按分支限定。' : '当前会话没有关联任务，不能按任务限定。')
    const head = args.evidence.length ? await resolveHead(root) : null
    if (args.evidence.length && !head) return reply('evidence', '当前仓库没有可读的 HEAD 提交，无法核验依据。')
    const evidenceRefs = args.evidence.map(ref => ({ commit: ref.commit ?? head!, path: ref.path, ...(ref.symbol ? { symbol: ref.symbol } : {}) }))
    const candidate: Candidate = {
      kind: args.kind, title: args.title, body: args.body, scope, tags: [...new Set(args.tags)],
      evidenceRefs, sourceType: 'agent', sourceId: proposer.label,
    }
    try { assertClean([candidate, proposer.key], this.options.secrets()) }
    catch { return reply('rejected', '内容疑似包含凭据，已拦截。请去掉敏感信息后再提交。') }
    if (evidenceRefs.length) {
      const facts = await this.tasks(session, repo.commonDir)
      const probe = { ...candidate, evidenceRefs } as unknown as Entry
      const checked = await verifyEvidence(root, probe, facts, { head })
      if (checked.state !== 'verified') {
        return reply('evidence', '依据核验未通过：' + (checked.issue ?? '无法核验') + '。请只引用当前分支已提交、文件存在且包含该符号的依据。')
      }
    }
    const store = everywhere ? this.projects.user() : await this.projects.open(session.cwd)
    if (!store || store.status !== 'ready') return reply('unavailable', '项目记忆当前不可写。')
    if (!isDeepStrictEqual(resolve(), session)) return reply('unavailable', '会话或项目已变化，请重新提交。')
    const live = store.reviewList()
    const taught = this.teacher(store)
    const title = normal(args.title)
    const same = live.find(e => normal(e.title) === title)
    if (same) return taught('duplicate', duplicateNotice[same.status] ?? '已有同名条目。', same.id)
    const waiting = live.filter(e => e.status === 'pending' && e.proposedBy === proposer.key).length +
      store.changes().filter(({ proposal: p }) => p.status === 'pending' && p.proposedBy === proposer.key).length
    if (waiting >= PROPOSALS_PER_PROPOSER) {
      return taught('limit', `你已有 ${PROPOSALS_PER_PROPOSER} 条候选或修改建议在等待本人审核。请等本人处理后再提交新的。`)
    }
    if (!this.admits(proposer)) return taught('limit', roundNotice)
    let id: string
    try { id = store.propose(candidate, proposer.key) }
    catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (code === 'brain_credential_rejected') return taught('rejected', credentialNotice)
      if (code === 'brain_pending_limit') return taught('limit', '项目待审候选已达上限，请等本人处理后再提交。')
      if (code === 'brain_candidate_invalid') return taught('invalid', '候选内容无效。')
      return taught('unavailable', '项目记忆当前不可写。')
    }
    // An exact copy of a rejected or revoked entry resolves to that entry instead of a new row.
    const existing = live.find(e => e.id === id)
    if (existing) return taught('duplicate', duplicateNotice[existing.status] ?? '已有相同条目。', id)
    this.spend(proposer)
    this.changed?.(store.id)
    const filed = taught('pending', (everywhere ? '已提交为全局偏好候选' : '已提交为候选') + '，等待本人在 AhaStudio 中审核。批准前不会提供给任何模型，也不代表本人同意。', id)
    if (everywhere || !this.maintenance) return filed
    const related = await this.related(session, root, repo.branch ?? undefined, repo.commonDir, store, candidate).catch(() => [])
    if (!related.length || !isDeepStrictEqual(resolve(), session)) return filed
    return { ...filed, related, notice: filed.notice + ' 下列已确认记忆可能相关：请比较含义、否定、平台和任务；若已有同义条目，提醒本人驳回这条或改用 update。' }
  }

  // Confirmed entries the proposer could read anyway: visible in its context, free of secrets and with
  // evidence that verifies now. Pending candidates and proposals never appear; only id and title go out.
  private async related(session: BrainSession, root: string, branch: string | undefined, commonDir: string, store: BrainStore, candidate: Candidate) {
    const visible = visibleTo(session, branch, true, this.options.clock ?? Date.now)
    const secrets = this.options.secrets()
    const index = new MemoryIndex(store.reviewList().filter(e => e.status === 'confirmed'))
    const text = [candidate.title, candidate.body, ...(candidate.tags ?? []), ...candidate.evidenceRefs.map(ref => ref.path)].join(' ')
    const rows = index.rank(text, '', visible, 'search').filter(row => row.matches > 0 || (row.body ?? 0) >= 2)
    const out: NonNullable<ProposalReply['related']> = []
    const signal = AbortSignal.timeout(3000)
    let facts: TaskFact[] | undefined
    let head: string | null | undefined
    for (const { entry } of rows) {
      if (out.length >= RELATED_ENTRIES || signal.aborted) break
      try { assertClean(entry, secrets) } catch { continue }
      if (entry.evidenceRefs.length) {
        if (entry.evidenceRefs.some(ref => ref.task)) facts ??= await this.tasks(session, commonDir)
        head ??= await resolveHead(root)
        const checked = await checkEntry(root, entry, facts ?? [], { signal, head }).catch(() => ({ state: 'unknown' as const }))
        if (checked.state !== 'verified') continue
      }
      out.push({ id: entry.id, revision: entry.revision, kind: entry.kind, title: entry.title })
    }
    // The checks above awaited: keep only rows that are still confirmed, at the revision checked, and visible now.
    if (store.status !== 'ready') return []
    const now = visibleTo(session, branch, true, this.options.clock ?? Date.now)
    const live = new Map(store.reviewList().map(e => [e.id, e]))
    return out.filter(row => {
      const e = live.get(row.id)
      if (!e || e.status !== 'confirmed' || e.revision !== row.revision || !now(e)) return false
      try { assertClean(e, secrets); return true } catch { return false }
    })
  }

  // Checked right before the synchronous write, so concurrent calls cannot both pass the last slot.
  private admits(proposer: BrainProposer) {
    return !this.distill || !proposer.round || this.distill.admits(proposer.round, proposer.key)
  }

  private spend(proposer: BrainProposer) {
    if (this.distill && proposer.round) this.distill.spend(proposer.round, proposer.key)
  }

  // Replies carry the reasons the person wrote when turning down model proposals, newest first:
  // first those about the entry being changed, then recent rejected candidates.
  private teacher(store: BrainStore, target?: Entry) {
    const live = store.reviewList()
    const changes = target ? store.changes().filter(({ proposal: p }) => p.status === 'rejected' && p.decision?.reason &&
      p.targets.some(t => t.id === target.id)).sort((a, b) => b.proposal.decidedAt! - a.proposal.decidedAt!)
      .map(({ proposal: p }) => ({ title: target.title.slice(0, 120), reason: p.decision!.reason! })) : []
    const entries = live.filter(e => e.status === 'rejected' && e.sourceType === 'agent' && e.reason && !e.reason.startsWith(LINKED_REASON))
      .sort((a, b) => b.revisedAt - a.revisedAt)
      .map(e => ({ title: e.title.slice(0, 120), reason: e.reason! }))
    const secrets = this.options.secrets()
    const feedback = [...changes, ...entries].filter(row => { try { assertClean(row, secrets); return true } catch { return false } })
      .slice(0, REJECTION_FEEDBACK)
    return (status: ProposalReply['status'], notice: string, id?: string): ProposalReply => ({
      ...reply(status, notice, id),
      ...(feedback.length ? { rejections: feedback } : {}),
    })
  }

  private async change(resolve: () => BrainSession, proposer: BrainProposer, input: unknown): Promise<ProposalReply> {
    const action = (input as { action: ChangeInput['action'] }).action
    const parsed = (action === 'update' ? brainUpdateArgs : action === 'revoke' ? brainRevokeArgs : brainRescopeArgs).safeParse(input)
    if (!parsed.success) {
      const extra = parsed.error.issues.flatMap(i => i.code === 'unrecognized_keys' ? i.keys : [])
      const hint = extra.length ? `（${action} 请去掉多余字段：${extra.join(', ')}）` : ''
      return reply('invalid', usageNotice(action, this.maintenance) + hint + '。')
    }
    const args = parsed.data
    if (args.action === 'update' && args.patch.addEvidence && !this.maintenance) {
      return reply('invalid', '当前 update 只能修改 title 和/或 body，不能附加 addEvidence。')
    }
    // Unknown, hidden and unreadable targets all read the same.
    const missing = reply('unavailable', '找不到这条可修改的记忆。请先用 BrainQuery 按 id 读取完整条目，再用返回的完整 id 和 revision 提交。')
    const session = resolve()
    if (this.projects.status !== 'ready') return reply('unavailable', unwritable)
    const repo = await inspectGitRepo(session.cwd)
    if (!repo.ok || !repo.isGitRepo || !repo.rootPath || !repo.commonDir) return reply('unavailable', '当前目录不是 Git 仓库，无法提交修改建议。')
    const root = repo.rootPath
    const store = await this.projects.open(session.cwd)
    if (!store || store.status !== 'ready') return reply('unavailable', unwritable)
    const secrets = this.options.secrets()
    const target = store.reviewList().find(e => e.id === args.target.id)
    const visible = visibleTo(session, repo.branch ?? undefined, true, this.options.clock ?? Date.now)
    if (!target || !visible(target)) return missing
    try { assertClean(target, secrets) } catch { return missing }
    if (target.hardConstraint || target.alwaysOn || target.priority) {
      return reply('invalid', '这条记忆是硬约束、常驻或高优先级规则，不能由模型提议修改。如确需调整，请提醒本人复核。')
    }
    if (!readsWhole(target)) {
      return reply('invalid', 'BrainQuery 读不到这条记忆的完整正文和全部依据，不能由模型提议修改。如确需调整，请提醒本人修改。')
    }
    try { assertClean([args, proposer.key], secrets) }
    catch { return reply('rejected', credentialNotice) }
    if (target.evidenceRefs.length) {
      // The proposer must not change an entry it could not read in full. `unknown` is never grounds for a change either.
      const facts = target.evidenceRefs.some(ref => ref.task) ? await this.tasks(session, repo.commonDir) : []
      const checked = await checkEntry(root, target, facts, { signal: AbortSignal.timeout(5000), head: await resolveHead(root) })
        .catch(() => ({ state: 'unknown' as const, issue: undefined }))
      if (checked.state !== 'verified') {
        return reply('evidence', '这条记忆的依据当前无法核验' + (checked.issue ? '（' + checked.issue + '）' : '') + '，不要提交替换稿；请提醒本人复核。')
      }
    }
    let patch: ChangePatch
    if (args.action === 'update') {
      const { addEvidence, ...words } = args.patch
      patch = words
      if (addEvidence) {
        const head = await resolveHead(root)
        if (!head) return reply('evidence', '当前仓库没有可读的 HEAD 提交，无法核验新增依据。')
        const refs = addEvidence.map(ref => ({ commit: ref.commit ?? head, path: ref.path, ...(ref.symbol ? { symbol: ref.symbol } : {}) }))
        if (refs.length + target.evidenceRefs.length > MAX_ENTRY_REFS) {
          return reply('invalid', `新增后依据将超过 ${MAX_ENTRY_REFS} 条，请只补充最关键的依据。`)
        }
        const checked = await verifyEvidence(root, { ...target, evidenceRefs: refs }, [], { head })
        if (checked.state !== 'verified') {
          return reply('evidence', '新增依据核验未通过：' + (checked.issue ?? '无法核验') + '。请只引用当前分支已提交、文件存在且包含该符号的依据。')
        }
        patch = { ...words, addEvidence: refs }
      }
    } else if (args.action === 'rescope') {
      const scope = derivedScope(args.scope, sessionScope(session, repo.branch ?? undefined))
      if (!scope) return reply('invalid', args.scope === 'branch' ? '当前不在任何分支上，不能按分支限定。' : '当前会话没有关联任务，不能按任务限定。')
      patch = { scope }
    } else {
      patch = {}
      if (args.replacementId) {
        const replacement = store.reviewList().find(e => e.id === args.replacementId)
        let clean = true
        try { assertClean(replacement, secrets) } catch { clean = false }
        if (!replacement || !clean || replacement.id === target.id || replacement.status !== 'confirmed' ||
            !visible(replacement) || !readsWhole(replacement)) {
          return reply('invalid', 'replacementId 必须是你能用 BrainQuery 读到的另一条已确认记忆。')
        }
        if (replacement.evidenceRefs.length) {
          // A replacement whose evidence no longer holds is no reason to drop the entry it would replace.
          const facts = replacement.evidenceRefs.some(ref => ref.task) ? await this.tasks(session, repo.commonDir) : []
          const checked = await checkEntry(root, replacement, facts, { signal: AbortSignal.timeout(5000), head: await resolveHead(root) })
            .catch(() => ({ state: 'unknown' as const, issue: undefined }))
          if (checked.state !== 'verified') {
            return reply('evidence', '替代条目的依据当前无法核验' + (checked.issue ? '（' + checked.issue + '）' : '') + '，不要提交撤销；请提醒本人复核。')
          }
        }
        const fresh = store.reviewList().find(e => e.id === replacement.id)
        if (!fresh || fresh.revision !== replacement.revision || fresh.status !== 'confirmed') {
          return reply('stale', '替代条目刚刚更新，请用 BrainQuery 重新读取后再决定是否提交。')
        }
        // The store refuses the proposal if the replacement moves past this revision before it is written.
        patch = { replacementId: replacement.id, replacementRevision: replacement.revision }
      }
    }
    if (!isDeepStrictEqual(resolve(), session) || store.status !== 'ready') return reply('unavailable', '会话或项目已变化，请重新提交。')
    const taught = this.teacher(store, target)
    if (!this.admits(proposer)) return taught('limit', roundNotice)
    let result: ReturnType<BrainStore['proposeChange']>
    try {
      result = store.proposeChange({ action: args.action, target: args.target, patch, reason: args.reason, basis: args.basis },
        proposer, PROPOSALS_PER_PROPOSER)
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (code === 'brain_stale') {
        return taught('stale', `这条记忆已更新到第 ${target.revision} 版，改动涉及你要修改的内容。请用 BrainQuery 重新读取后再决定是否提交。`)
      }
      if (code === 'brain_no_change') {
        return taught('duplicate', args.action === 'rescope' ? '这条记忆已经是这个范围，无需提交。'
          : '这条记忆已经是这个内容' + (args.action === 'update' && args.patch.addEvidence ? '并带有这些依据' : '') + '，无需提交。')
      }
      if (code === 'brain_missing') return missing
      if (code === 'brain_too_many_refs') return taught('invalid', `新增后依据将超过 ${MAX_ENTRY_REFS} 条，请只补充最关键的依据。`)
      if (code === 'brain_replacement_invalid') return taught('invalid', 'replacementId 必须是你能用 BrainQuery 读到的另一条已确认记忆。')
      if (code === 'brain_replacement_stale') return taught('stale', '替代条目刚刚更新，请用 BrainQuery 重新读取后再决定是否提交。')
      const status = changeNotice[code]
      if (status === 'limit') {
        return taught('limit', code === 'brain_proposer_limit' ? `你已有 ${PROPOSALS_PER_PROPOSER} 条候选或修改建议在等待本人审核。请等本人处理后再提交新的。`
          : code === 'brain_changes_paused' ? '项目记忆接近容量上限，暂停新的修改建议。请提醒本人整理。'
            : '项目待审项已达上限，请等本人处理后再提交。')
      }
      if (status === 'rejected') return taught('rejected', credentialNotice)
      if (status === 'invalid') return taught('invalid', '修改建议无效。')
      return taught('unavailable', unwritable)
    }
    if (result.existing === 'pending') return taught('duplicate', '已有相同的修改建议在等待本人审核，无需重复提交。', result.id)
    if (result.existing) return taught('duplicate', '本人此前驳回过相同的修改，请不要再次提交。', result.id)
    this.spend(proposer)
    this.changed?.(store.id)
    const what = args.action === 'revoke' ? '撤销建议' : args.action === 'rescope' ? '调整范围建议' : '修改建议'
    return taught('pending', `已提交为${what}，等待本人在 AhaStudio 中审核。批准前所有模型仍读取原内容，也不代表本人同意。`, result.id)
  }
}

/** A scope from the caller's real context, as `create` derives it; null when that context has none. */
function derivedScope(choice: 'project' | 'branch' | 'task' | 'platform', context: Scope): Scope | null {
  return choice === 'branch' ? (context.branch ? { branch: context.branch } : null)
    : choice === 'task' ? (context.task ? { task: context.task } : null)
      : choice === 'platform' ? { platform: process.platform } : {}
}

function usageNotice(action: ChangeInput['action'], maintenance: boolean) {
  if (action === 'revoke') return '参数无效：revoke 需要 target（BrainQuery 返回的完整 id 与 revision）、reason（具体失效理由，≤500 字）、basis，可选 replacementId（替代它的已确认条目 id）'
  if (action === 'rescope') return '参数无效：rescope 需要 target、scope（project、branch、task 或 platform，取自你当前的会话）、reason（≤500 字）和 basis'
  return '参数无效：update 需要 target（BrainQuery 返回的完整 id 与 revision）、patch（title ≤120 字和/或 body ≤2000 字' +
    (maintenance ? `，或 addEvidence 1–${MAX_ADDED_REFS} 条 path/symbol，不带 digest` : '') + '）、reason（≤500 字）和 basis（user_decision、code_fact 或 inference）'
}
