// Ported from stablyai/orca (9632b2a32d1) src/main/bots/bot-owner-names.ts — MIT. See THIRD_PARTY_NOTICES.md.
// The person's names as this computer knows them, so a memory line that says "Dana picked" or
// "张伟决定" reads as the person deciding. From the account's full name (macOS) and git's global
// user.name, every word of each; none when neither is set, and then only the generic words count.
import { execFile } from 'node:child_process'
import { localTools } from '../local-tools/service.js'

let names: Promise<string[]> | null = null

/** Words a name source can hold that aren't the person's name, or would match too much. */
const NOT_NAMES = new Set(['owner', 'user', 'admin', 'root', 'bot', 'claude', 'codex', 'orca', 'aha', 'ahastudio', 'the', 'test',
  'team', 'dev', 'administrator', 'staff', '用户', '管理员', '测试'])

function output(program: string, args: string[]): Promise<string | null> {
  return new Promise(resolve => {
    try {
      execFile(program, args, { timeout: 5_000, windowsHide: true }, (error, stdout) => {
        resolve(!error && stdout.trim() ? stdout.trim() : null)
      })
    } catch {
      resolve(null)
    }
  })
}

/** Every word of `full` that may be a name: Latin words of three letters or more, Han runs of two or more. */
export function ownerNameWords(full: string): string[] {
  return full.split(/\s+/).filter(part => (/^\p{L}[\p{L}'\u2019-]{2,}$/u.test(part) || /^\p{Script=Han}{2,}$/u.test(part))
    && !NOT_NAMES.has(part.toLowerCase()))
}

/** Read once per process. Logs which sources gave names, never the names. */
export function hostOwnerNames(): Promise<string[]> {
  names ??= (async () => {
    const git = localTools.gitPath()
    const sources = {
      account: process.platform === 'darwin' ? await output('/usr/bin/id', ['-F']) : null,
      git: git ? await output(git, ['config', '--global', 'user.name']) : null,
    }
    const words = Object.values(sources).flatMap(full => (full ? ownerNameWords(full) : []))
    const found = Object.entries(sources).flatMap(([source, full]) => (full ? [source] : []))
    console.info(`[memory] owner names for salvage from: ${found.join(', ') || 'none'}`)
    return [...new Set(words)]
  })()
  const read = names
  // An empty or failed read (a slow or broken source) is tried again next time, never kept.
  const forget = () => { if (names === read) names = null }
  void read.then(found => { if (found.length === 0) forget() }, forget)
  return read
}
