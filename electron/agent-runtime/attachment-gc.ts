import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

// Attachment files the app keeps for conversations: `<root>/<sessionId>/...`. A file is removed only
// when no session claims it any more and the last claim was released (or, never claimed, the file
// was written) longer than the grace period ago. Files of open sessions are never touched.

export const ATTACHMENT_GRACE_MS = 24 * 60 * 60 * 1000;

export interface AttachmentClaimPort {
  attachmentClaims(paths: string[]): Promise<Array<{ path: string; live: boolean; releasedAt: number | null }>>;
  forgetAttachments(paths: string[]): Promise<void>;
}

/** The claim key of a file under `root` (POSIX separators), or null for any path outside it. */
export function attachmentKey(root: string, path: string): string | null {
  const rel = relative(root, path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

async function files(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await files(full));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

async function removeEmpty(dir: string, root: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) await removeEmpty(join(dir, entry.name), root);
  }
  if (dir !== root) await rmdir(dir).catch(() => {});
}

export async function collectAttachments(input: {
  root: string; openSessions: ReadonlySet<string>; claims: AttachmentClaimPort; now: number; graceMs?: number;
}): Promise<{ removed: string[]; kept: number }> {
  const grace = input.graceMs ?? ATTACHMENT_GRACE_MS;
  const cutoff = input.now - grace;
  const removed: string[] = [];
  let kept = 0;
  for (const entry of await readdir(input.root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || input.openSessions.has(entry.name)) continue;
    const dir = join(input.root, entry.name);
    const found = await files(dir);
    const keys = found.map((file) => attachmentKey(input.root, file)!);
    const states = new Map((await input.claims.attachmentClaims(keys)).map((state) => [state.path, state]));
    for (const [index, file] of found.entries()) {
      const key = keys[index]!;
      const state = states.get(key);
      let expired: boolean;
      if (state) expired = !state.live && state.releasedAt !== null && state.releasedAt < cutoff;
      else {
        const written = (await stat(file).catch(() => null))?.mtimeMs;
        expired = written !== undefined && written < cutoff;
      }
      if (!expired) {
        kept++;
        continue;
      }
      await rm(file, { force: true });
      removed.push(key);
    }
    await removeEmpty(dir, input.root);
  }
  if (removed.length) await input.claims.forgetAttachments(removed);
  return { removed, kept };
}
