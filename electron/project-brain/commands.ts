import { join } from 'node:path'
import type { BrainUsage } from './usage.js'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { inspectGitRepo } from '../git/git-service.js'
import { type BrainOptions, type Submission } from './authority.js'
import { card, changeCard, closestAction, editActions, rankArgs, refLabel, rememberParts, scopeArgs, scopeChange, scopeText, statusName,
  type BrainAction, type BrainCard, type BrainChangeCard, type BrainPick } from './cards.js'
import { captureBaseline, collectSeeds, resolveHead, verifyEvidence, type EvidenceResult, type TaskFact } from './evidence.js'
import { addedRefs, applies, assertClean, linkHighImpact, narrows, platformName, USER_LAYER_ID, type Entry, type HighImpact, type Scope } from './model.js'
import { BrainProjects } from './projects.js'
import { fingerprint } from './snapshot.js'
import { isMaintenance, type BrainStore, type ChangeView } from './store.js'

export type { BrainAction, BrainCard, BrainChangeCard, BrainPick } from './cards.js'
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
/** One memory-panel row. `edit` carries the stored values a confirmed entry's edit forms start from. */
export interface BrainOverviewItem {
  card: BrainCard
  active: boolean
  review: boolean
  actions: BrainAction[]
  batch?: string
  /** Who proposed a pending model candidate, for the composer's "new candidates" notice. */
  proposedBy?: string
  /** How often models were given this entry (`shown`), read its body (`read`) or got it quoted. */
  usage?: { shown: number; read: number; quoted: number; dismissed: number; lastAt: number }
  /** In effect, confirmed long ago and not given to any model since: worth a look. */
  idle?: true
  /** From the person's own layer: applies in every project; its commands start with `/brain me`. */
  global?: true
  edit?: {
    ref: string
    scope: { branch?: string; platform?: string; task?: string }
    hardConstraint: boolean
    alwaysOn: boolean
    priority: number
  }
  /**
   * On a review entry: why adopting a listed candidate needs a preview code (a wider reach or an inherited
   * ranking), keyed by candidate id. Candidates without an entry here are adopted after one click.
   */
  linkRisks?: Record<string, string>
}
/** A waiting change proposal in the memory panel. Stale ones stay listed until the next write settles them. */
export interface BrainOverviewChange { change: BrainChangeCard; actions: BrainAction[] }
export interface BrainOverview {
  /** `new`: this repository has no memory yet; the first proposal registers it. */
  status: 'ready' | 'isolated' | 'new'
  notice?: string
  /** `pending` counts candidates and change proposals that can still be approved. */
  counts: { active: number; pending: number; review: number; idle: number; all: number }
  items: BrainOverviewItem[]
  changes?: BrainOverviewChange[]
  /** Maintenance is on: the panel may offer linking a candidate to a review entry and restoring revoked ones. */
  maintenance?: true
}
const OVERVIEW_LIMIT = 200
// `text` stays the complete plain-text receipt. When a receipt carries cards, the renderer shows
// `notice` beside them instead of repeating the same details as text.
export interface BrainReceipt {
  quote?: import('../agent-runtime/brain-prompt.js').BrainQuote
  text: string
  notice?: string
  card?: BrainCard
  batch?: { id: string; items: { id: string; label: string; card?: BrainCard }[] }
  rows?: { text: string; actions: BrainAction[]; card?: BrainCard }[]
  actions?: BrainAction[]
  edits?: BrainAction[]
  confirm?: string
  cleared?: boolean
  /** A change proposal to one confirmed entry, shown as its target before and after. */
  change?: BrainChangeCard
  /** Text the person may want on the clipboard, e.g. exported preferences. Local only. */
  copy?: string
}
const help = [
  '项目记忆 · 输入 /brain 加空格后按提示选择操作，不必记命令',
  '/brain 记住：要记住的内容 · 创建待审决策，本人批准后才生效（请勿重复 AGENTS.md 通用规则）',
  '/brain <关键词> · 搜索记忆标题、正文和标签',
  '/brain seed 从当前仓库提取候选（仅本人确认后生效）',
  '/brain propose 标题 | 取舍理由 · 与「记住」相同，可单独写标题',
  '/brain list active|pending|all · /brain show <id> · /brain history <id>',
  '<id> 可填列表中显示的短 ID（至少 6 位）；@r<修订号> 可省略，默认最新修订',
  '/brain quote <id> · 将一条已核验记忆附到下一条本人消息，发送前再次核验',
  '/brain retitle <id> <新标题> · 更正索引标题，保留原证据',
  '/brain rewrite <id> <新标题> | <新正文> · 一次修订同时改标题和正文；| 的任一侧留空表示保留原文',
  '/brain approve|reject|revoke|verify <id> · /brain edit <id> <新正文>',
  '/brain approve <id> <新标题> | <新正文> · 改后批准；| 的任一侧留空表示保留原文',
  '模型对已确认记忆的修改建议同样用 /brain show|approve|reject <建议 ID> 查看、采纳或驳回；@r<修订号> 指卡片上的目标修订',
  '/brain reject <id> <原因> · 驳回并说明原因（限 200 字），模型之后提议时会看到，从而少提同类候选',
  '/brain scope <id> project 或 branch=main platform=win32 task=TASK-1（平台可写 win32/windows、darwin/mac、linux）',
  '/brain rank <id> <硬约束 0/1> <常驻 0/1> <优先级 0–100>',
  '/brain batch <批次> · /brain select <批次> <勾选的 ID 或 none> · /brain confirm <预览码>',
  '/brain me · 全局偏好（对所有项目生效）：/brain me 记住：内容 · /brain me approve|reject|revoke|edit|retitle|show|history|purge <id>',
  '/brain me approve all · 预览后整批批准你自己写的或导入的待审全局偏好（不含模型提议）',
  '/brain me export · 导出已批准的全局偏好（JSON，可复制到另一台机器） · /brain me import <JSON> · 导入为待审偏好',
  '/brain global <id> · 把一条已确认、无代码依据、项目范围的记忆复制为待审的全局偏好',
  '/brain irrelevant <id> · 告诉宿主这条记忆与刚才的话题无关，之后相关度相同时它会排得更靠后（不改动条目）',
  '模型的维护建议（补充依据、撤销、调整范围）同样用 /brain show|approve|reject 处理；补充依据、撤销和扩大或改变范围需预览码确认，仅缩小范围可直接采纳',
  '/brain link <需复核条目> <待审候选> · 用一条依据已核对的待审候选更新需复核的条目（仅本人）',
  '/brain restore <已撤销条目> · 把已撤销条目的最后内容恢复为待审候选，历史不变',
  '/brain purge <id> · /brain retry · /brain projects · /brain relink <项目 ID>',
  '/brain recover · /brain recover registry',
].join('\n')
const usage = (): never => { throw new Error('brain_usage') }
export const BRAIN_ACTIONS = ['help', 'seed', 'propose', 'list', 'search', 'show', 'history', 'quote', 'retitle', 'approve',
  'reject', 'revoke', 'verify', 'edit', 'scope', 'rank', 'batch', 'select', 'confirm', 'purge', 'retry', 'projects', 'relink',
  'recover', 'me', 'global', 'rewrite', 'irrelevant', 'export', 'import', 'link', 'restore'] as const
const ACTIONS = new Set<string>(BRAIN_ACTIONS)
const WRITES = new Set(['seed', 'propose', 'approve', 'reject', 'revoke', 'edit', 'retitle', 'rewrite', 'verify', 'scope', 'rank', 'confirm', 'retry', 'global', 'irrelevant', 'import', 'link', 'restore'])
// What the person's own layer supports. It has no code evidence, scopes, ranks, seeds or quotes.
const USER_ACTIONS = new Set(['list', 'search', 'show', 'history', 'propose', 'approve', 'reject', 'revoke', 'edit', 'retitle', 'rewrite', 'purge', 'confirm', 'retry', 'export', 'import', 'restore'])
const PREFERENCE_FILE = 'ahastudio-preferences'
const preferenceFile = z.strictObject({
  kind: z.literal(PREFERENCE_FILE), version: z.literal(1),
  entries: z.array(z.strictObject({ title: z.string().trim().min(1).max(200), body: z.string().trim().min(1).max(8192) })).min(1).max(100),
})
const userCommand = (command: string) => command.replace(/^\/brain (?!confirm\b|me\b)/, '/brain me ')
const userActions = (actions: BrainAction[]) => actions
  .filter(action => !/^\/brain (?:quote|verify|scope|rank|global|batch)\b/.test(action.command))
  .map(action => ({ ...action, command: userCommand(action.command) }))
const userCard = (shown: BrainCard): BrainCard => ({ ...shown, scope: '所有项目', flags: ['全局偏好', ...shown.flags] })
function userReceipt(receipt: BrainReceipt): BrainReceipt {
  return {
    ...receipt,
    ...(receipt.card ? { card: userCard(receipt.card) } : {}),
    ...(receipt.actions ? { actions: userActions(receipt.actions) } : {}),
    ...(receipt.edits ? { edits: userActions(receipt.edits) } : {}),
    ...(receipt.rows ? { rows: receipt.rows.map(row => ({ ...row, actions: userActions(row.actions), ...(row.card ? { card: userCard(row.card) } : {}) })) } : {}),
  }
}
const MEMBER_ACTIONS = new Set(['list', 'show', 'help', 'search'])
const REMEMBER = /^(?:记住|记下|remember\b)[\s:：,，]*/iu
export interface ParsedBrainCommand {
  action: string
  args: string
  proposal?: { title: string; body: string }
  unknown?: { word: string; suggestion?: string }
}
// Anything that is not a known subcommand is either `记住 …`, a likely typo of a subcommand, or a search.
export function parseBrainCommand(text: string): ParsedBrainCommand {
  const match = /^\/brain(?:\s+([\s\S]+))?$/i.exec(text.trim())
  if (!match) return usage()
  const words = match[1]?.trim() ?? ''
  const head = /^(\S+)(?:\s+([\s\S]*))?$/.exec(words)
  const word = head?.[1] ?? 'help'
  const action = word.toLowerCase()
  const args = head?.[2]?.trim() ?? ''
  if (ACTIONS.has(action)) return { action, args }
  const remember = REMEMBER.exec(words)
  if (remember) {
    const proposal = rememberParts(words.slice(remember[0].length))
    return proposal ? { action: 'propose', args: '', proposal } : { action: 'propose', args: '' }
  }
  const suggestion = /^[a-z]+$/i.test(word) ? closestAction(action, BRAIN_ACTIONS) : undefined
  if (suggestion) return { action: 'unknown', args, unknown: { word, suggestion } }
  return { action: 'search', args: words }
}
/** True when the command can change stored memory, so cached views must refresh. */
export function isBrainWrite(text: string): boolean {
  try {
    const parsed = parseBrainCommand(text)
    return parsed.action === 'me' ? isBrainWrite('/brain ' + (parsed.args || 'list')) : WRITES.has(parsed.action)
  } catch { return false }
}
const SHORT = 8// A full UUID passes through untouched; a prefix of at least 6 hex digits must match exactly one ID.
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
  const m = /^([a-f0-9-]+)(?:@r([1-9]\d*))?$/i.exec(text)
  if (!m) return usage()
  return { key: m[1]!, revision: m[2] ? Number(m[2]) : undefined }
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
function summary(e: Entry, short: Short) {
  const tags = [e.hardConstraint && '硬约束', e.alwaysOn && '常驻', '优先级 ' + e.priority].filter(Boolean)
  return [e.title, short(e.id) + '@r' + e.revision + ' · ' + (statusName[e.status] ?? e.status), '范围 ' +
    scopeText(e.scope) + ' · ' + tags.join(' · ')].join('\n')
}
function detail(e: Entry, short: Short) {
  return [summary(e, short), e.body, e.sourceType + ' · ' + e.sourceId,
    ...e.evidenceRefs.map(r => [r.commit, r.path, r.symbol, r.task].filter(Boolean).join(' · '))].join('\n')
}
const revisionRef = (e: Entry) => e.id + '@r' + e.revision
const showAction = (id: string): BrainAction => ({ label: '查看', command: '/brain show ' + id })
const restoreActions = (e: Entry, maintenance: boolean): BrainAction[] =>
  maintenance && e.status === 'revoked' ? [{ label: '恢复为待审候选', command: '/brain restore ' + revisionRef(e) }] : []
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
    // Only knowledge that is not about this repository's code can follow the person elsewhere.
    ...(!e.evidenceRefs.length && !Object.keys(e.scope).length ? [{ label: '设为全局偏好…', command: '/brain global ' + e.id }] : []),
  ]
}
/** The card of one change proposal, or undefined once its target is gone. */
export function changeRow(store: BrainStore, c: ChangeView, short: Short, evidence?: EvidenceResult): BrainChangeCard | undefined {
  const p = c.proposal
  const base = p.targets[0]!
  const history = store.history(base.id)
  const latest = history.at(-1)
  if (!latest) return undefined
  if (p.status === 'pending' && c.view?.state === 'ready') {
    const t = c.view.target
    const patch = p.patch!
    const shared = { target: t, revision: t.revision, ...(evidence ? { evidence } : {}) }
    if (p.action === 'rescope') {
      const widens = !narrows(t.scope, patch.scope!)
      return changeCard(p, short, { ...shared, scope: scopeChange(t.scope, patch.scope!, widens), preview: widens })
    }
    if (p.action === 'revoke') {
      const r = patch.replacementId ? store.history(patch.replacementId).at(-1) : undefined
      return changeCard(p, short, { ...shared, before: t, preview: true,
        ...(r ? { replacement: { id: r.id, short: short(r.id), title: r.title } } : {}) })
    }
    const added = addedRefs(patch, t)
    return changeCard(p, short, { ...shared, before: t, after: { title: patch.title ?? t.title, body: patch.body ?? t.body },
      ...(added.length ? { added: added.map(refLabel), preview: true } : {}) })
  }
  if (p.status === 'applied') {
    const at = p.decision!.revision!
    return changeCard(p, short, { target: latest, revision: at, before: history.find(e => e.revision === at - 1),
      after: history.find(e => e.revision === at) })
  }
  // Not yet settled on disk: a read shows what the next write will record.
  const stale = p.status === 'pending' && c.view?.state === 'stale' ? c.view : undefined
  return changeCard(stale ? { ...p, status: 'stale' } : p, short, { target: latest, revision: base.revision,
    before: history.find(e => e.revision === base.revision),
    ...(stale ? { note: '已过期：' + stale.why } : p.status === 'stale' ? { note: '已过期：目标在建议提交后被修改、撤销或设为特殊规则' } : {}) })
}
const changeName: Record<BrainChangeCard['action'], string> = { update: '修改建议', revoke: '撤销建议', rescope: '调整范围建议' }
function changeText(c: BrainChangeCard) {
  return [changeName[c.action] + ' · ' + c.target.title, c.short + ' · ' + c.statusLabel + ' · 目标 ' + c.target.short + '@r' + c.revision,
    ...(c.before && c.after ? ['原标题：' + c.before.title, '新标题：' + c.after.title, '原正文：' + c.before.body, '新正文：' + c.after.body] : []),
    ...(c.added ? ['新增依据：', ...c.added.map(ref => '+ ' + ref)] : []),
    ...(c.scope ? ['范围：' + c.scope.before + ' → ' + c.scope.after,
      ...(c.scope.gained.length ? ['新增覆盖：' + c.scope.gained.join('、')] : []),
      ...(c.scope.lost.length ? ['失去覆盖：' + c.scope.lost.join('、')] : [])] : []),
    ...(c.action === 'revoke' && c.status === 'pending' ? ['采纳后撤销这条记忆，保留历史，之后不再提供给模型' +
      (c.replacement ? '；替代条目：' + c.replacement.short + ' ' + c.replacement.title : '')] : []),
    ...(c.reason ? ['理由：' + c.reason] : []), c.basis + ' · ' + c.source,
    ...(c.preview && c.status === 'pending' ? ['采纳前会显示预览码，需在 2 分钟内输入确认'] : []), ...(c.note ? [c.note] : [])].join('\n')
}
function changeActions(c: BrainChangeCard, maintenance = true): BrainAction[] {
  if (c.status !== 'pending') return [{ label: '查看原条目', command: '/brain show ' + c.target.id }]
  const ref = c.id + '@r' + c.revision
  // With maintenance off a stored maintenance proposal stays viewable and rejectable, never approvable.
  const approvable = (maintenance || (c.action === 'update' && !c.added)) && (c.evidence?.state === 'verified' || !c.target.refs.length)
  return [
    ...(approvable ? [{ label: c.preview ? '预览后采纳' : '采纳', command: '/brain approve ' + ref }] : []),
    { label: '驳回', command: '/brain reject ' + ref, confirm: '确认驳回' },
    { label: '查看原条目', command: '/brain show ' + c.target.id },
  ]
}

/** What adopting `candidate` onto `target` changes beyond its wording, when that needs a preview code. */
function linkNotes(target: Entry, candidate: Entry): string[] {
  const impact = linkHighImpact(target, candidate)
  if (!impact.required) return []
  const reach = scopeChange(candidate.scope, target.scope, impact.widens)
  return [
    ...(impact.widens ? ['范围变宽 · 候选原范围「' + reach.before + '」，并入后按目标的「' + reach.after + '」生效',
      ...(reach.gained.length ? ['新增覆盖 · ' + reach.gained.join('、')] : []),
      ...(reach.lost.length ? ['不再覆盖 · ' + reach.lost.join('、')] : [])] : []),
    ...(impact.elevated ? ['将继承目标的设置 · ' + [target.hardConstraint && '硬约束', target.alwaysOn && '常驻',
      target.priority > 0 && '优先级 ' + target.priority].filter(Boolean).join(' · ')] : []),
    ...(impact.outlives ? ['有效期延长 · 候选原本有到期时间，关联后将沿用目标的有效期'] : []),
  ]
}

const offNote = (c: BrainChangeCard): BrainChangeCard => ({ ...c, note: '维护功能已关闭：可以查看或驳回，暂不能采纳' })

function safeReceipt(receipt: BrainReceipt, options: BrainOptions) {
  assertClean(receipt, options.secrets())
  return receipt
}

const USAGE_ACTIONS = new Set(['propose', 'irrelevant', 'export', 'import', 'list', 'search', 'show', 'history', 'quote', 'retitle', 'rewrite', 'approve', 'reject',
  'revoke', 'verify', 'edit', 'scope', 'rank', 'batch', 'select', 'confirm', 'purge', 'link', 'restore'])
const savedNotice: Record<string, string> = {
  approve: '已批准 · 从下一轮对话起按范围生效', reject: '已驳回', revoke: '已撤销 · 之后不再提供给模型',
  edit: '正文已更新', retitle: '标题已更新', rewrite: '内容已更新', scope: '范围已更新', rank: '设置已更新', verify: '已用当前文件更新核验基线',
}

// The IPC adapter supplies the identity resolver. No model tool can manufacture a submission.
export class BrainCommands {
  private projects?: BrainProjects
  private readonly root?: string
  constructor(projectsOrRoot: BrainProjects | string, private readonly options: BrainOptions,
    private readonly tasks: (session: BrainSession, commonDir: string) => Promise<TaskFact[]>,
    private readonly onInvalidate?: (change: BrainInvalidation) => void,
    private readonly usage?: BrainUsage) {
    if (typeof projectsOrRoot === 'string') this.root = projectsOrRoot
    else this.projects = projectsOrRoot
  }

  async run(resolve: () => BrainSession, text: string): Promise<BrainReceipt> {
    const parsed = parseBrainCommand(text)
    try {
      return await this.execute(resolve, parsed)
    } catch (error) {
      // Point at the one subcommand the person was typing instead of the whole help text.
      if (error instanceof Error && error.message === 'brain_usage' && USAGE_ACTIONS.has(parsed.action)) {
        throw new Error('brain_usage_' + parsed.action)
      }
      throw error
    }
  }

  /** Whether maintenance (`/brain link`, `/brain restore`, maintenance proposals) is on in this host. */
  get maintenance() { return this.projects?.maintenance ?? this.options.maintenance === true }

  /** Picker rows for the composer. Reads only; never registers a project. */
  async entries(resolve: () => BrainSession): Promise<BrainPick[]> {
    const session = resolve()
    const member = session.role === 'member'
    const projects = this.projects ??= new BrainProjects(this.root!, this.options)
    if (projects.status !== 'ready') return []
    const repo = await inspectGitRepo(session.cwd)
    if (!repo.ok || !repo.isGitRepo || !repo.rootPath || !repo.commonDir) return []
    const store = await projects.open(session.cwd, false)
    if (!store || (store.status !== 'ready' && store.status !== 'isolated')) return []
    const context = sessionScope(session, repo.branch ?? undefined)
    const eligible = store.eligible(context)
    const active = new Set(eligible.map(e => e.id))
    const all = store.reviewList()
    let rows = member ? eligible.slice(-10) : all.slice(-200)
    if (member) {
      const facts = await this.tasks(session, repo.commonDir)
      const head = await resolveHead(repo.rootPath)
      const verified: Entry[] = []
      for (const e of rows) if ((await verifyEvidence(repo.rootPath, e, facts, { head })).state === 'verified') verified.push(e)
      rows = verified
    }
    const short = shortener(all.map(e => e.id))
    const batches = [...new Set(all.flatMap(e => e.status === 'pending' && e.batchId ? [e.batchId] : []))]
    const batchShort = shortener(batches)
    const picks = rows.reverse().map((e): BrainPick => ({
      id: e.id, short: short(e.id), revision: e.revision, title: e.title, status: e.status,
      statusLabel: statusName[e.status] ?? e.status, active: active.has(e.id), scope: scopeText(e.scope),
      ...(!member && e.status === 'pending' && e.batchId ? { batch: batchShort(e.batchId) } : {}),
      ...(!member && e.status === 'confirmed' ? { body: e.body, scopeArgs: scopeArgs(e.scope), rankArgs: rankArgs(e) } : {}),
    }))
    if (!isDeepStrictEqual(resolve(), session)) throw new Error('brain_context_changed')
    assertClean(picks, this.options.secrets())
    return picks
  }

  /** Everything the memory panel lists for this session, newest first. Reads only; never registers a project. */
  async overview(resolve: () => BrainSession): Promise<BrainOverview> {
    const session = resolve()
    if (session.role === 'member') throw new Error('brain_member_read_only')
    const projects = this.projects ??= new BrainProjects(this.root!, this.options)
    if (projects.status !== 'ready') throw new Error('brain_registry_' + projects.status)
    const repo = await inspectGitRepo(session.cwd)
    if (!repo.ok || !repo.isGitRepo || !repo.rootPath || !repo.commonDir) throw new Error('brain_no_repo')
    const store = await projects.open(session.cwd, false)
    const current = () => {
      if (!isDeepStrictEqual(resolve(), session)) throw new Error('brain_context_changed')
    }
    const everywhere = this.userItems(projects)
    const on = everywhere.filter(item => item.active).length
    const waiting = everywhere.filter(item => item.card.status === 'pending').length
    if (!store) {
      current()
      const fresh: BrainOverview = { status: 'new', counts: { active: on, pending: waiting, review: 0, idle: 0, all: everywhere.length }, items: everywhere }
      assertClean(fresh, this.options.secrets())
      return fresh
    }
    if (store.status === 'read_only') throw new Error('brain_read_only')
    if (store.status === 'purge_pending') throw new Error('brain_purge_pending')
    const context = sessionScope(session, repo.branch ?? undefined)
    const active = new Set(store.eligible(context).map(e => e.id))
    const all = store.reviewList()
    const short = shortener([...all.map(e => e.id), ...store.changes().map(c => c.proposal.proposalId)])
    const batchShort = shortener([...new Set(all.flatMap(e => e.status === 'pending' && e.batchId ? [e.batchId] : []))])
    const facts = await this.tasks(session, repo.commonDir)
    const head = await resolveHead(repo.rootPath)
    const items: BrainOverviewItem[] = []
    const linkable = all.filter(e => e.status === 'pending' && !e.batchId && e.evidenceRefs.length)
    const risks = (target: Entry) => {
      const found = Object.fromEntries(linkable.flatMap(c => {
        const notes = c.id === target.id ? [] : linkNotes(target, c)
        return notes.length ? [[c.id, notes.join('；')]] : []
      }))
      return Object.keys(found).length ? { linkRisks: found } : {}
    }
    // Entries of the person's own layer are counted under the project that carried them.
    this.usage?.prune(store.id, new Set([...all.map(e => e.id), ...everywhere.map(item => item.card.id)]))
    for (const e of all.slice(-OVERVIEW_LIMIT).reverse()) {
      const evidence = e.status === 'confirmed' ? await this.panelEvidence(repo.rootPath, e, facts, head) : undefined
      const on = active.has(e.id)
      const used = e.status === 'confirmed' ? this.usage?.get(store.id, e.id) : undefined
      items.push({
        ...(used ? { usage: used } : {}),
        ...(on && this.usage?.idle(store.id, e.id, e.confirmedAt ?? e.revisedAt) ? { idle: true as const } : {}),
        card: card(e, short, evidence ? { evidence } : {}), active: on, review: evidence?.state === 'review',
        // Quoting attaches to a composer draft, so it stays a conversation command.
        actions: [...entryActions(e, on, evidence?.state).filter(action => !action.command.startsWith('/brain quote ')),
          ...restoreActions(e, projects.maintenance)],
        ...(e.status === 'pending' && e.batchId ? { batch: batchShort(e.batchId) } : {}),
        ...(e.status === 'pending' && e.sourceType === 'agent' ? { proposedBy: e.sourceId } : {}),
        ...(e.status === 'confirmed' ? { edit: {
          ref: short(e.id) + '@r' + e.revision,
          scope: { ...(e.scope.branch ? { branch: e.scope.branch } : {}), ...(e.scope.platform ? { platform: e.scope.platform } : {}),
            ...(e.scope.task ? { task: e.scope.task.split('/').at(-1)! } : {}) },
          hardConstraint: e.hardConstraint, alwaysOn: e.alwaysOn, priority: e.priority,
        } } : {}),
        ...(projects.maintenance && e.status === 'confirmed' && evidence?.state === 'review' ? risks(e) : {}),
      })
    }
    const changes: BrainOverviewChange[] = []
    for (const c of store.changes().filter(row => row.proposal.status === 'pending').reverse()) {
      const target = c.view?.state === 'ready' ? c.view.target : undefined
      const evidence = target?.evidenceRefs.length ? await this.panelEvidence(repo.rootPath, target, facts, head) : undefined
      const shown = changeRow(store, c, short, evidence)
      if (shown) changes.push({ change: projects.maintenance || !isMaintenance(c.proposal) ? shown : offNote(shown),
        actions: changeActions(shown, projects.maintenance) })
    }
    current()
    if (await projects.open(session.cwd, false) !== store) throw new Error('brain_context_changed')
    const overview: BrainOverview = {
      status: store.status === 'isolated' ? 'isolated' : 'ready',
      ...(store.status === 'isolated' ? { notice: '备份隔离中，记忆暂不生效。可在对话中用 /brain recover 审核。' } : {}),
      counts: {
        active: all.filter(e => active.has(e.id)).length + on,
        pending: all.filter(e => e.status === 'pending').length + waiting + changes.filter(row => row.change.status === 'pending').length,
        review: items.filter(item => item.review).length,
        idle: items.filter(item => item.idle).length,
        all: all.length + everywhere.length,
      },
      // The person's own layer first: it applies whatever the project.
      items: [...everywhere, ...items],
      ...(changes.length ? { changes } : {}),
      ...(projects.maintenance ? { maintenance: true as const } : {}),
    }
    assertClean(overview, this.options.secrets())
    return overview
  }

  // The panel reloads after every change. An entry whose revision, branch head, files and tasks are
  // all as they were last time has the same evidence result; only this local view reuses it, never
  // what a model is given.
  private readonly checked = new Map<string, { stamp: string; result: EvidenceResult }>()
  private async panelEvidence(root: string, e: Entry, facts: TaskFact[], head: string | null) {
    let stamp: string | undefined
    try {
      stamp = [head, ...e.evidenceRefs.map(ref => fingerprint(join(root, ...ref.path.split('/'))) + '@' +
        (ref.task ? facts.find(t => t.key === ref.task)?.status ?? 'none' : ''))].join('|')
    } catch { /* A missing or irregular file is checked the slow way. */ }
    const key = root + '\0' + e.id + '@' + e.revision
    const cached = this.checked.get(key)
    if (stamp && cached?.stamp === stamp) return cached.result
    const result = await verifyEvidence(root, e, facts, { head })
    if (this.checked.size >= 2000) this.checked.clear()
    if (stamp && head) this.checked.set(key, { stamp, result })
    else this.checked.delete(key)
    return result
  }

  /** Panel rows of the person's own layer; their buttons run `/brain me …`. */
  private userItems(projects: BrainProjects): BrainOverviewItem[] {
    const store = projects.user()
    if (!store || store.status !== 'ready') return []
    const rows = store.reviewList()
    const short = shortener(rows.map(e => e.id))
    const now = (this.options.clock ?? Date.now)()
    return rows.slice(-OVERVIEW_LIMIT).reverse().map(e => {
      const active = e.status === 'confirmed' && !(e.expiresAt !== undefined && e.expiresAt <= now)
      return {
        card: userCard(card(e, short)), active, review: false, global: true as const,
        actions: userActions([...entryActions(e, active), ...restoreActions(e, projects.maintenance)]),
        ...(e.status === 'pending' && e.sourceType === 'agent' ? { proposedBy: e.sourceId } : {}),
      }
    })
  }

  private async execute(resolve: () => BrainSession, parsed: ParsedBrainCommand, layer: 'project' | 'user' = 'project'): Promise<BrainReceipt> {
    const userLayer = layer === 'user'
    const submittedAt = (this.options.clock ?? Date.now)()
    const session = resolve()
    const { sessionId, role, cwd } = session
    const current = () => {
      if (!isDeepStrictEqual(resolve(), session)) throw new Error('brain_context_changed')
    }
    const { action, args } = parsed
    const [key, ...rest] = args.split(/\s+/)
    const member = role === 'member'
    if (parsed.unknown) {
      const { word, suggestion } = parsed.unknown
      const fill = '/brain ' + suggestion + (args ? ' ' + args : ' ')
      return safeReceipt({ text: '没有「' + word + '」这个子命令。你是不是想用 /brain ' + suggestion + '？',
        actions: [{ label: '改成 /brain ' + suggestion, command: fill, fill: true }, { label: '查看用法', command: '/brain help' }] }, this.options)
    }
    if (member && !MEMBER_ACTIONS.has(action)) throw new Error('brain_member_read_only')
    if (action === 'help') return { text: member ? '/brain list · /brain show <id> · /brain <关键词> 搜索' : help }
    if (action === 'me') {
      const inner = parseBrainCommand('/brain ' + (args || 'list all'))
      if (userLayer || inner.unknown || !USER_ACTIONS.has(inner.action)) throw new Error('brain_user_layer_action')
      return userReceipt(await this.execute(resolve, inner, 'user'))
    }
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
      // An entry of the person's own layer may have reached sessions of any project.
      this.onInvalidate?.(userLayer ? (change.id ? { id: change.id } : {}) : change)
      return { cleared: true } as const
    }
    const route = action === 'confirm' ? projects.confirmationRoute(sessionId, args) : undefined
    if (route?.kind === 'store' && route.projectId === USER_LAYER_ID && !userLayer) {
      return userReceipt(await this.execute(resolve, parsed, 'user'))
    }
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

    // The person's own layer has no repository: nothing in it carries code evidence.
    const repo = userLayer ? { ok: true as const, isGitRepo: true, rootPath: cwd, commonDir: cwd, branch: undefined }
      : await inspectGitRepo(cwd)
    if (!repo.ok || !repo.isGitRepo || !repo.rootPath || !repo.commonDir) throw new Error('brain_no_repo')
    current()
    const store = userLayer ? projects.user() : await projects.open(cwd, !member)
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
    const tasks = async () => userLayer ? [] : this.tasks(session, repo.commonDir!)
    const ensureBound = async () => {
      if (!userLayer && await projects.open(cwd, false) !== store) throw new Error('brain_context_changed')
      current()
    }
    const allIds = () => store.reviewList().map(e => e.id)
    // Change proposals share the ID space of /brain show, approve and reject; the person's layer has none.
    const changeIds = () => member ? [] : store.changes().map(c => c.proposal.proposalId)
    const names = () => shortener([...allIds(), ...changeIds()])
    // The target's evidence, together with what an update would add: accepting must leave every reference verified.
    const targetEvidence = async (c: ChangeView) => {
      if (c.view?.state !== 'ready') return undefined
      const t = c.view.target
      const refs = [...t.evidenceRefs, ...(c.proposal.patch ? addedRefs(c.proposal.patch, t) : [])]
      return refs.length ? verifyEvidence(repo.rootPath!, { ...t, evidenceRefs: refs }, await tasks()) : undefined
    }
    // The replacement a revocation names must still be the confirmed revision the proposer read, with evidence that holds.
    const checkReplacement = async (c: ChangeView) => {
      const patch = c.proposal.patch
      if (c.proposal.action !== 'revoke' || !patch?.replacementId) return
      const r = store.history(patch.replacementId).at(-1)
      const now = (this.options.clock ?? Date.now)()
      if (!r || r.status !== 'confirmed' || (r.expiresAt !== undefined && r.expiresAt <= now) ||
          (patch.replacementRevision !== undefined && r.revision !== patch.replacementRevision)) throw new Error('brain_replacement_evidence')
      if (r.evidenceRefs.length && (await verifyEvidence(repo.rootPath!, r, await tasks())).state !== 'verified') {
        throw new Error('brain_replacement_evidence')
      }
    }
    // Only an entry whose evidence now says "review" can be relinked. "unknown" is never grounds to replace it.
    const checkLink = async (e: Entry, candidate: Entry) => {
      const facts = await tasks()
      const head = await resolveHead(repo.rootPath!)
      const [was, next] = await Promise.all([verifyEvidence(repo.rootPath!, e, facts, { head }), verifyEvidence(repo.rootPath!, candidate, facts, { head })])
      if (was.state === 'unknown') throw new Error('brain_link_unknown')
      if (was.state !== 'review') throw new Error('brain_link_not_review')
      if (next.state !== 'verified') throw new Error('brain_link_evidence')
    }
    const maintenance = projects.maintenance
    const showChange = async (id: string) => {
      const c = store.changes().find(row => row.proposal.proposalId === id)!
      const evidence = await targetEvidence(c)
      await ensureBound()
      const fresh = store.changes().find(row => row.proposal.proposalId === id)
      if (!fresh || !isDeepStrictEqual(fresh, c)) throw new Error('brain_stale')
      const row = changeRow(store, c, names(), evidence)
      if (!row) throw new Error('brain_missing')
      const shown = maintenance || !isMaintenance(c.proposal) ? row : offNote(row)
      const actions = changeActions(shown, maintenance)
      const edits: BrainAction[] = shown.status === 'pending' && shown.action === 'update' && shown.after && actions.some(a => a.command.startsWith('/brain approve '))
        ? [{ label: '改后采纳', command: '/brain approve ' + shown.short + '@r' + shown.revision + ' ' + shown.after.title + ' | ' + shown.after.body, fill: true }] : []
      return receipt(changeText(shown), { notice: '', change: shown, actions, ...(edits.length ? { edits } : {}) })
    }
    const visibleIds = () => member ? store.eligible(context).map(e => e.id) : allIds()
    const batchIds = () => store.reviewList().flatMap(e => e.status === 'pending' && e.batchId ? [e.batchId] : [])
    const batch = (id: string) => {
      const short = names()
      const items = store.reviewList().filter(e => e.batchId === id && e.status === 'pending')
        .map(e => ({ id: e.id, label: detail(e, short), card: card(e, short) }))
      if (!items.length) throw new Error('brain_empty_batch')
      return { id, items }
    }
    if (action === 'propose') {
      const proposal = parsed.proposal ?? rememberParts(args) ?? usage()
      const id = store.proposeDecision(person(store.id), proposal.title, proposal.body, userLayer ? 'preference' : 'decision')
      const entry = store.history(id).at(-1)!
      const short = names()
      const pending = entry.status === 'pending'
      return receipt(detail(entry, short) + (pending ?
        '\n仅为候选。请核对共享范围及理由，确认后点批准或输入 /brain approve ' + short(id) + '@r' + entry.revision : '\n该条目已存在。'),
      { notice: !pending ? '该条目已存在。' : userLayer ? '已创建待审的全局偏好 · 批准后对所有项目的对话生效' :
        '已创建待审决策 · 核对标题、范围和理由后点批准，批准前不会提供给模型',
        card: card(entry, short), actions: pending ? entryActions(entry, false) : [showAction(id)] })
    }
    if (action === 'seed' && !args) {
      const scan = await collectSeeds(repo.rootPath, await tasks(), this.options.secrets())
      await ensureBound()
      if (!scan.items.length) return receipt('没有可定位的新候选。跳过 ' + scan.skipped + ' 条。')
      const { batchId, ids } = store.seed(person(store.id), scan.items)
      const msg = '新增 ' + ids.length + ' 条待审，跳过 ' + scan.skipped + ' 条，重复 ' + (scan.items.length - ids.length) +
        ' 条。请排除与 AGENTS.md 重复的规则。'
      return ids.length ? receipt(msg, { notice: msg, batch: batch(batchId) }) : receipt(msg + ' 用 /brain list pending 查找待审批次。')
    }
    if (action === 'batch' && args && !/\s/.test(args)) {
      return receipt('勾选要批准的条目。', { notice: '勾选要批准的条目，未勾选的将被驳回。', batch: batch(resolveBrainId(args, batchIds(), false, 'brain_empty_batch')) })
    }
    if (action === 'list' || action === 'search') {
      if (member && action === 'list' && args && args !== 'active') throw new Error('brain_member_read_only')
      const terms = action === 'search' ? args.toLowerCase().split(/\s+/).filter(Boolean) : []
      if (action === 'search' && !terms.length) return usage()
      const matches = (e: Entry) => terms.every(term => [e.title, e.body, ...e.tags].some(v => v.toLowerCase().includes(term)))
      const revision = store.revision
      const rows = action === 'search' ? (member ? store.eligible(context) : store.reviewList()).filter(matches) :
        args === 'pending' ? store.reviewList().filter(e => e.status === 'pending') :
        args === 'all' ? store.reviewList() : !args || args === 'active' ? store.eligible(context) : usage()
      const lines: NonNullable<BrainReceipt['rows']> = []
      const facts = member ? await tasks() : []
      const head = member ? await resolveHead(repo.rootPath) : null
      const short = names()
      for (const e of rows.slice(member ? -10 : -100).reverse()) {
        if (member && (await verifyEvidence(repo.rootPath, e, facts, { head })).state !== 'verified') continue
        lines.push({ text: summary(e, short), card: card(e, short, { body: false }), actions: [showAction(e.id),
          ...(!member && e.batchId && e.status === 'pending' ? [{ label: '打开批次', command: '/brain batch ' + e.batchId }] : [])] })
      }
      if (!member && args === 'pending') {
        for (const c of store.changes().filter(row => row.proposal.status === 'pending')) {
          const shown = changeRow(store, c, short)
          if (shown) lines.push({ text: changeText(shown), actions: [showAction(shown.id)] })
        }
      }
      if (member) {
        await ensureBound()
        if (revision !== store.revision || store.status !== 'ready') throw new Error('brain_stale')
      }
      const notes = [store.status === 'isolated' && '备份隔离中 · /brain recover',
        action === 'search' && lines.length && '搜索「' + args + '」· 找到 ' + lines.length + ' 条',
        !member && lines.length && '列表仅显示存储状态。点查看核验当前依据。',
        !lines.length && (action === 'search' ? '没有匹配「' + args + '」的记忆。' : '没有匹配的条目。'),
        rows.length > lines.length && lines.length > 0 && '仅展示部分结果。'].filter(Boolean)
      const notice = notes.join('\n')
      const remember = !member && action === 'search' && !lines.length
        ? { actions: [{ label: '记住这句话', command: '/brain 记住：' + args, fill: true as const }] } : undefined
      return receipt(notice, lines.length ? { notice, rows: lines } : remember)
    }
    if (action === 'show' && !member && changeIds().length) {
      const id = resolveBrainId(args, [...allIds(), ...changeIds()])
      if (changeIds().includes(id)) return showChange(id)
    }
    if (action === 'history' || action === 'show' || action === 'quote') {
      const id = resolveBrainId(args, visibleIds(), member)
      const entries = member ? store.eligible(context).filter(e => e.id === id) : store.history(id)
      const e = entries.at(-1)
      if (!e) throw new Error('brain_missing')
      const short = names()
      if (action === 'history') {
        const shown = entries.slice(-20)
        return receipt(shown.map(row => detail(row, short)).join('\n\n'), {
          notice: '修订历史 · 共 ' + entries.length + ' 版' + (entries.length > shown.length ? '，显示最近 ' + shown.length + ' 版' : ''),
          rows: shown.reverse().map(row => ({ text: detail(row, short), actions: [], card: card(row, short) })),
          actions: [showAction(id)],
        })
      }
      const result = await verifyEvidence(repo.rootPath, e, await tasks())
      await ensureBound()
      if (store.history(e.id).at(-1)?.revision !== e.revision) throw new Error('brain_stale')
      if (member && (result.state !== 'verified' || !store.eligible(context).some(row => row.id === e.id))) throw new Error('brain_missing')
      const label = { verified: '依据已核对', unknown: '依据未知', review: '待复核' }[result.state]
      const active = store.eligible(context).some(row => row.id === e.id)
      const note = !active ? '当前未生效或不适用于本会话' : undefined
      if (action === 'quote') {
        if (!active || result.state !== 'verified') throw new Error('brain_evidence_unverifiable')
        return receipt('已附到下一条消息，发送时会再次核验。\n' + detail(e, short), {
          notice: '已附到下一条消息，发送时会再次核验。', card: card(e, short, { evidence: result }),
          quote: { projectId: store.id, sessionId, id, revision: e.revision },
        })
      }
      const shown = card(e, short, { evidence: result, ...(note ? { note } : {}) })
      return receipt([detail(e, short), ...(note ? [note] : []), label, ...result.notes].join('\n'),
        member ? { notice: '', card: shown } : { notice: '', card: shown,
          actions: [...entryActions(e, active, result.state),
            ...(maintenance && !userLayer && e.status === 'confirmed' && result.state === 'review'
              ? [{ label: '用新候选更新…', command: '/brain link ' + short(e.id) + '@r' + e.revision + ' ', fill: true as const }] : []),
            ...(maintenance && e.status === 'revoked' ? [{ label: '恢复为待审候选', command: '/brain restore ' + short(e.id) + '@r' + e.revision }] : []),
            { label: '历史', command: '/brain history ' + id }],
          edits: editActions(e, short) })
    }
    if (action === 'global') {
      if (userLayer) return usage()
      const e = store.history(resolveBrainId(args, allIds())).at(-1)
      if (!e) throw new Error('brain_missing')
      if (e.status !== 'confirmed' || e.evidenceRefs.length || Object.keys(e.scope).length) throw new Error('brain_global_ineligible')
      const target = projects.user()
      if (!target || target.status !== 'ready') throw new Error('brain_unavailable')
      // A copy, pending like any candidate: approving it is the person's second, separate step.
      const id = target.proposeDecision(person(target.id), e.title, e.body, 'preference')
      const copy = target.history(id).at(-1)!
      const pending = copy.status === 'pending'
      const notice = pending ? '已复制为待审的全局偏好 · 批准后对所有项目的对话生效，原条目不变' : '全局偏好中已有相同条目。'
      return userReceipt(receipt(notice, { notice, card: card(copy, shortener(target.reviewList().map(row => row.id))),
        actions: pending ? entryActions(copy, false) : [] }))
    }
    const user = person(store.id)
    const preview = (op: HighImpact, note?: string) => {
      const p = store.preview(user, op)
      const short = names()
      const message = op.action === 'batch' ? '批准勾选项，其余全部驳回' :
        op.action === 'approveOwn' ? '批准以下 ' + op.ids.length + ' 条你自己写的或导入的偏好，批准后对所有项目生效' :
        op.action === 'purge' ? '永久清除该条目、历史与相关备份' :
        op.action === 'recover' ? '恢复隔离的备份，可能缺少撤销记录' :
        op.action === 'link' ? '用候选 ' + short(op.candidateId) + ' 的内容更新 ' + short(op.id) + '，候选随后关闭' : '更新条目设置'
      const rows = p.before.map(e => {
        const decision = op.action === 'batch' ? (op.selected.includes(e.id) ? '【批准】' : '【驳回】') : ''
        return decision + ('title' in e ? summary(e as Entry, short) : short(e.id) + ' · ' + JSON.stringify(e.scope))
      })
      const next = op.action === 'rank' ? '新设置 · 硬约束 ' + (op.hardConstraint ? '开' : '关') +
        ' · 常驻 ' + (op.alwaysOn ? '开' : '关') + ' · 优先级 ' + op.priority :
        op.action === 'expand' ? '新范围 · ' + scopeText(op.scope) : ''
      return receipt([message, ...rows, next, note].filter(Boolean).join('\n\n'), { confirm: p.code })
    }
    if (action === 'recover' && !args) return preview({ action: 'recover' })
    if (action === 'confirm') {
      let confirmed: HighImpact
      let previewed: HighImpact | undefined
      try { previewed = store.previewed(user, args) } catch { /* confirmOperation reports the same failure. */ }
      if (previewed?.action === 'link') {
        const op = previewed
        const recheck = async () => {
          const e = store.history(op.id).at(-1)
          const candidate = store.history(op.candidateId).at(-1)
          if (!e || !candidate) throw new Error('brain_missing')
          if (e.revision !== op.revision || candidate.revision !== op.candidateRevision) throw new Error('brain_stale')
          await checkLink(e, candidate)
        }
        try {
          await recheck()
          await ensureBound()
          await recheck()
        } catch (error) {
          // A code whose entries no longer qualify is used up: the person previews again.
          if (error instanceof Error && error.message !== 'brain_context_changed') store.dropPreview(user, args)
          throw error
        }
      }
      if (previewed?.action === 'change') {
        // Evidence is checked again at confirmation: the files may have moved since the preview.
        const proposalId = previewed.proposalId
        const checkEvidence = async () => {
          const c = store.changes().find(row => row.proposal.proposalId === proposalId)
          if (!c) throw new Error('brain_missing')
          const result = await targetEvidence(c)
          if (result && result.state !== 'verified') throw new Error('brain_change_evidence')
          await checkReplacement(c)
        }
        try {
          await checkEvidence()
          await ensureBound()
          await checkEvidence()
        } catch (error) {
          // A code whose evidence no longer holds is used up: the person previews again.
          if (error instanceof Error && ['brain_change_evidence', 'brain_replacement_evidence', 'brain_missing'].includes(error.message)) store.dropPreview(user, args)
          throw error
        }
      }
      try {
        confirmed = store.confirmOperation(user, args)
      } catch (error) {
        if ((store.status as string) === 'purge_pending') invalidate({ projectId: store.id })
        throw error
      }
      if (confirmed.action === 'approveOwn') return receipt('已批准 ' + confirmed.ids.length + ' 条全局偏好，从下一轮对话起生效。')
      if (confirmed.action === 'link') {
        const latest = store.history(confirmed.id).at(-1)
        const short = names()
        return receipt('已用候选 ' + short(confirmed.candidateId) + ' 更新 ' + short(confirmed.id) + '@r' + (confirmed.revision + 1), {
          notice: '已更新需复核的条目 · 候选已并入，原历史保留', actions: [showAction(confirmed.id)],
          ...(latest ? { card: card(latest, short) } : {}), ...invalidate({ projectId: store.id, id: confirmed.id }),
        })
      }
      if (confirmed.action === 'change') {
        const latest = store.history(confirmed.id).at(-1)
        const short = names()
        return receipt('已采纳 · ' + short(confirmed.id) + '@r' + (confirmed.revision + 1), {
          notice: latest?.status === 'revoked' ? '已撤销 · 之后不再提供给模型，历史保留' : '已采纳 · 从下一轮对话起按范围生效',
          actions: [showAction(confirmed.id)], ...(latest ? { card: card(latest, short) } : {}),
          ...invalidate({ projectId: store.id, id: confirmed.id }),
        })
      }
      return receipt('已确认并保存。', confirmed.action === 'batch' ? undefined :
        invalidate({ projectId: store.id, ...('id' in confirmed ? { id: confirmed.id } : {}) }))
    }
    if (action === 'select' && rest.length) {
      const batchId = resolveBrainId(key!, batchIds(), false, 'brain_empty_batch')
      const members = store.reviewList().filter(e => e.batchId === batchId && e.status === 'pending').map(e => e.id)
      const selected = rest.join(' ') === 'none' ? [] : rest.map(id => resolveBrainId(id, members, false, 'brain_invalid_selection'))
      return preview({ action: 'batch', batchId, selected })
    }
    if (action === 'irrelevant') {
      if (userLayer || !this.usage) return usage()
      const mine = projects.user()?.reviewList() ?? []
      const id = resolveBrainId(args, [...allIds(), ...mine.map(e => e.id)])
      const e = store.history(id).at(-1) ?? mine.find(row => row.id === id)
      if (!e || e.status !== 'confirmed') throw new Error('brain_confirmed_required')
      this.usage.record(store.id, [id], 'dismissed')
      const notice = '已记下：「' + (e.title.length > 40 ? e.title.slice(0, 39) + '…' : e.title) + '」与刚才的话题无关。条目没有改动，之后相关度相同时它会排得更靠后。'
      return receipt(notice, { notice, actions: [{ label: '撤销这条记忆', command: (mine.includes(e) ? '/brain me revoke ' : '/brain revoke ') + e.id, confirm: '确认撤销' }] })
    }
    if (action === 'purge') {
      const e = store.history(resolveBrainId(args, allIds())).at(-1)
      if (!e) throw new Error('brain_missing')
      return preview({ action: 'purge', id: e.id, revision: e.revision })
    }
    if (action === 'approve' && args === 'all') {
      // One preview for the person's own candidates; the layer of a project is reviewed entry by entry.
      if (!userLayer) return usage()
      const ids = store.reviewList().filter(e => e.status === 'pending' && !e.batchId && e.sourceType === 'person').map(e => e.id).slice(0, 100)
      if (!ids.length) return receipt('没有可以整批批准的待审偏好。模型提议的候选需要逐条审核。')
      return preview({ action: 'approveOwn', ids })
    }
    if (action === 'export' || action === 'import') {
      // Only the person's own layer travels: project memory belongs with its repository.
      if (!userLayer) return usage()
      if (action === 'export') {
        if (args) return usage()
        const entries = store.eligible({}).map(e => ({ title: e.title, body: e.body }))
        if (!entries.length) return receipt('还没有已批准的全局偏好可以导出。')
        const copy = JSON.stringify({ kind: PREFERENCE_FILE, version: 1, entries }, null, 2)
        const notice = '已导出 ' + entries.length + ' 条已批准的全局偏好。复制后在另一台机器上用 /brain me import 粘贴导入。'
        return receipt(notice + '\n' + copy, { notice, copy })
      }
      let parsed: z.infer<typeof preferenceFile>
      try { parsed = preferenceFile.parse(JSON.parse(args)) } catch { throw new Error('brain_import_invalid') }
      const { added, existing } = store.importPreferences(person(store.id), parsed.entries)
      const notice = '已导入 ' + added + ' 条待审偏好' + (existing ? '，另有 ' + existing + ' 条已存在' : '') + '。逐条批准后才会生效。'
      return receipt(notice, { notice, actions: [{ label: '查看待审', command: '/brain list pending' },
        ...(added > 1 ? [{ label: '整批批准…', command: '/brain approve all' }] : [])] })
    }
    // The person's decision on a change proposal. Accepting writes the target's next revision.
    const decideChange = async (proposalId: string, revision: number | undefined, text: string) => {
      const c = store.changes().find(row => row.proposal.proposalId === proposalId)!
      if (c.proposal.status === 'stale' || c.view?.state === 'stale') throw new Error('brain_change_stale')
      if (c.proposal.status !== 'pending' || c.view?.state !== 'ready') throw new Error('brain_change_decided')
      const target = c.view.target
      if ((revision ?? target.revision) !== target.revision) throw new Error('brain_stale')
      const decision = { proposalId, revision: target.revision }
      if (action === 'reject') {
        if (text.length > 200) throw new Error('brain_invalid_change')
        store.decideChange(user, { ...decision, accept: false, ...(text ? { reason: text } : {}) })
        const decided = store.changes().find(row => row.proposal.proposalId === proposalId)
        const shown = decided && changeRow(store, decided, names())
        const notice = '已驳回修改建议 · 原条目不变' + (text ? ' · 原因会在模型之后提议时提供给它' : '')
        return receipt(notice, { notice, actions: [showAction(target.id)], ...(shown ? { change: shown } : {}) })
      }
      let wording: { title?: string; body?: string } = {}
      if (text) {
        const split = text.indexOf('|')
        if (split < 0) return usage()
        const title = text.slice(0, split).trim()
        const body = text.slice(split + 1).trim()
        if (!title && !body) return usage()
        wording = { ...(title ? { title } : {}), ...(body ? { body } : {}) }
      }
      // The person approves what the target says now, so its evidence must still hold.
      const checkEvidence = async () => {
        const result = await targetEvidence(c)
        if (result && result.state !== 'verified') throw new Error('brain_change_evidence')
        await checkReplacement(c)
      }
      if (c.proposal.action !== 'update' && text) return usage()
      await checkEvidence()
      await ensureBound()
      // Nothing awaits between this final check and the synchronous decision below.
      await checkEvidence()
      let result: ReturnType<BrainStore['decideChange']>
      try { result = store.decideChange(user, { ...decision, accept: true, ...wording }) }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'brain_preview_required') throw error
        // Added evidence, a revocation or a wider scope: show exactly what will be written, then a code.
        const p = store.preview(user, { action: 'change', proposalId, id: target.id, revision: target.revision, ...wording })
        const row = changeRow(store, store.changes().find(r => r.proposal.proposalId === proposalId)!, names(), await targetEvidence(c))
        const shown = row && wording.title === undefined && wording.body === undefined ? row
          : row && { ...row, after: { title: wording.title ?? row.after!.title, body: wording.body ?? row.after!.body } }
        return receipt(['确认' + (c.proposal.action === 'revoke' ? '撤销' : c.proposal.action === 'rescope' ? '调整范围' : '补充依据并修改') +
          '，请在 2 分钟内输入预览码', ...(shown ? [changeText(shown)] : [])].join('\n\n'),
        { notice: '预览 · 核对后输入 /brain confirm <预览码>，确认时会再次核验依据', confirm: p.code, ...(shown ? { change: shown } : {}) })
      }
      const latest = store.history(result.targetId).at(-1)
      const short = names()
      return receipt('已采纳修改 · ' + short(result.targetId) + '@r' + result.revision, {
        notice: '已采纳修改 · 从下一轮对话起按范围生效', actions: [showAction(result.targetId)],
        ...(latest ? { card: card(latest, short) } : {}), ...invalidate({ projectId: store.id, id: result.targetId }),
      })
    }
    if (action === 'link' || action === 'restore') {
      if (!maintenance) throw new Error('brain_maintenance_off')
      if (!key || (action === 'link' ? rest.length !== 1 : rest.length) || (action === 'link' && userLayer)) return usage()
      const at = (text: string) => {
        const typedRef = revisionArg(text)
        const found = resolveBrainId(typedRef.key, allIds())
        const latest = store.history(found).at(-1)
        if (!latest) throw new Error('brain_missing')
        if (typedRef.revision !== undefined && typedRef.revision !== latest.revision) throw new Error('brain_stale')
        return latest
      }
      const e = at(key)
      if (action === 'restore') {
        const restored = store.restore(user, { id: e.id, revision: e.revision })
        const entry = store.history(restored).at(-1)!
        const short = names()
        const fresh = entry.status === 'pending'
        return receipt(detail(entry, short) + '\n' + (fresh ? '已恢复为待审候选，原条目历史不变。批准后才会再次生效。' : '已有相同的待审候选。'), {
          notice: fresh ? '已恢复为待审候选 · 原历史不变，批准后才会再次生效' : '已有相同的待审候选。',
          card: card(entry, short), actions: fresh ? entryActions(entry, false) : [showAction(restored)] })
      }
      const candidate = at(rest[0]!)
      if (e.status !== 'confirmed') throw new Error('brain_confirmed_required')
      if (candidate.status !== 'pending' || candidate.batchId) throw new Error('brain_pending_required')
      if (!candidate.evidenceRefs.length) throw new Error('brain_link_evidence')
      await checkLink(e, candidate)
      await ensureBound()
      await checkLink(e, candidate)
      const notes = linkNotes(e, candidate)
      if (notes.length) {
        // The candidate's wording would reach further, or carry a ranking it never had: show it, then a code.
        const shown = preview({ action: 'link', id: e.id, revision: e.revision, candidateId: candidate.id, candidateRevision: candidate.revision }, notes.join('\n'))
        return { ...shown, notice: '预览 · ' + notes[0] + ' · 核对后输入 /brain confirm <预览码>，确认时会再次核验依据' }
      }
      const revision = store.linkCandidate(user, { id: e.id, revision: e.revision, candidateId: candidate.id, candidateRevision: candidate.revision })
      const latest = store.history(e.id).at(-1)
      const short = names()
      return receipt('已用候选 ' + short(candidate.id) + ' 更新 ' + short(e.id) + '@r' + revision, {
        notice: '已更新需复核的条目 · 候选已并入，原历史保留', actions: [showAction(e.id)],
        ...(latest ? { card: card(latest, short) } : {}), ...invalidate({ projectId: store.id, id: e.id }),
      })
    }
    if (!key) return usage()
    const typed = revisionArg(key)
    const decides = action === 'approve' || action === 'reject'
    const id = resolveBrainId(typed.key, decides ? [...allIds(), ...changeIds()] : allIds())
    if (decides && changeIds().includes(id)) return decideChange(id, typed.revision, args.slice(key.length).trim())
    // Without @rN the person means the revision they can see now: the latest one.
    const revision = typed.revision ?? store.history(id).at(-1)?.revision ?? usage()
    const ref = { id, revision }
    const after = (notice: string, extra?: Partial<BrainReceipt>) => {
      const latest = store.history(ref.id).at(-1)
      const short = names()
      return receipt(['已保存 · ' + short(ref.id) + '@r' + (ref.revision + 1), extra?.notice].filter(Boolean).join('\n'), {
        actions: [showAction(ref.id)], ...extra,
        notice: [notice, extra?.notice].filter(Boolean).join('\n'),
        ...(latest ? { card: card(latest, short) } : {}),
      })
    }
    const changed = () => invalidate({ projectId: store.id, id: ref.id })
    let warning: string | undefined
    if (action === 'verify' && !rest.length) {
      const e = store.history(ref.id).at(-1)
      if (!e || e.revision !== ref.revision) throw new Error('brain_stale')
      if (e.status !== 'confirmed') throw new Error('brain_confirmed_required')
      const digests = await captureBaseline(repo.rootPath, e, await tasks())
      await ensureBound()
      store.change(user, { action: 'verify', ...ref, digests })
      const latest = store.history(ref.id).at(-1)
      return receipt('已更新核验基线 · ' + names()(ref.id) + '@r' + (ref.revision + 1), { actions: [showAction(ref.id)],
        notice: savedNotice.verify, ...(latest ? { card: card(latest, names()) } : {}), ...changed() })
    }
    if ((action === 'approve' || action === 'reject' || action === 'revoke') && !rest.length) {
      store.change(user, { action, ...ref })
      return after(savedNotice[action]!, action === 'revoke' ? changed() : undefined)
    }
    if (action === 'approve') {
      const text = args.slice(key.length).trim()
      const split = text.indexOf('|')
      if (split < 0) return usage()
      const title = text.slice(0, split).trim()
      const body = text.slice(split + 1).trim()
      if (!title && !body) return usage()
      store.change(user, { action, ...ref, ...(title ? { title } : {}), ...(body ? { body } : {}) })
      return after('已按你的修改批准 · 从下一轮对话起按范围生效')
    }
    if (action === 'reject') {
      store.change(user, { action, ...ref, reason: args.slice(key.length).trim() })
      return after('已驳回 · 原因会在模型之后提议时提供给它')
    }
    else if (action === 'edit' && rest.length) store.change(user, { action, ...ref, body: args.slice(key.length).trim() })
    else if (action === 'retitle' && rest.length) store.change(user, { action, ...ref, title: args.slice(key.length).trim() })
    else if (action === 'rewrite' && rest.length) {
      const text = args.slice(key.length).trim()
      const split = text.indexOf('|')
      const title = split < 0 ? '' : text.slice(0, split).trim()
      const body = split < 0 ? '' : text.slice(split + 1).trim()
      if (!title && !body) return usage()
      if (body) store.change(user, { action: 'edit', ...ref, body, ...(title ? { title } : {}) })
      else store.change(user, { action: 'retitle', ...ref, title })
    }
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
    return after(savedNotice[action] ?? '已保存', { ...(warning ? { notice: warning } : {}), ...changed() })
  }
}
