import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  windowsHide: true, encoding: 'utf8',
}).trim();

export async function createDispatchRepositories(root, { cloneForB = true } = {}) {
  const origin = 'https://github.com/fixture/remote-origin';
  const aRepo = join(root, 'repo-a');
  const bRepo = join(root, 'repo-b');
  const remote = join(root, 'test-origin.git');
  await mkdir(aRepo);
  git(aRepo, 'init', '-q', '-b', 'main');
  await writeFile(join(aRepo, 'test.txt'), 'fixture\n');
  git(aRepo, 'add', 'test.txt');
  git(aRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '-qm', 'Initial');
  git(root, 'clone', '--bare', '-q', aRepo, remote);
  if (cloneForB) git(root, 'clone', '-q', remote, bRepo);
  git(aRepo, 'remote', 'add', 'origin', origin);
  if (cloneForB) git(bRepo, 'remote', 'set-url', 'origin', origin);
  const gitConfig = join(root, 'git-config');
  await writeFile(gitConfig, '[url "' + pathToFileURL(remote).href + '"]\n\tinsteadOf = ' + origin + '\n');
  git(aRepo, 'config', 'user.name', 'Fixture');
  git(aRepo, 'config', 'user.email', 'fixture@local.invalid');
  return { aRepo, bRepo, origin, remote, environment: { GIT_CONFIG_GLOBAL: gitConfig } };
}
