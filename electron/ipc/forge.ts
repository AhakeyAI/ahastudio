import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type { ForgeCheckout } from '../forge/forge-checkout.js';
import type { FixSource } from '../forge/forge-push.js';
import { toFailure, type ForgeService } from '../forge/forge-service.js';
import type { ForgeFailure, ForgeLinkOwner, ForgePlace, ForgePullRequestRef } from '../forge/forge-types.js';
import type { ForgeWatch } from '../forge/forge-watch.js';
import { fromTopFrame, senderIdOf } from './validators.js';

export type ForgeReply<T> = { ok: true; value: T } | { ok: false; failure: ForgeFailure };

export interface ForgeIpcDeps {
  service: Pick<ForgeService, 'hostStatus' | 'saveToken' | 'deleteToken' | 'branchStatus' | 'pullRequests' | 'pullRequest' | 'pullRequestFiles'
    | 'fixPrompt' | 'pushState' | 'pushFixes'>;
  watch: Pick<ForgeWatch, 'view' | 'snapshot' | 'seen' | 'linkByNumber' | 'unlink' | 'nudge'>;
  places(repos: string[]): Promise<ForgePlace[]>;
  /** Where a conversation or Workstream would push its fixes from, or why it may not right now. */
  fixSource(owner: ForgeLinkOwner): Promise<FixSource>;
  openCheckout(pullRequest: ForgePullRequestRef, folders: string[]): Promise<ForgeCheckout>;
  redact(text: string): string;
  isMainWindow(webContentsId: number): boolean;
  /** The main window or the standalone settings window. */
  isAppWindow(webContentsId: number): boolean;
  /** A saved credential changed; views showing GitHub data read it again. */
  credentialsChanged(): void;
}

const HOST = z.string().min(1).max(255);
// The name becomes part of a request path, so dot segments are refused.
const REPO = z.string().max(200).regex(/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/);
const NUMBER = z.number().int().positive().max(2_147_483_647);
const OWNER = z.string().max(256).regex(/^(?:session|workstream):./).transform(owner => owner as ForgeLinkOwner);
const IDS = z.array(z.string().min(1).max(300)).max(200);
const LIST = z.object({
  sections: z.array(z.enum(['mine', 'requested', 'team'])).min(1).max(3).refine(list => new Set(list).size === list.length),
  text: z.string().max(200),
  state: z.enum(['open', 'closed']),
  cursor: z.string().max(500).optional(),
}).strict().refine(query => !query.cursor || query.sections.length === 1);

/** Person-only. A token goes in through `save-token` and never comes back out. */
export function registerForgeIpc({ service, watch, places, fixSource, openCheckout, redact, isMainWindow, isAppWindow, credentialsChanged }: ForgeIpcDeps): () => void {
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
  handle('forge:branch-status', isMainWindow, z.object({ cwd: z.string().min(1).max(4096) }).strict(), async ({ cwd }) => {
    const status = await service.branchStatus(cwd);
    if (status.kind === 'pull-request') watch.seen(status.pullRequest);
    return status;
  });
  handle('forge:pull-requests', isMainWindow, LIST, query => service.pullRequests(query));
  handle('forge:pull-request', isMainWindow, z.object({ repo: REPO, number: NUMBER }).strict(), async ({ repo, number }) => {
    const detail = await service.pullRequest(repo, number);
    watch.seen(detail.summary);
    return detail;
  });
  handle('forge:pull-request-files', isMainWindow, z.object({ repo: REPO, number: NUMBER, page: z.number().int().min(1).max(30) }).strict(),
    ({ repo, number, page }) => service.pullRequestFiles(repo, number, page));
  handle('forge:links', isMainWindow, z.object({ viewed: OWNER.nullable() }).strict(), async ({ viewed }) => {
    watch.view(viewed);
    return watch.snapshot();
  });
  handle('forge:link', isMainWindow, z.object({ owner: OWNER, repo: REPO, number: NUMBER }).strict(), ({ owner, repo, number }) => watch.linkByNumber(owner, repo, number));
  handle('forge:unlink', isMainWindow, z.object({ owner: OWNER }).strict(), ({ owner }) => watch.unlink(owner));
  handle('forge:places', isMainWindow, z.object({ repos: z.array(REPO).min(1).max(2) }).strict(), ({ repos }) => places(repos));
  handle('forge:fix-prompt', isMainWindow, z.object({ repo: REPO, number: NUMBER, checks: IDS, comments: IDS, coordinator: z.boolean().optional() }).strict(), request => service.fixPrompt(request, redact));
  handle('forge:push-state', isMainWindow, z.object({ owner: OWNER, repo: REPO, number: NUMBER }).strict(),
    async ({ owner, repo, number }) => service.pushState(await fixSource(owner), repo, number));
  handle('forge:push-fixes', isMainWindow, z.object({ owner: OWNER, repo: REPO, number: NUMBER, head: z.string().regex(/^[0-9a-f]{40,64}$/) }).strict(),
    async ({ owner, repo, number, head }) => {
      await service.pushFixes(await fixSource(owner), repo, number, head);
      watch.nudge();
    });
  handle('forge:open-checkout', isMainWindow, z.object({ repo: REPO, number: NUMBER, folders: z.array(z.string().min(1).max(4096)).max(100) }).strict(),
    async ({ repo, number, folders }) => openCheckout((await service.pullRequest(repo, number)).summary, folders));
  return () => { for (const channel of channels) ipcMain.removeHandler(channel); };
}
