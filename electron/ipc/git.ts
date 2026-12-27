import { branchOutcomeDiff, compareBranches } from '../git/git-compare.js';
import { generateGitMessage } from '../git/git-commit-message.js';
import { gitCapabilities, runGitCommand } from '../git/git-exec.js';
import { stat } from 'node:fs/promises';
import { inspectWorkspaceDirectory, type WorkspaceInspectResult } from '../git/workspace-inspect.js';
import { gitError, observeGitWrites } from '../git/git-lock.js';
import { deleteMergedBranch } from '../git/git-merge-proof.js';
import { remoteTargets, syncRemote } from '../git/git-remotes.js';
import { setupCommand, worktreeSetup } from '../git/worktree-setup.js';
import { z } from 'zod';
import {
  addGitWorktree,
  checkoutGitBranch,
  commitGitChanges,
  discardGitPaths,
  getGitDiff,
  getGitStatus,
  inspectGitRepo,
  listGitBranches,
  listGitWorktrees,
  removeGitWorktree,
  stageGitPaths,
  unstageGitPaths,
} from '../git/git-service.js';
import type { IpcContext } from './context.js';
import { handleSecure, mainWindowSenderPolicy } from './validators.js';

const cwdField = z.string().min(1).max(1024);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const requestId = z.string().uuid();
const repoPathField = z.string().min(1).max(1024);
const gitRefField = z.string().min(1).max(256);
const fullOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);

export const gitCwdSchema = z.object({ cwd: cwdField }).strict();

export const gitDiffSchema = z
  .object({
    cwd: cwdField,
    path: repoPathField.optional(),
    staged: z.boolean().optional(),
    contextLines: z.number().int().min(0).max(50).optional(),
  })
  .strict();

export const gitStageSchema = z
  .object({
    cwd: cwdField,
    identity: hash.optional(),
    paths: z.array(repoPathField).max(500).optional(),
    all: z.boolean().optional(),
  })
  .strict();

export const gitDiscardSchema = z
  .object({
    cwd: cwdField,
    identity: hash.optional(),
    paths: z.array(repoPathField).min(1).max(500),
  })
  .strict();

export const gitCommitSchema = z
  .object({
    cwd: cwdField,
    identity: hash.optional(),
    stagedHash: hash.optional(),
    message: z.string().min(1).max(65_536),
    amend: z.boolean().optional(),
  })
  .strict();

export const gitCheckoutSchema = z
  .object({
    cwd: cwdField,
    identity: hash.optional(),
    branch: gitRefField,
    create: z.boolean().optional(),
    startPoint: gitRefField.optional(),
  })
  .strict();

export const gitWorktreeAddSchema = z
  .object({
    cwd: cwdField,
    worktreePath: cwdField,
    branch: gitRefField.optional(),
    newBranch: gitRefField.optional(),
    startPoint: gitRefField.optional(),
    detach: z.boolean().optional(),
  })
  .strict();

export const gitWorktreeRemoveSchema = z
  .object({
    cwd: cwdField,
    worktreePath: cwdField,
    force: z.boolean().optional(),
  })
  .strict();

export function notifyGitRefresh(ctx: IpcContext, rootPath?: string, commonDir?: string) {
  const contents = ctx.liveWindow()?.webContents;
  if (contents && !contents.isDestroyed?.()) contents.send('git:changed', { rootPath, commonDir });
}

export function registerGitIpc(
  ctx: IpcContext,
  initialized: (repo: Extract<WorkspaceInspectResult, { ok: true }>) => Promise<void>,
): void {
  const authorize = mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null);
  const authorizeError = 'Sender is not the main window';

  const bound = new Map<string, string>();
  const pending = new Map<string, AbortController>();
  const issued = new Map<string, number>();
  const selection = gitCwdSchema.extend({ identity: hash, remote: gitRefField.optional() });
  const check = (input: { cwd: string; identity: string }) => {
    if (bound.get(input.cwd) !== input.identity) throw new Error('工作树未绑定或已切换，请刷新');
  };
  const execute = async (input: { cwd: string; identity: string; requestId: string }, run: (signal: AbortSignal) => Promise<unknown>) => {
    check(input);
    if (pending.has(input.requestId)) return gitError('操作已在执行');
    const controller = new AbortController();
    pending.set(input.requestId, controller);
    try { return await run(controller.signal); }
    catch (error) { return gitError(error); }
    finally { pending.delete(input.requestId); }
  };
  observeGitWrites((root, common) => notifyGitRefresh(ctx, root, common));
  handleSecure('git:targets', {
    authorize, authorizeError, schema: selection,
    handler: async input => { check(input); return remoteTargets(input); },
  });
  handleSecure('git:sync', {
    authorize, authorizeError,
    schema: selection.extend({ action: z.enum(['fetch', 'pull', 'push', 'publishBranch']), stamp: hash, requestId }),
    handler: input => execute(input, signal => syncRemote(input, signal)),
  });
  handleSecure('git:delete-branch', {
    authorize, authorizeError,
    schema: gitCwdSchema.extend({ identity: hash, branch: gitRefField, oid: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }),
    handler: input => { check(input); return deleteMergedBranch(input); },
  });
  handleSecure('git:commit-message', {
    authorize, authorizeError,
    schema: gitCwdSchema.extend({ identity: hash, stagedHash: hash, requestId, cli: z.enum(['codex', 'claude']) }),
    handler: input => execute(input, async signal => ({
      ok: true, message: await generateGitMessage(input, AbortSignal.any([signal, AbortSignal.timeout(120000)])),
    })),
  });
  handleSecure('git:cancel', {
    authorize, authorizeError, schema: z.object({ requestId }).strict(),
    handler: ({ requestId }) => { pending.get(requestId)?.abort(); return { ok: true }; },
  });
  handleSecure('git:capabilities', {
    authorize, authorizeError, schema: gitCwdSchema.extend({ identity: hash }),
    handler: async input => { check(input); return { ok: true, ...await gitCapabilities(input.cwd) }; },
  });

  handleSecure('git:compare', {
    authorize, authorizeError,
    schema: gitCwdSchema.extend({ sourceRef: gitRefField, targetRef: gitRefField, sourceWorktreePath: cwdField.optional() }).strict(),
    handler: (input) => compareBranches(input),
  });
  handleSecure('git:range-diff', {
    authorize, authorizeError,
    schema: gitCwdSchema.extend({ base: fullOid, head: fullOid, path: repoPathField, contextLines: z.number().int().min(0).max(50).optional() }).strict(),
    handler: (input) => branchOutcomeDiff(input),
  });

  handleSecure('workspace:inspect', {
    schema: gitCwdSchema.extend({ checkSelectable: z.boolean().optional() }), authorize, authorizeError,
    handler: ({ cwd, checkSelectable }) => inspectWorkspaceDirectory(cwd, {
      checkSelectable, userData: ctx.profileUserDataDir?.(),
    }),
  });
  handleSecure('git:init', {
    schema: gitCwdSchema, authorize, authorizeError, stateWrite: true,
    handler: async ({ cwd }) => {
      const inspected = await inspectWorkspaceDirectory(cwd, { checkSelectable: true, userData: ctx.profileUserDataDir?.() });
      if (!inspected.ok) return inspected;
      if (inspected.kind !== 'folder' || !inspected.gitInstalled) return { ok: false, code: 'git-init-unavailable', error: '当前目录无法初始化为 Git 仓库' };
      const before = await stat(inspected.rootPath, { bigint: true });
      const result = await runGitCommand(['init'], { cwd: inspected.rootPath });
      if (result.exitCode !== 0) return { ok: false, code: 'git-error', error: result.stderr.trim() || 'Git 初始化失败' };
      try {
        const repo = await inspectWorkspaceDirectory(inspected.rootPath, { checkSelectable: true, userData: ctx.profileUserDataDir?.() });
        const after = await stat(inspected.rootPath, { bigint: true });
        if (!repo.ok || repo.kind !== 'git' || repo.rootPath !== inspected.rootPath ||
            before.ino !== after.ino || before.dev !== after.dev) throw Error('目录已变化');
        await initialized(repo);
        return repo;
      } catch {
        return { ok: false, code: 'git-error', error: 'Git 已初始化，但项目仓库状态同步失败，请重新探测目录，无需再次初始化。' };
      }
    },
  });

  handleSecure('git:inspect', {
    schema: gitCwdSchema,
    authorize,
    authorizeError,
    handler: ({ cwd }) => inspectGitRepo(cwd),
  });

  handleSecure('git:status', {
    schema: gitCwdSchema,
    authorize,
    authorizeError,
    handler: async ({ cwd }) => {
      const sequence = (issued.get(cwd) ?? 0) + 1;
      issued.set(cwd, sequence);
      const result = await getGitStatus(cwd);
      if (issued.get(cwd) !== sequence) return result;
      issued.delete(cwd);
      bound.delete(cwd);
      if (result.ok && result.identity) bound.set(cwd, result.identity);
      if (bound.size > 256) bound.delete(bound.keys().next().value!);
      return result;
    },
  });

  handleSecure('git:diff', {
    schema: gitDiffSchema,
    authorize,
    authorizeError,
    handler: (payload) => getGitDiff(payload),
  });

  handleSecure('git:stage', {
    schema: gitStageSchema,
    authorize,
    authorizeError,
    handler: (payload) => stageGitPaths(payload),
  });

  handleSecure('git:unstage', {
    schema: gitStageSchema,
    authorize,
    authorizeError,
    handler: (payload) => unstageGitPaths(payload),
  });

  handleSecure('git:discard', {
    schema: gitDiscardSchema,
    authorize,
    authorizeError,
    handler: (payload) => discardGitPaths(payload),
  });

  handleSecure('git:commit', {
    schema: gitCommitSchema,
    authorize,
    authorizeError,
    handler: (payload) => commitGitChanges(payload),
  });

  handleSecure('git:branches', {
    schema: gitCwdSchema,
    authorize,
    authorizeError,
    handler: ({ cwd }) => listGitBranches(cwd),
  });

  handleSecure('git:checkout', {
    schema: gitCheckoutSchema,
    authorize,
    authorizeError,
    handler: (payload) => checkoutGitBranch(payload),
  });

  handleSecure('git:worktree-list', {
    schema: gitCwdSchema,
    authorize,
    authorizeError,
    handler: ({ cwd }) => listGitWorktrees(cwd),
  });

  handleSecure('git:worktree-setup', {
    stateWrite: true,
    schema: gitCwdSchema.extend({ command: setupCommand.optional() }).strict(),
    authorize,
    authorizeError,
    handler: async ({ cwd, command }) => {
      const repo = await inspectGitRepo(cwd);
      if (!repo.ok) return repo;
      if (!repo.commonDir || !worktreeSetup) return { ok: false, error: '无法配置工作树初始化' };
      try {
        if (command !== undefined) await worktreeSetup.save(repo.commonDir, command);
        return { ok: true, command: await worktreeSetup.command(repo.commonDir) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '初始化设置失败' };
      }
    },
  });

  handleSecure('git:worktree-add', {
    schema: gitWorktreeAddSchema,
    authorize,
    authorizeError,
    handler: (payload) => addGitWorktree(payload),
  });

  handleSecure('git:worktree-remove', {
    schema: gitWorktreeRemoveSchema,
    authorize,
    authorizeError,
    handler: (payload) => removeGitWorktree(payload),
  });
}
