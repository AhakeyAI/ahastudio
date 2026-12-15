// Binds a checkout to its project memory by the Git common directory, so every worktree of a
// repository shares one MEMORY.md. Reads and writes the same `projects.json` registry Project Brain
// kept, so existing bindings (and their brain.json for the one-time import) keep their projectId.
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { inspectGitRepo } from '../git/git-service.js'
import { BrainSnapshot } from './snapshot.js'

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
  private readonly db: BrainSnapshot<Registry>

  constructor(root: string, private readonly clock: () => number = Date.now) {
    this.db = new BrainSnapshot<Registry>(join(root, 'projects.json'),
      { version: 1, revision: 0, projects: [], isolated: false }, decodeRegistry)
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
  async bind(cwd: string, register = true): Promise<string | null> {
    const git = await inspectGitRepo(cwd).catch(() => null)
    if (!git?.ok || !git.isGitRepo || !git.commonDir) return null
    const target = projectLocation(git.commonDir)
    if (!target) return null
    const { projects, revision } = this.db.data
    const existing = projects.find(p => p.commonDir === target.commonDir || p.identity === target.identity)
    if (existing) {
      if (existing.commonDir !== target.commonDir || existing.identity !== target.identity) return null
      const now = this.clock()
      if (register && this.ready && now - existing.lastActive >= 60_000) {
        try {
          this.db.write({ ...this.db.data, revision: revision + 1, projects: projects.map(p => p === existing ? { ...p, lastActive: now } : p) })
        } catch { /* Activity stamps are best effort. */ }
      }
      return existing.projectId
    }
    if (!register || !this.ready) return null
    const projectId = randomUUID()
    this.db.write({ ...this.db.data, revision: revision + 1, projects: [...projects, { ...target, projectId, lastActive: this.clock() }] })
    return projectId
  }
}
