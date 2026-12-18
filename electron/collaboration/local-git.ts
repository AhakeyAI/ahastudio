import { runGitCommand, type GitCommandOptions } from '../git/git-exec.js';

// Never search for hooks inside a directory writable by a worker.
export const gitGuards = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'fetch.fsckObjects=true', '-c', 'commit.gpgSign=false'];
export const localGitEnv = {
  GIT_DIR: undefined, GIT_COMMON_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined, GIT_SHALLOW_FILE: undefined,
  GIT_GRAFT_FILE: undefined, GIT_NAMESPACE: undefined, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
  GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: undefined, GIT_CONFIG: undefined,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file',
};

export function localGit(args: string[], options: GitCommandOptions) {
  return runGitCommand([...gitGuards, ...args], { ...options, env: { ...localGitEnv, ...options.env } });
}
