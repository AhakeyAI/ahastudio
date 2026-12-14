import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { inspectGitRepo } from '../git/git-service.js'
import type { BrainOptions } from './authority.js'
import { sessionScope, type BrainSession } from './commands.js'
import { resolveHead, verifyEvidence, type TaskFact } from './evidence.js'
import { assertClean, type Candidate, type Entry } from './model.js'
import type { BrainProjects } from './projects.js'

/** Pending model proposals one proposer may keep waiting for the person at a time. */
export const PROPOSALS_PER_PROPOSER = 5

const safePath = z.string().trim().min(1).max(512).refine(p =>
  !/[:\0\\]/.test(p) && p.split('/').every(s => s && s !== '.' && s !== '..' && !/^\.git$/i.test(s)))
export const brainProposeArgs = z.strictObject({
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

/** Who is proposing, as resolved by the host from the caller's token. Never from tool arguments. */
export interface BrainProposer {
  /** Stable key for the per-proposer limit, e.g. `agent:session:<id>`. */
  key: string
  /** Shown to the person on the card. */
  label: string
}

export type ProposalReply = {
  status: 'pending' | 'duplicate' | 'limit' | 'invalid' | 'evidence' | 'rejected' | 'unavailable'
  id?: string
  notice: string
  /** Why the person recently turned down model proposals in this project, newest first. */
  rejections?: { title: string; reason: string }[]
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

// The only write path a model has. Everything lands as `pending`; nothing here can approve,
// rank, scope wider than the proposer's own context, or touch an existing entry.
export class BrainProposals {
  constructor(private readonly projects: BrainProjects, private readonly options: BrainOptions,
    private readonly tasks: (session: BrainSession, commonDir: string) => Promise<TaskFact[]>,
    private readonly changed?: (projectId: string) => void) {}

  async propose(resolve: () => BrainSession, proposer: BrainProposer, input: unknown): Promise<ProposalReply> {
    const parsed = brainProposeArgs.safeParse(input)
    if (!parsed.success) return reply('invalid', '参数无效：需要 kind、title（≤120 字）、body（≤2000 字），evidence 最多 5 条且使用仓库内相对路径。')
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
    // The person wrote these reasons for the proposer. Only model proposals carry them back.
    const rejections = live.filter(e => e.status === 'rejected' && e.sourceType === 'agent' && e.reason)
      .sort((a, b) => b.revisedAt - a.revisedAt).slice(0, REJECTION_FEEDBACK)
      .map(e => ({ title: e.title.slice(0, 120), reason: e.reason! }))
    const secrets = this.options.secrets()
    const feedback = rejections.filter(row => { try { assertClean(row, secrets); return true } catch { return false } })
    const taught = (status: ProposalReply['status'], notice: string, id?: string): ProposalReply => ({
      ...reply(status, notice, id),
      ...(feedback.length ? { rejections: feedback } : {}),
    })
    const title = normal(args.title)
    const same = live.find(e => normal(e.title) === title)
    if (same) return taught('duplicate', duplicateNotice[same.status] ?? '已有同名条目。', same.id)
    if (live.filter(e => e.status === 'pending' && e.proposedBy === proposer.key).length >= PROPOSALS_PER_PROPOSER) {
      return taught('limit', `你已有 ${PROPOSALS_PER_PROPOSER} 条候选在等待本人审核。请等本人处理后再提交新的。`)
    }
    let id: string
    try { id = store.propose(candidate, proposer.key) }
    catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (code === 'brain_credential_rejected') return taught('rejected', '内容疑似包含凭据，已拦截。请去掉敏感信息后再提交。')
      if (code === 'brain_pending_limit') return taught('limit', '项目待审候选已达上限，请等本人处理后再提交。')
      if (code === 'brain_candidate_invalid') return taught('invalid', '候选内容无效。')
      return taught('unavailable', '项目记忆当前不可写。')
    }
    // An exact copy of a rejected or revoked entry resolves to that entry instead of a new row.
    const existing = live.find(e => e.id === id)
    if (existing) return taught('duplicate', duplicateNotice[existing.status] ?? '已有相同条目。', id)
    this.changed?.(store.id)
    return taught('pending', (everywhere ? '已提交为全局偏好候选' : '已提交为候选') + '，等待本人在 AhaStudio 中审核。批准前不会提供给任何模型，也不代表本人同意。', id)
  }
}
