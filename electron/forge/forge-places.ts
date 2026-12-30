import { inspectGitRepo } from '../git/git-service.js';
import { remoteRepositories } from './forge-create.js';
import type { ForgeLinkOwner, ForgePlace } from './forge-types.js';

export interface PlaceCandidate { owner: ForgeLinkOwner; cwds: readonly string[] }

const PARALLEL = 6;

/** The conversations and Workstreams that work in a checkout of one of `repos`, and the branch each one is on. */
export async function findPlaces(repos: readonly string[], candidates: readonly PlaceCandidate[], inspect: typeof inspectFolder = inspectFolder): Promise<ForgePlace[]> {
  const wanted = new Set(repos.map(repo => repo.toLowerCase()));
  // Conversations share folders, and each folder costs several Git processes.
  const folders = new Map<string, Awaited<ReturnType<typeof inspectFolder>>>();
  const queue = [...new Set(candidates.flatMap(({ cwds }) => cwds))];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let cwd = queue.shift(); cwd !== undefined; cwd = queue.shift()) folders.set(cwd, await inspect(cwd).catch(() => null));
  }));
  return candidates.flatMap(({ owner, cwds }) => cwds.flatMap((cwd): ForgePlace[] => {
    const folder = folders.get(cwd);
    return folder && [...folder.repos].some(repo => wanted.has(repo)) ? [{ owner, cwd, branch: folder.branch }] : [];
  }));
}

async function inspectFolder(cwd: string): Promise<{ repos: Set<string>; branch: string | null } | null> {
  const repo = await inspectGitRepo(cwd);
  if (!repo.ok || !repo.isGitRepo) return null;
  return { repos: await remoteRepositories(cwd), branch: repo.branch ?? null };
}
