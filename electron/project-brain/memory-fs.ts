// The files auto memory reads and writes, each write guarded against the text it was read as, so
// a person's editor, another conversation or a tidy-up never lose to a stale copy.
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeFileAtomicallyIfUnchanged } from '../persistence/atomic-file-publication.js'

export type MemoryFilesystem = {
  /** Null only when the file is missing; any other failure rejects. */
  readText: (path: string) => Promise<string | null>
  /** Writes `next` only while the file still holds `expected`; false when it changed. */
  replaceText: (path: string, expected: string, next: string) => Promise<boolean>
  /** Writes `text`; with `exclusive` only while the file is missing. */
  writeText: (path: string, text: string, options?: { exclusive?: boolean }) => Promise<boolean>
  makeDirectory: (path: string) => Promise<void>
  /** Bytes and mtime, or null when missing. */
  statFile: (path: string) => Promise<{ size: number; mtimeMs: number } | null>
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

export const nodeMemoryFilesystem: MemoryFilesystem = {
  readText: async path => {
    try { return await readFile(path, 'utf8') } catch (error) {
      if (missing(error)) return null
      throw error
    }
  },
  replaceText: async (path, expected, next) => writeFileAtomicallyIfUnchanged(path, expected, next),
  writeText: async (path, text, options) => {
    await mkdir(dirname(path), { recursive: true })
    if (options?.exclusive) return writeFileAtomicallyIfUnchanged(path, null, text)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await nodeMemoryFilesystem.readText(path)
      if (writeFileAtomicallyIfUnchanged(path, current, text)) return true
    }
    return false
  },
  makeDirectory: async path => { await mkdir(path, { recursive: true }) },
  statFile: async path => {
    try {
      const info = await stat(path)
      return { size: info.size, mtimeMs: info.mtimeMs }
    } catch (error) {
      if (missing(error)) return null
      throw error
    }
  },
}
