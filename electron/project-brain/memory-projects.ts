// Binds a checkout to its project memory by the Git common directory, so every worktree of a
// repository shares one MEMORY.md. SQLite bindings are isolated from the file-backed registry.
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { inspectGitRepo } from '../git/git-service.js'
import { PendingTasks } from '../shared/pending-tasks.js'
import { BrainSnapshot } from './snapshot.js'
import type { AppState } from '../persistence/sqlite/client.js'

const registry = z.object({
  version: z.literal(1), revision: z.int().nonnegative(), isolated: z.boolean().default(false),
  projects: z.array(z.object({
    projectId: z.uuid(), commonDir: z.string().min(1), identity: z.string().min(1), lastActive: z.int().nonnegative(),
  }).passthrough()),
}).passthrough()
type Registry = z.infer<typeof registry>
type Location = { commonDir: string; identity: string }

export function projectLocation(directory: string): Location | null {
  try {
    const commonDir = realpathSync.native(directory)
    const info = statSync(commonDir, { bigint: true })
    if (!info.isDirectory() || !info.ino) return null
    return { commonDir, identity: [info.dev, info.ino, info.birthtimeNs].join(':') }
  } catch { return null }
}

function decodeRegistry(raw: unknown, backup: boolean): Registry {
  const data = registry.parse(raw)
  data.isolated ||= backup
  for (const key of ['projectId', 'identity', 'commonDir'] as const) {
    if (new Set(data.projects.map(p => p[key])).size !== data.projects.length) throw new Error('memory_duplicate_binding')
  }
  return data
}

export class MemoryProjects {
  private readonly bindings = new PendingTasks()
  private readonly db: { data: Registry; locked: boolean; write: (value: Registry, project: Registry['projects'][number]) => void | Promise<void> }
  private pending = Promise.resolve()

  constructor(root: string, private readonly clock: () => number = Date.now, sql?: { db: AppState; data: Registry }) {
    if (sql) {
      this.db = { data: sql.data, locked: false, write: async (next, project) => {
        await sql.db.saveProject(project)
        this.db.data = next
      } }
    } else {
      const file = new BrainSnapshot<Registry>(join(root, 'projects.json'),
        { version: 1, revision: 0, projects: [], isolated: false }, decodeRegistry)
      this.db = { get data() { return file.data }, get locked() { return file.locked }, write: next => file.write(next) }
    }
  }

  settled() { return this.bindings.settled() }

  static async open(db: AppState) {
    const data = decodeRegistry({ version: 1, revision: 0, projects: await db.projects() }, false)
    return new MemoryProjects('', Date.now, { db, data })
  }

  /** Writable only when the registry was read cleanly (not from a backup, not from a newer build). */
  get ready() { return !this.db.locked && !this.db.data.isolated }

  list() {
    return this.db.data.projects.map(({ projectId, commonDir, lastActive }) => ({ projectId, commonDir, lastActive }))
  }

  commonDir(projectId: string) {
    return this.db.data.projects.find(p => p.projectId === projectId)?.commonDir ?? null
  }

  /** The project of `cwd`'s repository; registered on first use unless `register` is false. */
  bind(cwd: string, register = true): Promise<string | null> {
    return this.bindings.track(this.bindRepo(cwd, register))
  }

  private async bindRepo(cwd: string, register: boolean) {
    const git = await inspectGitRepo(cwd).catch(() => null)
    if (!git?.ok || !git.isGitRepo || !git.commonDir) return null
    const target = projectLocation(git.commonDir)
    if (!target) return null
    const run = this.pending.then(() => this.register(target, register))
    this.pending = run.then(() => undefined, () => undefined)
    return run
  }

  private async register(target: Location, register: boolean) {
    const { projects, revision } = this.db.data
    const existing = projects.find(p => p.commonDir === target.commonDir || p.identity === target.identity)
    if (existing) {
      if (existing.commonDir !== target.commonDir || existing.identity !== target.identity) return null
      const now = this.clock()
      if (register && this.ready && now - existing.lastActive >= 60_000) {
        try {
          const updated = { ...existing, lastActive: now }
          await this.db.write({ ...this.db.data, revision: revision + 1, projects: projects.map(p => p === existing ? updated : p) }, updated)
        } catch { /* Activity stamps are best effort. */ }
      }
      return existing.projectId
    }
    if (!register || !this.ready) return null
    const projectId = randomUUID()
    const project = { ...target, projectId, lastActive: this.clock() }
    await this.db.write({ ...this.db.data, revision: revision + 1, projects: [...projects, project] }, project)
    return projectId
  }
}
