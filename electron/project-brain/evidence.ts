import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join, relative, isAbsolute, sep } from 'node:path'
import { runGitCommand } from '../git/git-exec.js'
import { assertClean, draft, type Candidate, type Entry } from './model.js'
import { fingerprint } from './snapshot.js'

export type TaskFact = { key: string; id: string; title: string; status: string; paths?: string[] }
export type EvidenceResult = { state: 'verified' | 'review' | 'unknown'; notes: string[]; issue?: string }
const limit = 512 * 1024
const git = (root: string, args: string[]) => runGitCommand(args, {
  cwd: root, maxBytes: limit, readOnly: true, timeoutMs: 5000, env: { GIT_NO_LAZY_FETCH: '1', GIT_LITERAL_PATHSPECS: '1' },
})
const hash = (s: string) => createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex')
const safePath = (path: string) => path.length <= 512 && !/[:\\\x00-\x1f]/.test(path) &&
  path.split('/').every(p => p && p !== '.' && p !== '..' && !/^\.git$/i.test(p))
const document = /^(?:docs\/.*(?:adr|design|architecture|decision|设计|决策).*|adr\/.+)\.md$/i
const code = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|swift|cpp|c|h|cs|rb|vue|svelte|css|html)$/i

async function trackedText(root: string, commit: string, path: string) {
  const blob = await git(root, ['show', '--no-textconv', '--no-ext-diff', commit + ':' + path])
  if (blob.exitCode || blob.exitCode === null || blob.truncated || blob.stdout.includes('\0')) return null
  return blob.stdout
}

const meaningful = (line: string) => /[\p{L}\p{N}]/u.test(line)
const lineSet = (text: string) => new Set(text.split(/\r?\n/).map(line => line.trim()).filter(meaningful))

// Commit objects are immutable, so facts derived from a full commit id stay valid for the life of
// the process. Only successful reads are kept: timeouts, missing objects and failed ancestry checks
// can change after a fetch and are always asked again.
class Lru<V> {
  private readonly items = new Map<string, { value: V; weight: number }>()
  private total = 0
  constructor(private readonly maxItems: number, private readonly maxWeight = Infinity) {}
  get(key: string) {
    const hit = this.items.get(key)
    if (!hit) return undefined
    this.items.delete(key)
    this.items.set(key, hit)
    return hit
  }
  set(key: string, value: V, weight = 1) {
    if (weight > this.maxWeight) return
    const old = this.items.get(key)
    if (old) { this.total -= old.weight; this.items.delete(key) }
    this.items.set(key, { value, weight })
    this.total += weight
    for (const [first, item] of this.items) {
      if (this.items.size <= this.maxItems && this.total <= this.maxWeight) break
      this.items.delete(first)
      this.total -= item.weight
    }
  }
  clear() { this.items.clear(); this.total = 0 }
}
const digests = new Lru<string>(2048)
const anchors = new Lru<Set<string> | null>(512, 8 * 1024 * 1024)
const ancestors = new Lru<true>(4096)
export function clearEvidenceCache() {
  digests.clear()
  anchors.clear()
  ancestors.clear()
}
const factKey = (...parts: string[]) => parts.join('\0')

async function trackedDigest(root: string, commit: string, path: string) {
  const key = factKey(root, commit, path)
  const hit = digests.get(key)
  if (hit) return hit.value
  const text = await trackedText(root, commit, path)
  if (text === null) return null
  const digest = hash(text)
  digests.set(key, digest)
  return digest
}

export async function resolveHead(root: string) {
  const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  const id = head.stdout.trim()
  return head.exitCode === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) ? id : null
}

// Exit code of `git merge-base --is-ancestor`: 0 yes, 1 no, anything else unreadable.
async function ancestry(root: string, commit: string, head: string | null) {
  const key = head && factKey(root, head, commit)
  if (key && ancestors.get(key)) return 0
  const result = await git(root, ['merge-base', '--is-ancestor', commit, head ?? 'HEAD'])
  if (key && result.exitCode === 0) ancestors.set(key, true)
  return result.exitCode
}

// The content a pointer vouches for: lines the commit added to this path, or the whole tracked
// file when the commit did not touch it (seeds anchored at HEAD). null means only an exact
// baseline match can verify the ref, e.g. a pure deletion or an unreadable diff.
async function anchorLines(root: string, commit: string, path: string) {
  const key = factKey(root, commit, path)
  const hit = anchors.get(key)
  if (hit) return hit.value
  const diff = await git(root, ['show', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--format=', '-U0', '--diff-merges=first-parent', commit, '--', path])
  if (diff.exitCode || diff.exitCode === null || diff.truncated) return null
  let lines: Set<string> | null
  if (!diff.stdout.trim()) {
    const original = await trackedText(root, commit, path)
    if (original === null) return null
    lines = lineSet(original)
  } else {
    lines = new Set<string>()
    let inHunk = false
    for (const raw of diff.stdout.split('\n')) {
      if (raw.startsWith('@@')) inHunk = true
      else if (raw.startsWith('diff --git ')) inHunk = false
      else if (inHunk && raw.startsWith('+')) {
        const line = raw.slice(1).replace(/\r$/, '').trim()
        if (meaningful(line)) lines.add(line)
      }
    }
  }
  if (!lines.size) lines = null
  anchors.set(key, lines, 64 + [...lines ?? []].reduce((sum, line) => sum + line.length, 0))
  return lines
}
async function currentText(root: string, path: string, observed?: Map<string, string>) {
  if (!safePath(path)) throw new Error('invalid_path')
  const base = await realpath(root)
  let file = base
  for (const segment of path.split('/')) {
    file = join(file, segment)
    if ((await lstat(file)).isSymbolicLink()) throw new Error('link')
  }
  const rel = relative(base, await realpath(file))
  const info = await lstat(file)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) ||
      !info.isFile() || info.size > limit) throw new Error('unavailable')
  const before = fingerprint(file)
  const text = await readFile(file, 'utf8')
  if (before !== fingerprint(file) || (observed?.has(file) && observed.get(file) !== before)) {
    throw new Error('changed_during_read')
  }
  observed?.set(file, before)
  if (text.includes('\0')) throw new Error('binary')
  return text
}

export type VerifyOptions = { signal?: AbortSignal; observed?: Map<string, string>; head?: string | null }
// Never turn ancestry into a completion claim. The status belongs to this checkout, not the store.
export async function verifyEvidence(root: string, entry: Entry, tasks: TaskFact[],
  { signal, observed, head }: VerifyOptions = {}): Promise<EvidenceResult> {
  const result: EvidenceResult = { state: 'verified', notes: [] }
  const mark = (state: EvidenceResult['state'], note: string, issue = note) => {
    if (state === 'review' || result.state === 'verified') {
      result.state = state
      if (state !== 'verified') result.issue = issue
    }
    result.notes.push(note)
  }
  if (!entry.evidenceRefs.length) {
    if (entry.kind === 'pointer' || entry.kind === 'experience') mark('unknown', '缺少可核验的证据')
    else mark('verified', '依据本人确认的决策，无代码断言')
  }
  if (entry.evidenceRefs.length && head === undefined) head = await resolveHead(root)
  for (const ref of entry.evidenceRefs) {
    signal?.throwIfAborted()
    const tag = ref.commit.slice(0, 10) + ' · ' + ref.path
    try {
      const history = await ancestry(root, ref.commit, head ?? null)
      if (history !== 0) {
        const shallow = await git(root, ['rev-parse', '--is-shallow-repository'])
        if (history === 1 && shallow.stdout.trim() === 'false') mark('review', tag + ' 不属于当前分支历史', '提交不在当前分支历史中')
        else mark('unknown', tag + ' 历史不完整或提交不可读', '历史不完整或提交不可读')
      } else {
        mark('verified', tag + ' 已在当前分支历史中')
        signal?.throwIfAborted()
        const originalDigest = await trackedDigest(root, ref.commit, ref.path)
        if (originalDigest === null) {
          mark('unknown', '无法读取提交中的文件')
        } else {
          const current = await currentText(root, ref.path, observed)
          const currentDigest = hash(current)
          const expectedDigest = ref.digest ?? originalDigest
          if (ref.symbol && !current.includes(ref.symbol)) {
            mark('review', '当前文件或符号与核验基线不符，需复核')
          } else if (currentDigest === expectedDigest) {
            mark('verified', currentDigest === originalDigest
              ? '当前文件与提交一致，未验证运行行为'
              : '当前文件与已核验基线一致，未验证运行行为')
          } else {
            // Unrelated edits elsewhere in the file must not retire the pointer; edits to the
            // anchored lines, reverts and deletions still do.
            signal?.throwIfAborted()
            const lines = await anchorLines(root, ref.commit, ref.path)
            const present = lineSet(current)
            if (lines && [...lines].every(line => present.has(line))) {
              mark('verified', '文件在核验基线后另有改动，该提交引入的内容仍在，未验证运行行为')
            } else {
              mark('review', '当前文件或符号与核验基线不符，需复核')
            }
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') mark('review', tag + ' 当前文件已删除', '当前文件已删除')
      else mark('unknown', tag + ' 当前工作树无法安全核验', '当前工作树无法安全核验')
    }
    signal?.throwIfAborted()
    if (ref.task) {
      const fact = tasks.find(t => t.key === ref.task)
      if (!fact) mark('unknown', '当前工作流没有对应任务记录')
      else mark(fact.status === 'canceled' ? 'review' : 'verified', fact.id + ' 当前状态 ' + fact.status, '关联任务已取消')
    }
  }
  return result
}

// Re-baseline an existing confirmed entry against the current checkout without altering its anchors.
export async function captureBaseline(root: string, entry: Entry, tasks: TaskFact[]): Promise<string[]> {
  if (!entry.evidenceRefs.length) throw new Error('brain_invalid_change')
  const head = await resolveHead(root)
  const baseline: string[] = []
  for (const ref of entry.evidenceRefs) {
    if (await ancestry(root, ref.commit, head) !== 0) throw new Error('brain_evidence_unverifiable')
    if (await trackedDigest(root, ref.commit, ref.path) === null) throw new Error('brain_evidence_unverifiable')
    let current: string
    try { current = await currentText(root, ref.path) }
    catch { throw new Error('brain_evidence_unverifiable') }
    if (ref.symbol && !current.includes(ref.symbol)) throw new Error('brain_evidence_unverifiable')
    if (ref.task) {
      const fact = tasks.find(t => t.key === ref.task)
      if (!fact || fact.status === 'canceled') throw new Error('brain_evidence_unverifiable')
    }
    baseline.push(hash(current))
  }
  return baseline
}

// Subjects that record housekeeping, not a decision worth the person's review time.
const routine = /^(?:Merge (?:branch|pull request|remote-tracking|tag)\b|revert\b|wip\b|bump\b|release\b|v?\d+\.\d+\.\d+)|^(?:chore|docs?|tests?|style|ci|build)(?:\([^)]*\))?!?:/i
const trailer = /^(?:[A-Za-z-]+: .+|Generated with .+)$/
const decisionLine = /^(?:[-*#> ]*)(?:\*\*)?(?:决策|取舍|否决|原因|理由|Decision|Rationale|Rejected)(?:\*\*)?\s*[:： ]/i
const DOC_EXCERPTS = 3

/**
 * The first paragraph of each commit message body: where authors write why. A merge without a
 * body of its own speaks through the tip of the branch it merged.
 */
async function commitReasons(root: string) {
  const reasons = new Map<string, string>()
  const merged = new Map<string, string>()
  const log = await git(root, ['log', '-240', '--no-show-signature', '--format=%H%x00%P%x00%b%x1e', 'HEAD'])
  if (log.exitCode !== 0 || log.truncated) return reasons
  for (const record of log.stdout.split('\x1e')) {
    const [commit, parents, body] = record.replace(/^\s+/, '').split('\0')
    if (!commit) continue
    const tip = parents?.split(' ')[1]
    if (tip) merged.set(commit, tip)
    const paragraph = (body ?? '').split(/\r?\n\s*\r?\n/)
      .map(part => part.split(/\r?\n/).filter(line => !trailer.test(line.trim())).join(' ').trim())
      .find(part => part.length >= 12)
    if (paragraph) reasons.set(commit, paragraph.replace(/\s+/g, ' ').slice(0, 600))
  }
  for (const [commit, tip] of merged) {
    const reason = reasons.get(tip)
    if (reason && !reasons.has(commit)) reasons.set(commit, reason)
  }
  return reasons
}

// Bound collection to committed metadata. Never ingest task notes, diff bodies or untracked files.
export async function collectSeeds(root: string, tasks: TaskFact[], secrets: readonly string[]) {
  const log = await git(root, ['log', '-48', '--no-show-signature', '--first-parent', '--diff-merges=first-parent',
    '--diff-filter=ACMRT', '--no-renames', '--name-only', '-z', '--format=%x00%H%x00%s', 'HEAD'])
  if (log.exitCode !== 0 || log.truncated) throw new Error('brain_history_unavailable')
  const items: Candidate[] = []
  let skipped = 0
  function add(item: Candidate) {
    try {
      assertClean(item, secrets)
      const parsed = draft.safeParse(item)
      if (parsed.success) { items.push(parsed.data); return }
    } catch { /* Only the skipped count crosses IPC. */ }
    skipped++
  }
  const reasons = await commitReasons(root)
  const commits = log.stdout.split(/\0(?=[0-9a-f]{40}(?:[0-9a-f]{24})?\0)/)
  const head = commits[1]?.split('\0')[0]
  const headCache = new Map<string, string | null>()
  async function readHead(path: string) {
    if (!head) return null
    if (!headCache.has(path)) headCache.set(path, await trackedText(root, head, path))
    return headCache.get(path)!
  }
  for (const record of commits) {
    const [commit, raw, ...files] = record.split('\0')
    if (!commit || !raw) continue
    const title = raw.trim().slice(0, 196)
    if (routine.test(title)) { skipped++; continue }
    const paths = files.map(p => p.replace(/^\n/, '')).filter(p => safePath(p) && !/(^|\/)(?:setup-notes\/|AGENTS\.md$|README\b)/i.test(p))
    const ranked = [
      ...paths.filter(p => code.test(p) && !/(^|\/)(tests?|fixtures)\//.test(p)),
      ...paths.filter(p => document.test(p)),
      ...paths.filter(p => code.test(p) && /(^|\/)(tests?|fixtures)\//.test(p)),
    ]
    let path: string | undefined
    let baseline: string | null = null
    for (const candidate of ranked.slice(0, 6)) {
      const text = await readHead(candidate)
      if (text !== null) {
        path = candidate
        baseline = text
        break
      }
    }
    if (!path || baseline === null) { skipped++; continue }
    const matches: string[] = title.match(/\bTASK-\d+\b/g) ?? []
    const task = tasks.find(t => matches.includes(t.id))
    const tags = /permission|auto[_ -]?(?:review|mode|first)|权限/i.test(title) ? ['权限', 'Auto'] : []
    // Prefer the author's own explanation; a bare subject is only a lead to where something changed.
    add({ title, kind: 'pointer', body: reasons.get(commit) ?? '历史变更线索 · ' + title, sourceType: task ? 'task' : 'git',
      sourceId: task?.key ?? commit, scope: {}, tags,
      evidenceRefs: [{ commit, path, digest: hash(baseline), ...(task ? { task: task.key } : {}) }] })
  }
  if (head) {
    // Task numbers repeat across workstreams. Only use host-scoped tasks with a tracked repo link.
    const linked = tasks.filter(t => t.paths?.length && !items.some(i => i.sourceId === t.key)).slice(-12)
    for (const task of linked) {
      const path = task.paths?.find(p => safePath(p) && (code.test(p) || document.test(p)) &&
        !/(^|\/)(?:setup-notes\/|AGENTS\.md$|README\b)/i.test(p))
      if (!path) { skipped++; continue }
      const text = await readHead(path)
      if (!text) { skipped++; continue }
      add({ title: task.title.slice(0, 196), kind: 'pointer', body: task.id + ' · ' + task.title,
        sourceType: 'task', sourceId: task.key, scope: {}, tags: [task.id],
        evidenceRefs: [{ commit: head, path, task: task.key, digest: hash(text) }] })
    }
    const docs = await git(root, ['ls-tree', '-r', '-z', '--name-only', head, '--', 'docs', 'adr'])
    for (const path of docs.stdout.split('\0').filter(p => safePath(p) && document.test(p)).slice(0, 8)) {
      const text = await readHead(path)
      const excerpts = (text?.split(/\r?\n/) ?? []).filter(line => decisionLine.test(line) && line.length > 12 && !/AGENTS\.md/i.test(line))
        .slice(0, DOC_EXCERPTS)
      if (!text || !excerpts.length) { skipped++; continue }
      for (const excerpt of excerpts) {
        // The decision itself is the title a later search has to find; the file is only its source.
        const statement = excerpt.replace(decisionLine, '').replace(/\*\*/g, '').trim() || excerpt.trim()
        add({ title: statement.length > 80 ? statement.slice(0, 79) + '…' : statement, body: excerpt.trim() + '\n出自 ' + path.slice(-180),
          kind: 'decision', sourceType: 'document', sourceId: path, scope: {}, tags: ['设计'],
          evidenceRefs: [{ commit: head, path, digest: hash(text) }] })
      }
    }
  }
  // Written decisions first, then task records, then commit leads: review time goes to the best candidates.
  const rank = (item: Candidate) => item.sourceType === 'document' ? 0 : item.sourceType === 'task' ? 1 : 2
  items.sort((a, b) => rank(a) - rank(b))
  return { items, skipped }
}
