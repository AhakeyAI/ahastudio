import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { inspectGitRepo } from '../git/git-service.js'
import { type BrainOptions, type Submission } from './authority.js'
import { captureBaseline, collectSeeds, resolveHead, verifyEvidence, type EvidenceResult, type TaskFact } from './evidence.js'
import { applies, assertClean, platformName, type Entry, type HighImpact, type Scope } from './model.js'
import { BrainProjects } from './projects.js'

export interface BrainSession {
  sessionId: string
  role: 'direct' | 'orchestrator' | 'member'
  cwd: string
  workstreamId?: string
  task?: string
}
export function sessionScope(session: BrainSession, branch?: string): Scope {
  const task = session.task && session.workstreamId ? session.workstreamId + '/' + session.task : undefined
  return { branch, task, platform: process.platform }
}
export interface BrainInvalidation { projectId?: string; id?: string }
// A button only fills in the same /brain command the person could type; `confirm` asks for a
// second click. Previews that issue a confirm code never get a button for `/brain confirm`.
export interface BrainAction { label: string; command: string; confirm?: string }
export interface BrainReceipt {
  quote?: import('../agent-runtime/brain-prompt.js').BrainQuote
  text: string
  batch?: { id: string; items: { id: string; label: string }[] }
  rows?: { text: string; actions: BrainAction[] }[]
  actions?: BrainAction[]
  confirm?: string
  cleared?: boolean
}
const help = [
  '项目记忆 · /brain seed 从当前仓库提取候选（仅本人确认后生效）',
  '/brain propose 标题 | 取舍理由 · 仅创建待审决策，请勿重复 AGENTS.md 通用规则',
  '/brain list active|pending|all · /brain show <id> · /brain history <id>',
  '<id> 可填列表中显示的短 ID（至少 6 位），批次同理',
  '/brain quote <id> · 将一条已核验记忆附到下一条本人消息，发送前再次核验',
  '/brain retitle <id>@r<修订号> <新标题> · 更正索引标题，保留原证据',
  '/brain approve|reject|revoke|verify <id>@r<修订号> · /brain edit <id>@r<修订号> <新正文>',
  '/brain scope <id>@r<修订号> project 或 branch=main platform=win32 task=TASK-1（平台可写 win32/windows、darwin/mac、linux）',
  '/brain rank <id>@r<修订号> <硬约束 0/1> <常驻 0/1> <优先级 0–100>',
  '/brain batch <批次> · /brain select <批次> <勾选的 ID 或 none> · /brain confirm <预览码>',
  '/brain purge <id> · /brain retry · /brain projects · /brain relink <项目 ID>',
  '/brain recover · /brain recover registry',
].join('\n')
const usage = () => { throw new Error('brain_usage') }
const SHORT = 8
// A full UUID passes through untouched; a prefix of at least 6 hex digits must match exactly one ID.
export function resolveBrainId(text: string, ids: Iterable<string>, hideAmbiguity = false, missing = 'brain_missing') {
  if (z.uuid().safeParse(text).success) return text
  if (!/^[0-9a-f]{6}[0-9a-f-]{0,30}$/i.test(text)) return usage()
  const prefix = text.toLowerCase()
  const found = new Set([...ids].filter(id => id.startsWith(prefix)))
  if (found.size > 1) throw new Error(hideAmbiguity ? 'brain_missing' : 'brain_ambiguous_id')
  if (!found.size) throw new Error(missing)
  return [...found][0]!
}
const revisionArg = (text: string) => {
  const m = /^([a-f0-9-]+)@r([1-9]\d*)$/i.exec(text)
  if (!m) return usage()
  return { key: m[1]!, revision: Number(m[2]) }
}
// The shortest prefix (8 digits or more) that no other ID in the store shares.
function shortener(ids: string[]) {
  return (id: string) => {
    let length = SHORT
    while (length < id.length && ids.some(other => other !== id && other.startsWith(id.slice(0, length)))) length++
    return id.slice(0, length)
  }
}
type Short = (id: string) => string
// Rejects names Git would refuse for a branch; a typo that is still a valid name is caught by scopeWarning.
const branchName = /^(?![-/])(?!.*(?:\.\.|\/\/|@\{|\.lock$|[/.]$))[^\s~^:?*[\\\x00-\x1f\x7f]+$/
function parseScope(text: string, workstreamId?: string): Scope {
  if (text === 'project') return {}
  const scope: Scope = {}
  for (const token of text.split(/\s+/)) {
    const m = /^(branch|platform|task)=(\S+)$/.exec(token)
    if (!m || m[1] in scope) return usage()
    if (m[1] === 'platform') {
      const name = platformName(m[2]!)
      if (!name) throw new Error('brain_scope_platform')
      scope.platform = name
    } else if (m[1] === 'branch') {
      if (!branchName.test(m[2]!)) throw new Error('brain_scope_branch')
      scope.branch = m[2]
    } else scope.task = m[2]
  }
  if (scope.task) {
    if (!workstreamId || !/^TASK-\d+$/.test(scope.task)) return usage()
    scope.task = workstreamId + '/' + scope.task
  }
  return scope
}
function scopeWarning(scope: Scope, context: Scope) {
  if (applies(scope, context)) return undefined
  const here = ['分支 ' + (context.branch ?? '无（分离 HEAD）'), '平台 ' + context.platform,
    ...(scope.task ? ['任务 ' + (context.task?.split('/').at(-1) ?? '无')] : [])].join(' · ')
  return '注意：新范围不包含当前会话（' + here + '），本会话之后不会再看到这条记忆。'
}
const statusName: Record<Entry['status'], string> = {
  pending: '待审', confirmed: '已确认', rejected: '已驳回', revoked: '已撤销', superseded: '旧修订',
}
function summary(e: Entry, short: Short) {
  const tags = [e.hardConstraint && '硬约束', e.alwaysOn && '常驻', '优先级 ' + e.priority].filter(Boolean)
  return [e.title, short(e.id) + '@r' + e.revision + ' · ' + (statusName[e.status] ?? e.status), '范围 ' +
    (Object.keys(e.scope).length ? JSON.stringify(e.scope) : '全项目') + ' · ' + tags.join(' · ')].join('\n')
}
function detail(e: Entry, short: Short) {
  return [summary(e, short), e.body, e.sourceType + ' · ' + e.sourceId,
    ...e.evidenceRefs.map(r => [r.commit, r.path, r.symbol, r.task].filter(Boolean).join(' · '))].join('\n')
}
const revisionRef = (e: Entry) => e.id + '@r' + e.revision
const showAction = (id: string): BrainAction => ({ label: '查看', command: '/brain show ' + id })
function entryActions(e: Entry, active: boolean, state?: EvidenceResult['state']): BrainAction[] {
  if (e.status === 'pending') {
    return e.batchId ? [{ label: '打开批次', command: '/brain batch ' + e.batchId }] : [
      { label: '批准', command: '/brain approve ' + revisionRef(e) },
      { label: '驳回', command: '/brain reject ' + revisionRef(e), confirm: '确认驳回' },
    ]
  }
  if (e.status !== 'confirmed') return []
  return [
    ...(active && state === 'verified' ? [{ label: '引用到下一条消息', command: '/brain quote ' + e.id }] : []),
    ...(state === 'review' ? [{ label: '以当前文件为新基线', command: '/brain verify ' + revisionRef(e), confirm: '确认更新基线' }] : []),
    { label: '撤销', command: '/brain revoke ' + revisionRef(e), confirm: '确认撤销' },
  ]
}
function safeReceipt(receipt: BrainReceipt, options: BrainOptions) {
  assertClean(receipt, options.secrets())
  return receipt
}

// The IPC adapter supplies the identity resolver. No model tool can manufacture a submission.
export class BrainCommands {
  private projects?: BrainProjects
  private readonly root?: string
  constructor(projectsOrRoot: BrainProjects | string, private readonly options: BrainOptions,
    private readonly tasks: (session: BrainSession, commonDir: string) => Promise<TaskFact[]>,
    private readonly onInvalidate?: (change: BrainInvalidation) => void) {
    if (typeof projectsOrRoot === 'string') this.root = projectsOrRoot
    else this.projects = projectsOrRoot
  }

  async run(resolve: () => BrainSession, text: string): Promise<BrainReceipt> {
    const submittedAt = (this.options.clock ?? Date.now)()
    const session = resolve()
    const { sessionId, role, cwd } = session
    const current = () => {
      if (!isDeepStrictEqual(resolve(), session)) throw new Error('brain_context_changed')
    }
    const match = /^\/brain(?:[ \t]+([a-z]+)(?:[ \t]+([\s\S]+))?)?$/i.exec(text.trim())
    if (!match) return usage()
    const action = (match[1] ?? 'help').toLowerCase()
    const args = match[2]?.trim() ?? ''
    const [key, ...rest] = args.split(/\s+/)
    const member = role === 'member'
    if (member && !['list', 'show', 'help'].includes(action)) throw new Error('brain_member_read_only')
    if (action === 'help') return { text: member ? '/brain list · /brain show <id>' : help }
    const projects = this.projects ??= new BrainProjects(this.root!, this.options)
    const person = (projectId: string): Submission => {
      current()
      if (role === 'member') throw new Error('brain_member_read_only')
      return { projectId, sessionId, role, origin: 'person', submittedAt }
    }
    const receipt = (text: string, extra?: Partial<BrainReceipt>) => {
      current()
      return safeReceipt({ text, ...extra }, this.options)
    }
    const invalidate = (change: BrainInvalidation = {}) => {
      this.onInvalidate?.(change)
      return { cleared: true } as const
    }
    const route = action === 'confirm' ? projects.confirmationRoute(sessionId, args) : undefined
    if (route && route.kind !== 'store') {
      if (route.kind === 'registry') projects.confirmRecovery(person(route.projectId), args)
      else await projects.confirmRelink(person(route.projectId), cwd, args)
      return receipt('已更新本机项目绑定。', invalidate(route.kind === 'registry' ? {} : { projectId: route.projectId }))
    }
    if (action === 'recover' && args === 'registry') {
      // Recovery must work before the current directory can resolve to a project.
      const projectId = '00000000-0000-0000-0000-000000000000'
      const { code, projects: rows } = projects.previewRecovery(person(projectId))
      return receipt('恢复备份中的项目绑定，请核对所有路径。\n' + rows.map(r => r.projectId + ' · ' + r.commonDir).join('\n'), { confirm: code })
    }
    if (projects.status !== 'ready') throw new Error('brain_registry_' + projects.status)
    if (action === 'projects' && !args) return receipt(projects.list().map(p =>
      [p.projectId, p.commonDir, (p.count ?? '未知') + ' 条', new Date(p.lastActive).toISOString()].join(' · ')).join('\n') || '暂无绑定项目。')
    if (action === 'relink' && z.uuid().safeParse(args).success) {
      const preview = await projects.previewRelink(person(args), cwd)
      return receipt([args, preview.from + ' → ' + preview.to, preview.warning,
        preview.retiringProjectId && '退役空项目 ' + preview.retiringProjectId].filter(Boolean).join('\n'), { confirm: preview.code })
    }

    const repo = await inspectGitRepo(cwd)
    if (!repo.ok || !repo.isGitRepo || !repo.rootPath || !repo.commonDir) throw new Error('brain_no_repo')
    current()
    const store = await projects.open(cwd, !member)
    current()
    if (!store) throw new Error('brain_unbound')
    if (store.status === 'read_only') throw new Error('brain_read_only')
    if (action === 'retry' && !args) {
      if (store.status !== 'purge_pending') return receipt('没有待续清的操作。')
      try { store.retryPurge() } finally { invalidate({ projectId: store.id }) }
      return receipt('已完成续清。', { cleared: true })
    }
    if (store.status === 'purge_pending') throw new Error('brain_purge_pending')
    const context = sessionScope(session, repo.branch ?? undefined)
    const tasks = () => this.tasks(session, repo.commonDir!)
    const ensureBound = async () => {
      if (await projects.open(cwd, false) !== store) throw new Error('brain_context_changed')
      current()
    }
    const allIds = () => store.reviewList().map(e => e.id)
    const names = () => shortener(allIds())
    const visibleIds = () => member ? store.eligible(context).map(e => e.id) : allIds()
    const batchIds = () => store.reviewList().flatMap(e => e.status === 'pending' && e.batchId ? [e.batchId] : [])
    const batch = (id: string) => {
      const short = names()
      const items = store.reviewList().filter(e => e.batchId === id && e.status === 'pending')
        .map(e => ({ id: e.id, label: detail(e, short) }))
      if (!items.length) throw new Error('brain_empty_batch')
      return { id, items }
    }
    if (action === 'propose') {
      const split = args.indexOf('|')
      if (split < 1 || !args.slice(split + 1).trim()) return usage()
      const id = store.proposeDecision(person(store.id), args.slice(0, split).trim(), args.slice(split + 1).trim())
      const entry = store.history(id).at(-1)!
      const short = names()
      const pending = entry.status === 'pending'
      return receipt(detail(entry, short) + (pending ?
        '\n仅为候选。请核对共享范围及理由，确认后点批准或输入 /brain approve ' + short(id) + '@r' + entry.revision : '\n该条目已存在。'),
      { actions: pending ? entryActions(entry, false) : [showAction(id)] })
    }
    if (action === 'seed' && !args) {
      const scan = await collectSeeds(repo.rootPath, await tasks(), this.options.secrets())
      await ensureBound()
      if (!scan.items.length) return receipt('没有可定位的新候选。跳过 ' + scan.skipped + ' 条。')
      const { batchId, ids } = store.seed(person(store.id), scan.items)
      const msg = '新增 ' + ids.length + ' 条待审，跳过 ' + scan.skipped + ' 条，重复 ' + (scan.items.length - ids.length) +
        ' 条。请排除与 AGENTS.md 重复的规则。'
      return ids.length ? receipt(msg, { batch: batch(batchId) }) : receipt(msg + ' 用 /brain list pending 查找待审批次。')
    }
    if (action === 'batch' && args && !/\s/.test(args)) {
      return receipt('勾选要批准的条目。', { batch: batch(resolveBrainId(args, batchIds(), false, 'brain_empty_batch')) })
    }
    if (action === 'list') {
      if (member && args && args !== 'active') throw new Error('brain_member_read_only')
      const revision = store.revision
      const rows = args === 'pending' ? store.reviewList().filter(e => e.status === 'pending') :
        args === 'all' ? store.reviewList() : !args || args === 'active' ? store.eligible(context) : usage()
      const lines: NonNullable<BrainReceipt['rows']> = []
      const facts = member ? await tasks() : []
      const head = member ? await resolveHead(repo.rootPath) : null
      const short = names()
      for (const e of rows.slice(member ? -10 : -100).reverse()) {
        if (member && (await verifyEvidence(repo.rootPath, e, facts, { head })).state !== 'verified') continue
        lines.push({ text: summary(e, short), actions: [showAction(e.id),
          ...(!member && e.batchId && e.status === 'pending' ? [{ label: '打开批次', command: '/brain batch ' + e.batchId }] : [])] })
      }
      if (member) {
        await ensureBound()
        if (revision !== store.revision || store.status !== 'ready') throw new Error('brain_stale')
      }
      const notes = [store.status === 'isolated' && '备份隔离中 · /brain recover',
        !member && lines.length && '列表仅显示存储状态。点查看核验当前依据。',
        !lines.length && '没有匹配的条目。', rows.length > lines.length && '仅展示部分结果。'].filter(Boolean)
      return receipt(notes.join('\n'), lines.length ? { rows: lines } : undefined)
    }
    if (action === 'history' || action === 'show' || action === 'quote') {
      const id = resolveBrainId(args, visibleIds(), member)
      const entries = member ? store.eligible(context).filter(e => e.id === id) : store.history(id)
      const e = entries.at(-1)
      if (!e) throw new Error('brain_missing')
      const short = names()
      if (action === 'history') return receipt(entries.slice(-20).map(row => detail(row, short)).join('\n\n'), { actions: [showAction(id)] })
      const result = await verifyEvidence(repo.rootPath, e, await tasks())
      await ensureBound()
      if (store.history(e.id).at(-1)?.revision !== e.revision) throw new Error('brain_stale')
      if (member && (result.state !== 'verified' || !store.eligible(context).some(row => row.id === e.id))) throw new Error('brain_missing')
      const label = { verified: '依据已核对', unknown: '依据未知', review: '待复核' }[result.state]
      const active = store.eligible(context).some(row => row.id === e.id)
      if (action === 'quote') {
        if (!active || result.state !== 'verified') throw new Error('brain_evidence_unverifiable')
        return receipt('已附到下一条消息，发送时会再次核验。\n' + detail(e, short), {
          quote: { projectId: store.id, sessionId, id, revision: e.revision },
        })
      }
      return receipt([detail(e, short), ...(!active ? ['当前未生效或不适用于本会话'] : []), label, ...result.notes].join('\n'),
        member ? undefined : { actions: [...entryActions(e, active, result.state), { label: '历史', command: '/brain history ' + id }] })
    }
    const user = person(store.id)
    const preview = (op: HighImpact, note?: string) => {
      const p = store.preview(user, op)
      const short = names()
      const message = op.action === 'batch' ? '批准勾选项，其余全部驳回' :
        op.action === 'purge' ? '永久清除该条目、历史与相关备份' :
        op.action === 'recover' ? '恢复隔离的备份，可能缺少撤销记录' : '更新条目设置'
      const rows = p.before.map(e => {
        const decision = op.action === 'batch' ? (op.selected.includes(e.id) ? '【批准】' : '【驳回】') : ''
        return decision + ('title' in e ? summary(e as Entry, short) : short(e.id) + ' · ' + JSON.stringify(e.scope))
      })
      const next = op.action === 'rank' ? '新设置 · 硬约束 ' + (op.hardConstraint ? '开' : '关') +
        ' · 常驻 ' + (op.alwaysOn ? '开' : '关') + ' · 优先级 ' + op.priority :
        op.action === 'expand' ? '新范围 · ' + (Object.keys(op.scope).length ? JSON.stringify(op.scope) : '全项目') : ''
      return receipt([message, ...rows, next, note].filter(Boolean).join('\n\n'), { confirm: p.code })
    }
    if (action === 'recover' && !args) return preview({ action: 'recover' })
    if (action === 'confirm') {
      let confirmed: HighImpact
      try {
        confirmed = store.confirmOperation(user, args)
      } catch (error) {
        if ((store.status as string) === 'purge_pending') invalidate({ projectId: store.id })
        throw error
      }
      return receipt('已确认并保存。', confirmed.action === 'batch' ? undefined :
        invalidate({ projectId: store.id, ...('id' in confirmed ? { id: confirmed.id } : {}) }))
    }
    if (action === 'select' && rest.length) {
      const batchId = resolveBrainId(key, batchIds(), false, 'brain_empty_batch')
      const members = store.reviewList().filter(e => e.batchId === batchId && e.status === 'pending').map(e => e.id)
      const selected = rest.join(' ') === 'none' ? [] : rest.map(id => resolveBrainId(id, members, false, 'brain_invalid_selection'))
      return preview({ action: 'batch', batchId, selected })
    }
    if (action === 'purge') {
      const e = store.history(resolveBrainId(args, allIds())).at(-1)
      if (!e) throw new Error('brain_missing')
      return preview({ action: 'purge', id: e.id, revision: e.revision })
    }
    const typed = revisionArg(key)
    const ref = { id: resolveBrainId(typed.key, allIds()), revision: typed.revision }
    const saved = (extra?: Partial<BrainReceipt>) => receipt('已保存 · ' + names()(ref.id) + '@r' + (ref.revision + 1),
      { actions: [showAction(ref.id)], ...extra })
    const changed = () => invalidate({ projectId: store.id, id: ref.id })
    let warning: string | undefined
    if (action === 'verify' && !rest.length) {
      const e = store.history(ref.id).at(-1)
      if (!e || e.revision !== ref.revision) throw new Error('brain_stale')
      if (e.status !== 'confirmed') throw new Error('brain_confirmed_required')
      const digests = await captureBaseline(repo.rootPath, e, await tasks())
      await ensureBound()
      store.change(user, { action: 'verify', ...ref, digests })
      return receipt('已更新核验基线 · ' + names()(ref.id) + '@r' + (ref.revision + 1), { actions: [showAction(ref.id)], ...changed() })
    }
    if ((action === 'approve' || action === 'reject' || action === 'revoke') && !rest.length) {
      store.change(user, { action, ...ref })
      return saved(action === 'revoke' ? changed() : undefined)
    }
    else if (action === 'edit' && rest.length) store.change(user, { action, ...ref, body: args.slice(key.length).trim() })
    else if (action === 'retitle' && rest.length) store.change(user, { action, ...ref, title: args.slice(key.length).trim() })
    else if (action === 'scope' || action === 'rank') {
      if (action === 'rank' && !/^[01] [01] (?:100|\d{1,2})$/.test(rest.join(' '))) return usage()
      const op = action === 'scope' ? { action: 'scope' as const, ...ref, scope: parseScope(rest.join(' '), session.workstreamId) } :
        { action: 'rank' as const, ...ref, hardConstraint: rest[0] === '1', alwaysOn: rest[1] === '1', priority: Number(rest[2]) }
      warning = op.action === 'scope' ? scopeWarning(op.scope, context) : undefined
      try { store.change(user, op) }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'brain_preview_required') throw error
        return preview(op.action === 'scope' ? { ...op, action: 'expand' } : op, warning)
      }
    } else return usage()
    return receipt(['已保存 · ' + names()(ref.id) + '@r' + (ref.revision + 1), warning].filter(Boolean).join('\n'),
      { actions: [showAction(ref.id)], ...changed() })
  }
}
