import { existsSync, lstatSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js'
import type { BrainSnapshot } from './snapshot.js'
import type { State } from './model.js'

export class PurgeJournal {
  private readonly file: string
  constructor(private readonly dir: string) {
    this.file = join(dir, 'purge.json')
  }

  get pending() { return existsSync(this.file) }

  begin(id: string) {
    writeFileDurableSync(durableWriteTempPath(this.file), this.file, JSON.stringify({ id }), 0o600)
  }

  // Never restore through an unfinished purge. Remove only Brain-managed replicas.
  finish(db: BrainSnapshot<State>) {
    const { id } = z.strictObject({ id: z.uuid() }).parse(JSON.parse(readFileSync(this.file, 'utf8')))
    const state = db.data
    const primary = join(this.dir, 'brain.json')
    // A revocation naming the purged entry as its replacement carries its ID too.
    const mentions = (p: State['proposals'][number]) => p.targets.some(t => t.id === id) || p.patch?.replacementId === id
    // A candidate restored from the purged entry names it in its source; keep only the short form.
    const restoredFrom = 'restore ' + id
    if (!existsSync(primary) || state.entries.some(e => e.id === id || e.sourceId === restoredFrom) || state.proposals.some(mentions)) {
      db.write({ ...state, revision: state.revision + 1,
        entries: state.entries.filter(e => e.id !== id).map(e => e.sourceId === restoredFrom ? { ...e, sourceId: 'restore ' + id.slice(0, 8) } : e),
        proposals: state.proposals.filter(p => !mentions(p)) }, { allowRetry: true })
    }
    const clean = readFileSync(primary, 'utf8')
    const persisted: State = JSON.parse(clean)
    // The structural checks name the places we know of; the text check catches any other trace
    // (outside `projectId`, which only names the store).
    const { projectId: _project, ...rest } = persisted
    if (persisted.revision !== db.data.revision || persisted.projectId !== state.projectId ||
        persisted.entries.some(e => e.id === id) || persisted.proposals?.some(mentions) || JSON.stringify(rest).includes(id)) {
      throw new Error('brain_purge_incomplete')
    }
    for (const replica of this.affected(id)) unlinkSync(replica)
    if (this.affected(id).length) throw new Error('brain_purge_incomplete')
    const backup = primary + '.bak'
    writeFileDurableSync(durableWriteTempPath(backup), backup, clean, 0o600)
    if (readFileSync(backup, 'utf8') !== clean) throw new Error('brain_purge_incomplete')
    unlinkSync(this.file)
  }

  private affected(id: string) {
    const files = readdirSync(this.dir)
      .filter(name => /^brain\.json\.(?:bak|corrupt-.+|.+\.tmp)$/.test(name) ||
        /^brain\.v\d+(?:-\d+)?\.json(?:\..+\.tmp)?$/.test(name))
      .map(name => join(this.dir, name))
    const dir = join(this.dir, 'brain-backups')
    if (existsSync(dir)) {
      if (!lstatSync(dir).isDirectory()) throw new Error('brain_backup_invalid')
      for (const name of readdirSync(dir)) {
        if (/^brain-.+\.json(?:\..+\.tmp)?$/.test(name)) files.push(join(dir, name))
      }
    }
    // Content fields are serialized before the ID, so a torn replica can hold the body without it.
    // Keep only replicas that parse completely and never mention the ID.
    return files.filter(path => {
      if (!lstatSync(path).isFile()) throw new Error('brain_backup_invalid')
      const text = readFileSync(path, 'utf8')
      try { JSON.parse(text) } catch { return true }
      return text.includes(id)
    })
  }
}
