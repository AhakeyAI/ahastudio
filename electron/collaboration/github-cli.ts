import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { augmentedPath, resolveBinaryFromPath } from '../bin-resolve.js';

export type GitHubCli = (args: readonly string[], signal?: AbortSignal) => Promise<string>;

const execute = promisify(execFile);

export const runGitHubCli: GitHubCli = async (args, signal) => {
  const binary = resolveBinaryFromPath('gh');
  if (!binary) throw new Error('GitHub CLI (gh) 未安装或不在 PATH 上。');
  const { stdout } = await execute(binary, [...args], {
    windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024, signal,
    env: { ...process.env, PATH: augmentedPath(), GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
  });
  return stdout.trim();
};

export async function requireGitHubLogin(run: GitHubCli): Promise<void> {
  try {
    await run(['auth', 'status', '--hostname', 'github.com', '--active']);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('GitHub CLI (gh)')) throw error;
    throw new Error('无法验证 GitHub 登录。请在本机终端运行 gh auth login 后再试。');
  }
}
