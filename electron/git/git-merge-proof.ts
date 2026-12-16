import { resolveBranchRefOid, runGitCommand, validateGitRefName } from './git-exec.js';
import { gitWrite, listGitWorktrees } from './git-service.js';
import { gitError } from './git-lock.js';

// M1 deletes only a local branch proved contained by the displayed current HEAD.
export function deleteMergedBranch(input: { cwd: string; identity: string; branch: string; oid: string }) {
  return gitWrite(input, true, async repo => {
    const cwd = repo.rootPath;
    const branch = validateGitRefName(input.branch);
    if (!branch || !repo.head || !repo.branch || branch === repo.branch) return gitError('不能删除当前分支或分离状态下的分支');
    const source = await resolveBranchRefOid(cwd, branch);
    if (!source || source !== input.oid) return gitError('待删除分支已变化');
    const proof = await runGitCommand(['--no-replace-objects', 'merge-base', '--is-ancestor', source, repo.head], { cwd, readOnly: true });
    if (proof.exitCode !== 0) return gitError('无法证明该分支已合入当前分支，已保留');
    const listed = await listGitWorktrees(cwd);
    if (!listed.ok || !listed.worktrees.length || listed.worktrees.some(w => w.branch === branch)) return gitError('工作树占用或状态未知');
    const head = await runGitCommand(['symbolic-ref', '--quiet', 'HEAD'], { cwd, readOnly: true });
    if (head.stdout.trim() !== 'refs/heads/' + repo.branch || await resolveBranchRefOid(cwd, repo.branch) !== repo.head) return gitError('目标分支已变化');
    // Compare both tips in one transaction; another Git client can move either ref.
    const result = await runGitCommand(['update-ref', '--no-deref', '--stdin'], {
      cwd, stdin: 'verify refs/heads/' + repo.branch + ' ' + repo.head + '\ndelete refs/heads/' + branch + ' ' + source + '\n',
    });
    return result.exitCode === 0 ? { ok: true as const } : gitError(result.stderr || '分支删除失败');
  });
}
