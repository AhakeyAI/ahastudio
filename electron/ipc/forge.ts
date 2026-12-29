import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { toFailure, type ForgeService } from '../forge/forge-service.js';
import type { ForgeFailure } from '../forge/forge-types.js';
import { FULL_GIT_OID, validateGitRefName } from '../git/git-exec.js';
import { fromTopFrame, senderIdOf } from './validators.js';

export type ForgeReply<T> = { ok: true; value: T } | { ok: false; failure: ForgeFailure };

export interface ForgeIpcDeps {
  service: Pick<ForgeService, 'hostStatus' | 'saveToken' | 'deleteToken' | 'branchStatus' | 'pullRequests' | 'pullRequest' | 'pullRequestFiles'
    | 'createPlan' | 'draftPullRequest' | 'cancelDraft' | 'createPullRequest'>;
  isMainWindow(webContentsId: number): boolean;
  /** The main window or the standalone settings window. */
  isAppWindow(webContentsId: number): boolean;
  /** A saved credential changed; views showing GitHub data read it again. */
  credentialsChanged(): void;
}

const HOST = z.string().min(1).max(255);
// The name becomes part of a request path, so dot segments are refused.
const REPO = z.string().max(200).regex(/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/);
const CWD = z.string().min(1).max(4096);
const HASH = z.string().regex(/^[a-f0-9]{64}$/);
const REF = z.string().min(1).max(256).refine(name => validateGitRefName(name) !== null);
const REQUEST = z.string().uuid();
const PLACE = z.object({ repo: REPO, branch: REF }).strict();
const PLAN = z.object({ cwd: CWD, remote: REF.optional(), base: PLACE.partial({ branch: true }).optional() }).strict();
const DRAFT = z.object({
  cwd: CWD, identity: HASH, forkPoint: z.string().regex(FULL_GIT_OID), template: z.string().max(65_536), cli: z.enum(['codex', 'claude']), requestId: REQUEST,
}).strict();
const CREATE = z.object({
  cwd: CWD, identity: HASH, stamp: HASH, remote: REF, head: PLACE, base: PLACE,
  title: z.string().trim().min(1).max(256), body: z.string().max(65_536), draft: z.boolean(),
}).strict();
const NUMBER = z.number().int().positive().max(2_147_483_647);
const LIST = z.object({
  sections: z.array(z.enum(['mine', 'requested', 'team'])).min(1).max(3).refine(list => new Set(list).size === list.length),
  text: z.string().max(200),
  state: z.enum(['open', 'closed']),
  cursor: z.string().max(500).optional(),
}).strict().refine(query => !query.cursor || query.sections.length === 1);

/** Person-only. A token goes in through `save-token` and never comes back out. */
export function registerForgeIpc({ service, isMainWindow, isAppWindow, credentialsChanged }: ForgeIpcDeps): () => void {
  const channels: string[] = [];
  const handle = <T extends z.ZodTypeAny>(
    channel: string, allowed: (id: number) => boolean, schema: T, run: (input: z.infer<T>) => Promise<unknown>,
  ) => {
    channels.push(channel);
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, raw: unknown): Promise<ForgeReply<unknown>> => {
      const sender = senderIdOf(event);
      if (sender === null || !fromTopFrame(event) || !allowed(sender)) {
        return { ok: false, failure: { code: 'forbidden', message: '没有权限执行该操作' } };
      }
      const input = schema.safeParse(raw);
      if (!input.success) return { ok: false, failure: { code: 'bad_response', message: '请求参数无效' } };
      try {
        return { ok: true, value: await run(input.data) };
      } catch (error) {
        return { ok: false, failure: toFailure(error) };
      }
    });
  };
  handle('forge:host-status', isAppWindow, z.object({ host: HOST }).strict(), ({ host }) => service.hostStatus(host));
  handle('forge:save-token', isAppWindow, z.object({ host: HOST, token: z.string().max(4096) }).strict(), async ({ host, token }) => {
    const account = await service.saveToken(host, token);
    credentialsChanged();
    return account;
  });
  handle('forge:delete-token', isAppWindow, z.object({ host: HOST }).strict(), async ({ host }) => {
    await service.deleteToken(host);
    credentialsChanged();
  });
  handle('forge:branch-status', isMainWindow, z.object({ cwd: CWD }).strict(), ({ cwd }) => service.branchStatus(cwd));
  handle('forge:pull-requests', isMainWindow, LIST, query => service.pullRequests(query));
  handle('forge:pull-request', isMainWindow, z.object({ repo: REPO, number: NUMBER }).strict(), ({ repo, number }) => service.pullRequest(repo, number));
  handle('forge:pull-request-files', isMainWindow, z.object({ repo: REPO, number: NUMBER, page: z.number().int().min(1).max(30) }).strict(),
    ({ repo, number, page }) => service.pullRequestFiles(repo, number, page));
  handle('forge:create-plan', isMainWindow, PLAN, input => service.createPlan(input));
  handle('forge:draft-pull-request', isMainWindow, DRAFT, input => service.draftPullRequest(input));
  handle('forge:cancel-draft', isMainWindow, z.object({ requestId: REQUEST }).strict(), async ({ requestId }) => service.cancelDraft(requestId));
  handle('forge:create-pull-request', isMainWindow, CREATE, input => service.createPullRequest(input));
  return () => { for (const channel of channels) ipcMain.removeHandler(channel); };
}
