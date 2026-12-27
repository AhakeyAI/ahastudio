// Binds a checkout to its project memory by the Git common directory, so every worktree of a
// repository shares one MEMORY.md. Bindings live in the Profile's app-state.db.
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { z } from 'zod'
import { inspectLocalWorkspaceDirectory, inspectWorkspaceDirectory } from '../git/workspace-inspect.js'
import { PendingTasks } from '../shared/pending-tasks.js'
import type { AppState } from '../persistence/sqlite/client.js'

const registry = z.object({
  version: z.literal(1), revision: z.int().nonnegative(),
  projects: z.array(z.object({
    projectId: z.uuid(), commonDir: z.string().min(1), identity: z.string().min(1), lastActive: z.int().nonnegative(),
    kind: z.enum(['git', 'folder']).default('git'), folderRoot: z.string().nullable().optional(),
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

function decodeRegistry(raw: unknown): Registry {
  const data = registry.parse(raw)
  for (const key of ['projectId', 'identity', 'commonDir'] as const) {
    if (new Set(data.projects.map(p => p[key])).size !== data.projects.length) throw new Error('memory_duplicate_binding')
  }
  const roots = data.projects.map(p => p.folderRoot).filter(Boolean)
  if (new Set(roots).size !== roots.length) throw new Error('memory_duplicate_binding')
  return data
}

export class MemoryProjects {
  private readonly bindings = new PendingTasks()
  private pending = Promise.resolve()
  private sidebarRoots: string[] = []
  private rootRevision = 0
  private registration = Promise.resolve()

  registerRoots(roots: string[]) {
    this.registration = this.refreshRoots(roots)
    return this.registration
  }

  async bindRegisteredRoot(path: string) {
    await this.registration
    // Registration stores canonical paths. Apply the same safety checks before comparing aliases.
    const item = await inspectLocalWorkspaceDirectory(path, { checkSelectable: true, userData: this.userData })
    if (!item.ok) return null
    const root = item.rootPath
    if (!this.sidebarRoots.includes(root) && this.resolveFolderRoot?.(root) !== root) return null
    return this.bind(root)
  }

  private async refreshRoots(roots: string[]) {
    const revision = ++this.rootRevision
    const accepted: string[] = []
    for (const path of new Set(roots)) {
      if (revision !== this.rootRevision) return
      const item = await inspectLocalWorkspaceDirectory(path, { checkSelectable: true, userData: this.userData })
      if (item.ok) accepted.push(item.rootPath)
    }
    if (revision === this.rootRevision) this.sidebarRoots = accepted
  }

  private constructor(private readonly db: AppState, private data: Registry, private readonly clock: () => number, private readonly resolveFolderRoot?: (cwd: string) => string | null, private readonly userData?: string) {}

  settled() { return this.bindings.settled() }

  static async open(db: AppState, clock: () => number = Date.now, opts: { resolveFolderRoot?: (cwd: string) => string | null; userData?: string } = {}) {
    const data = decodeRegistry({ version: 1, revision: 0, projects: await db.projects() })
    return new MemoryProjects(db, data, clock, opts.resolveFolderRoot, opts.userData)
  }

  private async write(next: Registry, project: Registry['projects'][number]) {
    await this.db.saveProject(project)
    this.data = next
  }

  list() {
    return this.data.projects.map(({ projectId, commonDir, lastActive }) => ({ projectId, commonDir, lastActive }))
  }

  commonDir(projectId: string) {
    return this.data.projects.find(p => p.projectId === projectId)?.commonDir ?? null
  }

  /** The project of `cwd`'s repository; registered on first use unless `register` is false. */
  bind(cwd: string, register = true): Promise<string | null> {
    return this.bindings.track(this.bindWorkspace(cwd, register))
  }

  private async bindWorkspace(cwd: string, register: boolean) {
    await this.registration
    const inspected = await inspectWorkspaceDirectory(cwd, { checkSelectable: true, userData: this.userData }).catch(() => null)
    if (!inspected?.ok) return null
    let target: Location | null
    let kind: 'git' | 'folder'
    let folderRoot: string | null = null
    if (inspected.kind === 'git' && inspected.commonDir) {
      target = projectLocation(inspected.commonDir)
      kind = 'git'
      folderRoot = projectLocation(inspected.rootPath)?.commonDir ?? null
    } else {
      const real = inspected.rootPath
      const nominated = [this.resolveFolderRoot?.(real), ...this.sidebarRoots]
        .filter((root): root is string => {
          if (!root) return false
          const rel = relative(root, real)
          return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
        }).sort((a, b) => b.length - a.length)[0]
      const registered = this.data.projects.filter(p => p.kind === 'folder' &&
        (real === p.commonDir || (() => { const rel = relative(p.commonDir, real); return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) })()))
        .sort((a, b) => b.commonDir.length - a.commonDir.length)[0]
      target = projectLocation(nominated ?? registered?.commonDir ?? real)
      kind = 'folder'
      folderRoot = target?.commonDir ?? null
    }
    if (!target) return null
    const run = this.pending.then(() => this.register(target!, register, kind, folderRoot))
    this.pending = run.then(() => undefined, () => undefined)
    return run
  }

  private async register(target: Location, register: boolean, kind: 'git' | 'folder', folderRoot: string | null) {
    const { projects, revision } = this.data
    const existing = projects.find(p => p.commonDir === target.commonDir || p.identity === target.identity ||
      (kind === 'git' && p.kind === 'folder' && p.folderRoot === folderRoot))
    if (existing) {
      if ((existing.commonDir !== target.commonDir || existing.identity !== target.identity) && !(kind === 'git' && existing.kind === 'folder' && existing.folderRoot === folderRoot)) return null
      if (kind === 'git' && existing.kind === 'folder' && register) {
        const upgraded = { ...existing, ...target, kind, folderRoot, lastActive: this.clock() }
        await this.write({ ...this.data, revision: revision + 1, projects: projects.map(p => p === existing ? upgraded : p) }, upgraded)
        return existing.projectId
      }
      const now = this.clock()
      if (register && now - existing.lastActive >= 60_000) {
        try {
          const updated = { ...existing, lastActive: now }
          await this.write({ ...this.data, revision: revision + 1, projects: projects.map(p => p === existing ? updated : p) }, updated)
        } catch { /* Activity stamps are best effort. */ }
      }
      return existing.projectId
    }
    if (!register) return null
    const projectId = randomUUID()
    const project = { ...target, projectId, kind, folderRoot, lastActive: this.clock() }
    await this.write({ ...this.data, revision: revision + 1, projects: [...projects, project] }, project)
    return projectId
  }
}
