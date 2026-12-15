import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { z } from 'zod'
import { inspectGitRepo } from '../git/git-service.js'
import { checkPerson, claimSubmission, Previews, typedCode, type BrainOptions, type PreviewSlots, type Submission } from './authority.js'
import { BrainSnapshot } from './snapshot.js'
import { BrainStore } from './store.js'
import { USER_LAYER_ID } from './model.js'

const registry = z.strictObject({
  version: z.literal(1), revision: z.int().nonnegative(), isolated: z.boolean().default(false),
  projects: z.array(z.strictObject({
    projectId: z.uuid(), commonDir: z.string().min(1), identity: z.string().min(1), lastActive: z.int().nonnegative(),
  })),
})
type Registry = z.infer<typeof registry>
type Location = Pick<Registry['projects'][number], 'commonDir' | 'identity'>

async function locate(cwd: string): Promise<Location | null> {
  const git = await inspectGitRepo(cwd)
  if (!git.ok || !git.isGitRepo || !git.commonDir) return null
  return projectLocation(git.commonDir)
}

export function projectLocation(directory: string): Location | null {
  try {
    const commonDir = realpathSync.native(directory)
    const info = statSync(commonDir, { bigint: true })
    if (!info.isDirectory() || !info.ino) return null
    return { commonDir, identity: [info.dev, info.ino, info.birthtimeNs].join(':') }
  } catch { return null }
}

export function decodeRegistry(raw: unknown, backup: boolean): Registry {
  const data = registry.parse(raw)
  data.isolated ||= backup
  for (const key of ['projectId', 'identity', 'commonDir'] as const) {
    if (new Set(data.projects.map(p => p[key])).size !== data.projects.length) throw new Error('brain_duplicate_binding')
  }
  return data
}

export class BrainProjects {
  private readonly db: BrainSnapshot<Registry>
  private readonly clock: () => number
  private readonly slots: PreviewSlots = new Map()
  private readonly previews = new Previews<{ target: Location; from: Location; sourcePresent: boolean }>(this.slots, 'relink')
  private readonly recovery = new Previews<number>(this.slots, 'registry')

  private readonly stores = new Map<string, BrainStore>()

  constructor(private readonly root: string, private readonly options: BrainOptions) {
    this.clock = options.clock ?? Date.now
    this.db = new BrainSnapshot<Registry>(join(root, 'projects.json'),
      { version: 1, revision: 0, projects: [], isolated: false }, decodeRegistry)
  }

  /** Whether models may propose updates to confirmed entries (the host's `changes` switch). */
  get changes() { return this.options.changes === true }

  /** Whether maintenance proposals, review linking and restoring are on (the host's `maintenance` switch). */
  get maintenance() { return this.options.maintenance === true }

  get status() {
    if (this.db.locked) return 'read_only'
    return this.db.data.isolated ? 'isolated' : 'ready'
  }

  confirmationRoute(sessionId: string, code: string) {
    const slot = this.slots.get(sessionId)
    if (!slot || slot.code !== typedCode(code) || this.clock() - slot.time >= 120_000) throw new Error('brain_preview_invalid')
    return { kind: slot.kind, projectId: slot.projectId }
  }

  previewRecovery(person: Submission) {
    checkPerson(person, person.projectId, this.clock())
    if (this.status !== 'isolated') throw new Error('brain_registry_not_isolated')
    claimSubmission(this.root, person)
    const code = this.recovery.issue(person, this.clock(), this.db.data.revision)
    return { code, projects: structuredClone(this.db.data.projects) }
  }

  confirmRecovery(person: Submission, code: string) {
    const revision = this.recovery.consume(person, this.clock(), code)
    if (this.status !== 'isolated' || revision !== this.db.data.revision) throw new Error('brain_stale')
    claimSubmission(this.root, person)
    this.db.write({ ...this.db.data, revision: revision + 1, isolated: false })
    this.recovery.clear()
  }

  list() {
    if (this.status !== 'ready') return []
    return this.db.data.projects.map(p => ({ ...p, count: this.store(p.projectId).count }))
  }

  private store(projectId: string) {
    let store = this.stores.get(projectId)
    if (!store) {
      store = new BrainStore(this.root, projectId, this.options, () => !this.db.locked, this.slots)
      this.stores.set(projectId, store)
    }
    return store
  }

  /** The person's cross-project preferences; null while the registry cannot be trusted. */
  user() {
    return this.status === 'ready' ? this.store(USER_LAYER_ID) : null
  }

  // Resolve the host's current working directory again before each operation.
  async open(cwd: string, register = true) {
    const id = await this.bind(cwd, register)
    return id && !this.db.locked ? this.store(id) : null
  }

  async bind(cwd: string, register = true) {
    const target = await locate(cwd)
    if (!target || this.status !== 'ready') return null
    const { projects, revision } = this.db.data
    const existing = projects.find(p => p.commonDir === target.commonDir || p.identity === target.identity)
    if (existing) {
      if (existing.commonDir !== target.commonDir || existing.identity !== target.identity) return null
      const now = this.clock()
      if (register && now - existing.lastActive >= 60_000) {
        this.db.write({ ...this.db.data, revision: revision + 1, projects: projects.map(p =>
          p === existing ? { ...p, lastActive: now } : p) })
      }
      return existing.projectId
    }
    if (!register) return null
    const projectId = randomUUID()
    this.db.write({ ...this.db.data, revision: revision + 1, projects: [...projects, { ...target, projectId, lastActive: this.clock() }] })
    return projectId
  }

  private validate(person: Submission, target: Location | null) {
    checkPerson(person, person.projectId, this.clock())
    const { projects } = this.db.data
    const source = projects.find(p => p.projectId === person.projectId)
    if (this.status !== 'ready' || !source || !target) throw new Error('brain_relink_conflict')
    const conflicts = projects.filter(p => p !== source &&
      (p.commonDir === target.commonDir || p.identity === target.identity))
    const empty = conflicts[0]
    if (empty) {
      const store = this.store(empty.projectId)
      if (conflicts.length !== 1 || empty.commonDir !== target.commonDir || empty.identity !== target.identity ||
          store.count !== 0 || store.revision !== 0) throw new Error('brain_relink_conflict')
    }
    if (this.store(source.projectId).status !== 'ready') throw new Error('brain_unavailable')
    const from = { commonDir: source.commonDir, identity: source.identity }
    const sourcePresent = existsSync(source.commonDir)
    return { source, empty, binding: { from, target, sourcePresent } }
  }

  async previewRelink(person: Submission, cwd: string) {
    const { source, empty, binding } = this.validate(person, await locate(cwd))
    claimSubmission(this.root, person)
    const code = this.previews.issue(person, this.clock(), binding)
    return { code, projectId: source.projectId, from: source.commonDir, to: binding.target.commonDir,
      retiringProjectId: empty?.projectId,
      warning: binding.sourcePresent ? '原仓库路径仍存在。重绑会转移全部项目记忆，原路径将失去该绑定。' : null }
  }

  async confirmRelink(person: Submission, cwd: string, code: string) {
    const { source, empty, binding } = this.validate(person, await locate(cwd))
    const expected = this.previews.consume(person, this.clock(), code)
    const { revision, projects } = this.db.data
    if (!isDeepStrictEqual(expected, binding)) throw new Error('brain_relink_stale')
    claimSubmission(this.root, person)
    this.db.write({ ...this.db.data, revision: revision + 1, projects: projects.filter(p => p !== empty).map(p =>
      p === source ? { ...source, ...binding.target, lastActive: this.clock() } : p) })
    for (const p of [source, empty]) {
      if (!p) continue
      this.stores.get(p.projectId)?.retire()
      this.stores.delete(p.projectId)
    }
  }
}
