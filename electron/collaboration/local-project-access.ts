import { realpath } from 'node:fs/promises';
import { discoverProject, type StableRepositoryIdentity } from './project-identity.js';
import { normalizeGithubRepository } from './repository-identity.js';
import type { HubEntity } from './protocol.js';
import type { RepositoryIdentity } from './types.js';

export interface ProjectMount {
  path: string;
  commonDirectory: string;
  canonicalUrl?: string;
  repositoryIdentity: StableRepositoryIdentity;
}

export function sameProjectPath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function sameRepositoryIdentity(left: StableRepositoryIdentity, right: StableRepositoryIdentity): boolean {
  return left.provider === right.provider && left.owner === right.owner && left.repo === right.repo &&
    left.initialCommit === right.initialCommit && left.objectFormat === right.objectFormat;
}

export async function inspectProjectMount(project: HubEntity, directory: string): Promise<ProjectMount> {
  const repository = project.repository as RepositoryIdentity | undefined;
  const expected = project.repositoryIdentity as StableRepositoryIdentity | undefined;
  const local = !repository && expected?.provider === 'none';
  if (!local && repository?.provider !== 'github') throw new Error('请选择有可验证身份的 Git 仓库项目');
  const selected = await realpath(directory);
  const result = await discoverProject(selected);
  if (result.status !== 'resolved' || (!local && !result.repository)) {
    throw new Error(local ? '选中目录缺少可核对的 Git 仓库身份' : '选中目录缺少可核对的 GitHub 仓库身份');
  }
  if (!sameProjectPath(selected, result.path)) throw new Error('请选择 Git 仓库根目录');
  if (!local && (!repository || result.repository?.canonicalUrl !== normalizeGithubRepository(repository.canonicalUrl).canonicalUrl)) {
    throw new Error('本机仓库地址与共享项目不符');
  }
  if (expected && !sameRepositoryIdentity(expected, result.repositoryIdentity)) {
    throw new Error('本机 Git 历史与共享项目身份不符');
  }
  return {
    path: result.path, commonDirectory: result.commonDirectory, canonicalUrl: result.repository?.canonicalUrl,
    repositoryIdentity: result.repositoryIdentity,
  };
}
