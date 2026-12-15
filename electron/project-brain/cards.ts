import type { EvidenceResult } from './evidence.js'
import { platformName, type ChangeProposal, type Entry, type Scope } from './model.js'

// A button only fills in the same /brain command the person could type; `confirm` asks for a
// second click. `fill` puts the command into the composer for the person to finish and send.
// Previews that issue a confirm code never get a button for `/brain confirm`.
export interface BrainAction { label: string; command: string; confirm?: string; fill?: true }

/** Display-only view of one entry revision. Every command still goes through BrainCommands. */
export interface BrainCard {
  id: string
  short: string
  revision: number
  title: string
  body?: string
  kind: string
  status: Entry['status']
  statusLabel: string
  scope: string
  flags: string[]
  tags: string[]
  source: string
  refs: string[]
  evidence?: { state: EvidenceResult['state']; label: string; notes: string[] }
  note?: string
}

/**
 * Display-only view of one change proposal. `revision` is the target revision the decision applies
 * to: every button carries it as `@rN`, so a card shown before the target moved can no longer act.
 */
export interface BrainChangeCard {
  id: string
  short: string
  action: ChangeProposal['action']
  status: ChangeProposal['status']
  statusLabel: string
  revision: number
  target: { id: string; short: string; revision: number; title: string; kind: string; scope: string; flags: string[]; refs: string[] }
  /** Pending: the target now and with the change. Applied: the revisions before and after it. */
  before?: { title: string; body: string }
  after?: { title: string; body: string }
  reason?: string
  basis: string
  source: string
  evidence?: BrainCard['evidence']
  /** Why the card can no longer be approved, or why the person turned it down. */
  note?: string
  /** `update`: the evidence references accepting would add. */
  added?: string[]
  /** `rescope`: the scope now and proposed, and which sessions gain or lose the entry. */
  scope?: ScopeChange
  /** `revoke`: the confirmed entry named as its replacement. */
  replacement?: { id: string; short: string; title: string }
  /** Accepting shows a preview with a six-character code first. */
  preview?: true
}
export interface ScopeChange { before: string; after: string; widens: boolean; gained: string[]; lost: string[] }

/** One row of the composer entry picker. */
export interface BrainPick {
  id: string
  short: string
  revision: number
  title: string
  status: Entry['status']
  statusLabel: string
  active: boolean
  scope: string
  batch?: string
  /** Current values, so a picked edit command starts from what is stored. */
  body?: string
  scopeArgs?: string
  rankArgs?: string
}

export const statusName: Record<Entry['status'], string> = {
  pending: '待审', confirmed: '已确认', rejected: '已驳回', revoked: '已撤销', superseded: '旧修订',
}
const kindName: Record<Entry['kind'], string> = {
  decision: '决策', rejection: '否决方案', preference: '偏好', experience: '经验', pointer: '指引',
}
const platformLabel: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
export const evidenceLabel: Record<EvidenceResult['state'], string> = {
  verified: '依据已核对', unknown: '依据未知', review: '待复核',
}
const taskName = (task: string) => task.split('/').at(-1) ?? task

export function scopeText(scope: Scope) {
  const parts: string[] = []
  if (scope.branch) parts.push('仅 ' + scope.branch + ' 分支')
  if (scope.platform) {
    const name = platformName(scope.platform) ?? scope.platform
    parts.push('仅 ' + (platformLabel[name] ?? name))
  }
  if (scope.task) parts.push('仅任务 ' + taskName(scope.task))
  return parts.join(' · ') || '全项目'
}

/** The `/brain scope` arguments that reproduce `scope`. */
export function scopeArgs(scope: Scope) {
  const tokens = [scope.branch && 'branch=' + scope.branch, scope.platform && 'platform=' + scope.platform,
    scope.task && 'task=' + taskName(scope.task)].filter(Boolean)
  return tokens.join(' ') || 'project'
}

export const rankArgs = (e: Entry) => (e.hardConstraint ? '1' : '0') + ' ' + (e.alwaysOn ? '1' : '0') + ' ' + e.priority

function sourceText(e: Entry) {
  if (e.sourceType === 'person') return '本人提出'
  if (e.sourceType === 'task') return '来自任务 ' + taskName(e.sourceId)
  if (e.sourceType === 'document') return '来自文档 ' + e.sourceId
  if (e.sourceType === 'agent') return '模型提议 · ' + e.sourceId
  return e.sourceType + ' · ' + e.sourceId
}

const scopePart = (key: keyof Scope, value: string) => key === 'branch' ? '分支 ' + value
  : key === 'task' ? '任务 ' + taskName(value) : '平台 ' + (platformLabel[platformName(value) ?? value] ?? value)

/** What moving an entry from `from` to `to` changes: sessions that start and stop seeing it. */
export function scopeChange(from: Scope, to: Scope, widens: boolean): ScopeChange {
  const gained: string[] = []
  const lost: string[] = []
  for (const key of ['branch', 'platform', 'task'] as const) {
    const was = from[key]
    const next = to[key]
    if (was === next) continue
    if (was === undefined) lost.push('不在' + scopePart(key, next!) + '的会话')
    else if (next === undefined) gained.push('不在' + scopePart(key, was) + '的会话')
    else {
      gained.push(scopePart(key, next) + '的会话')
      lost.push(scopePart(key, was) + '的会话')
    }
  }
  return { before: scopeText(from), after: scopeText(to), widens, gained, lost }
}

export const refLabel = (r: Entry['evidenceRefs'][number] | Omit<Entry['evidenceRefs'][number], 'digest'>) =>
  [r.path, r.symbol, r.task && '任务 ' + taskName(r.task), '提交 ' + r.commit.slice(0, 7)].filter(Boolean).join(' · ')

export const changeStatusName: Record<ChangeProposal['status'], string> = {
  pending: '待审', applied: '已采纳', rejected: '已驳回', stale: '已过期',
}
const basisName: Record<ChangeProposal['basis'], string> = {
  user_decision: '模型判断为本人决定', code_fact: '代码事实', inference: '经验推断',
}
const wording = (e: Pick<Entry, 'title' | 'body'>) => ({ title: e.title, body: e.body })

export function changeCard(p: ChangeProposal, short: (id: string) => string, view: {
  target: Entry; revision: number; before?: Pick<Entry, 'title' | 'body'>; after?: Pick<Entry, 'title' | 'body'>
  evidence?: EvidenceResult; note?: string
  added?: string[]; scope?: ScopeChange; replacement?: BrainChangeCard['replacement']; preview?: boolean
}): BrainChangeCard {
  const t = view.target
  const shown = card(t, short)
  return {
    id: p.proposalId, short: short(p.proposalId), action: p.action, status: p.status, statusLabel: changeStatusName[p.status],
    revision: view.revision,
    target: { id: t.id, short: shown.short, revision: t.revision, title: t.title, kind: shown.kind, scope: shown.scope, flags: shown.flags, refs: shown.refs },
    ...(view.before ? { before: wording(view.before) } : {}),
    ...(view.after ? { after: wording(view.after) } : {}),
    ...(p.reason ? { reason: p.reason } : {}),
    basis: basisName[p.basis], source: '模型提议 · ' + p.source,
    ...(view.evidence ? { evidence: { state: view.evidence.state, label: evidenceLabel[view.evidence.state], notes: view.evidence.notes } } : {}),
    ...(view.note ? { note: view.note } : p.status === 'rejected' && p.decision?.reason ? { note: '驳回原因：' + p.decision.reason } : {}),
    ...(view.added?.length ? { added: view.added } : {}),
    ...(view.scope ? { scope: view.scope } : {}),
    ...(view.replacement ? { replacement: view.replacement } : {}),
    ...(view.preview ? { preview: true as const } : {}),
  }
}

export function card(e: Entry, short: (id: string) => string,
  extra: { body?: boolean; evidence?: EvidenceResult; note?: string } = {}): BrainCard {
  return {
    id: e.id, short: short(e.id), revision: e.revision, title: e.title,
    ...(extra.body === false ? {} : { body: e.body }),
    kind: kindName[e.kind] ?? e.kind, status: e.status, statusLabel: statusName[e.status] ?? e.status,
    scope: scopeText(e.scope),
    flags: [e.hardConstraint && '硬约束', e.alwaysOn && '常驻', e.priority > 0 && '优先级 ' + e.priority]
      .filter((flag): flag is string => Boolean(flag)),
    tags: e.tags, source: sourceText(e),
    refs: e.evidenceRefs.map(refLabel),
    ...(extra.evidence ? { evidence: { state: extra.evidence.state, label: evidenceLabel[extra.evidence.state], notes: extra.evidence.notes } } : {}),
    ...(extra.note ? { note: extra.note } : e.status === 'rejected' && e.reason ? { note: '驳回原因：' + e.reason } : {}),
  }
}

/** Composer shortcuts for a confirmed entry: each fills a command prefilled with the stored value. */
export function editActions(e: Entry, short: (id: string) => string): BrainAction[] {
  if (e.status !== 'confirmed') return []
  const ref = short(e.id) + '@r' + e.revision
  return [
    { label: '改正文', command: '/brain edit ' + ref + ' ' + e.body, fill: true },
    { label: '改标题', command: '/brain retitle ' + ref + ' ' + e.title, fill: true },
    { label: '改范围', command: '/brain scope ' + ref + ' ' + scopeArgs(e.scope), fill: true },
    { label: '调优先级', command: '/brain rank ' + ref + ' ' + rankArgs(e), fill: true },
  ]
}

const distance = (a: string, b: string) => {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const next = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = row[j]!
      row[j] = next
    }
  }
  return row[b.length]!
}

/** The known subcommand a mistyped word most likely meant, if any is close enough. */
export function closestAction(word: string, actions: Iterable<string>) {
  if (word.length < 3) return undefined
  let best: { action: string; score: number } | undefined
  for (const action of actions) {
    const score = action.startsWith(word) ? 0 : distance(word, action)
    if (score <= 2 && (!best || score < best.score)) best = { action, score }
  }
  return best?.action
}

/** `/brain 记住 …` without a `|`: the first sentence of the first line becomes the title. */
export function rememberParts(text: string) {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const split = trimmed.indexOf('|')
  if (split > 0 && trimmed.slice(split + 1).trim()) {
    return { title: trimmed.slice(0, split).trim(), body: trimmed.slice(split + 1).trim() }
  }
  const first = trimmed.split(/\r?\n/)[0]!.trim()
  const sentence = /^(.{4,}?)[。！？!?；;](?:\s|$)/u.exec(first)?.[1] ?? /^(.{4,}?)[。！？；]/u.exec(first)?.[1] ?? first
  const title = sentence.length > 80 ? sentence.slice(0, 79) + '…' : sentence
  return { title, body: trimmed }
}
