import { open, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** `unknown`: this CLI's skill folders are not known here, or could not be read. */
export type CliSkillStatus = 'installed' | 'missing' | 'unknown';

const MAX_ENTRIES = 1_000;
const HEAD_BYTES = 4_096;

const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const absent = (error: unknown) => code(error) === 'ENOENT' || code(error) === 'ENOTDIR';

/** The person's own skill folders; null for a CLI whose folders are not known. */
function skillFolders(cliId: string, home: string, env: NodeJS.ProcessEnv): string[] | null {
  if (cliId === 'codex') return [join(env.CODEX_HOME || join(home, '.codex'), 'skills'), join(home, '.agents', 'skills')];
  if (cliId === 'claude') return [join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'skills')];
  return null;
}

/** The `name` in a SKILL.md's front matter; null when there is no such file. */
async function skillName(folder: string): Promise<string | null> {
  let file;
  try {
    file = await open(join(folder, 'SKILL.md'), 'r');
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    const front = /^\uFEFF?---\r?\n([\s\S]*?)(?:\r?\n---|$)/.exec(buffer.toString('utf8', 0, bytesRead))?.[1] ?? '';
    return /^name:[ \t]*["']?([^"'\r\n#]+)/m.exec(front)?.[1]?.trim() ?? null;
  } finally {
    await file.close();
  }
}

/** Whether a skill is in the person's own folders of one CLI. Skills of a repository or a plugin are not looked at. */
export async function cliSkillStatus(cliId: string, skill: string, options: { home?: string; env: NodeJS.ProcessEnv }): Promise<CliSkillStatus> {
  const folders = skillFolders(cliId, options.home ?? homedir(), options.env);
  if (!folders) return 'unknown';
  let unreadable = false;
  for (const folder of folders) {
    let names: string[] = [];
    try {
      names = await readdir(folder);
    } catch (error) {
      if (!absent(error)) unreadable = true;
      continue;
    }
    if (names.length > MAX_ENTRIES) unreadable = true;
    // The folder is usually named after the skill, but only the front matter decides.
    names = [...names].sort((a, b) => Number(b === skill) - Number(a === skill)).slice(0, MAX_ENTRIES);
    for (const name of names) {
      try {
        if (await skillName(join(folder, name)) === skill) return 'installed';
      } catch {
        unreadable = true;
      }
    }
  }
  return unreadable ? 'unknown' : 'missing';
}
