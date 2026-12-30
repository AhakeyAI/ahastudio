import { z } from 'zod';
import { WorkerTimelinePatchCoalescer, type WorkerTimelineChange } from '../orchestration/worker-timeline.js';
import { swarmMemberTimelineHandle, type SwarmService } from '../swarm/swarm-service.js';
import type { SwarmCaller } from '../swarm/swarm-types.js';
import { buildSwarmSnapshot, listSwarmSummaries } from '../swarm/swarm-view.js';
import type { IpcContext } from './context.js';
import { assertForwardableMessage, handleSecure, mainWindowSenderPolicy } from './validators.js';
import { GIT_APPROVAL_DECISIONS, GIT_APPROVAL_ID } from '../agent-runtime/git-delivery-approvals.js';

const swarmId = z.string().regex(/^sw_[A-Za-z0-9_-]{1,64}$/);
const sessionId = z.string().min(1).max(128);
const memberName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const CHANGE_THROTTLE_MS = 120;
const SWARM_WRITE_CHANNELS: ReadonlySet<string> = new Set([
  'start', 'unbind', 'approve-plan', 'post', 'member-action', 'respond-grant',
  'git-delivery-update', 'git-integration-takeover', 'git-integration-resume', 'git-pending-settle',
  'git-approval-respond', 'git-session-trust-revoke',
]);
/** An ASK approval id (`gap_` + 16 hex), shared with the Workstream channel. */
export const gitApprovalId = z.string().regex(GIT_APPROVAL_ID);
const gitCeiling = z.enum(['keep-changes', 'local-commit', 'push-branch', 'deliver-target']);
const gitNames = z.array(z.string().trim().min(1).max(256)).max(32);
/** The person's D7.1 delivery settings (agents never reach this channel). */
export const gitDeliveryConfigSchema = z.object({
  ceiling: gitCeiling.optional(), allowedRepos: gitNames.optional(), allowedRemotes: gitNames.optional(),
  allowedTargetBranches: gitNames.optional(), protectedBranches: gitNames.optional(),
}).strict();

export interface SwarmIpcHost {
  roomAllowed?: (swarmId: string) => boolean;
  service: SwarmService;
  /** `/swarm` or `/teamwork` in a main conversation: creates the Swarm and binds the session as coordinator. */
  start: (input: { sessionId: string; mode: 'swarm' | 'teamwork'; objective: string }) => Promise<{ swarmId: string }>;
  /** Stops a conversation coordinating its Swarm (the Swarm and its members stay). */
  unbind: (sessionId: string) => Promise<void>;
  onMemberTimeline: (listener: (change: WorkerTimelineChange) => void) => () => void;
  onChanged: (listener: (swarmId: string, reason: string) => void) => () => void;
  /** Throws when the Swarm's owner (e.g. a newer-version, read-only Workstream) refuses writes (I10). */
  assertSwarmWritable?: (swarmId: string) => void;
  /** Same for the conversation behind `start` / `unbind`. */
  assertSessionWritable?: (sessionId: string) => void;
}

/** The person acting from the Swarm panel; the board shows them as `@user`. */
const person = (id: string): SwarmCaller => ({ swarmId: id, role: 'user', name: 'user', memberId: null });

/**
 * `swarm:*` IPC, parallel to `workstream:*`:
 * the Swarm panel reads snapshots and member timelines straight from `electron/swarm/`.
 */
export function registerSwarmIpc(ctx: IpcContext, host: SwarmIpcHost): { dispose: () => void } {
  const authorize = mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null);
  const settleForRead = () => (host.service.store.settleForRead
    ? host.service.store.settleForRead()
    : host.service.store.flushDurable().catch(() => undefined));
  const secure = <T extends z.ZodTypeAny>(name: string, schema: T, handler: (input: z.infer<T>) => unknown) =>
    handleSecure(`swarm:${name}`, {
      authorize, schema,
      handler: async (input) => {
        const target = input as { swarmId?: unknown; sessionId?: unknown } | null;
        const isWrite = SWARM_WRITE_CHANNELS.has(name);
        if (isWrite) {
          if (typeof target?.swarmId === 'string') host.assertSwarmWritable?.(target.swarmId);
          if (typeof target?.sessionId === 'string') host.assertSessionWritable?.(target.sessionId);
        } else {
          await settleForRead();
        }
        if (typeof target?.swarmId === 'string' && host.roomAllowed?.(target.swarmId) === false)
          throw Error('请返回发起讨论室处理该请求。');
        try {
          const result = await handler(input) as Record<string, unknown>;
          if (isWrite) await host.service.store.flushDurable();
          return { ok: true, ...result };
        } catch (error) {
          await settleForRead();
          throw error;
        }
      },
    });
  const { service } = host;

  secure('list', z.object({}).strict(), () => ({ swarms: listSwarmSummaries(service).filter(s => host.roomAllowed?.(s.id) !== false) }));
  secure('snapshot', z.object({ swarmId, since: z.number().int().min(0).optional() }).strict(), (input) => ({
    snapshot: buildSwarmSnapshot(service, input.swarmId, input.since ?? 0, swarmMemberTimelineHandle),
  }));
  secure('start', z.object({
    sessionId, mode: z.enum(['swarm', 'teamwork']), objective: z.string().trim().min(1).max(4_000),
  }).strict(), (input) => host.start(input));
  secure('unbind', z.object({ sessionId }).strict(), async (input) => {
    await host.unbind(input.sessionId);
    return {};
  });
  secure('approve-plan', z.object({ swarmId, proposedAt: z.string().min(1).max(64) }).strict(), (input) => {
    service.approvePlan(input.swarmId, input.proposedAt);
    return {};
  });
  secure('post', z.object({
    swarmId, text: z.string().trim().min(1).max(20_000), channel: z.string().max(40).optional(),
    replyTo: z.number().int().positive().optional(),
  }).strict(), (input) => {
    assertForwardableMessage(input.text);
    return service.postMessage(person(input.swarmId), {
      text: input.text, ...(input.channel ? { channel: input.channel } : {}), ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    });
  });
  secure('member-action', z.object({
    swarmId, name: memberName, action: z.enum(['kill']), force: z.boolean().optional(),
  }).strict(), async (input) => {
    await service.killMember(input.swarmId, input.name, { force: input.force === true });
    return { result: { killed: input.name } };
  });
  secure('respond-grant', z.object({
    swarmId, memberId: z.string().min(1).max(64), requestId: z.string().regex(/^g[a-f0-9]{6}$/),
    allow: z.boolean(), reason: z.string().max(1_000).optional(),
  }).strict(), async (input) => ({
    result: await service.respondGrantRequest(input.swarmId, input.memberId, input.requestId, input.allow, input.reason),
  }));
  // D7.1 managed Git delivery: person-only settings, read-only integration snapshot, takeover / resume.
  secure('git-delivery-update', z.object({
    swarmId, config: gitDeliveryConfigSchema.nullable().optional(), goal: gitCeiling.nullable().optional(),
  }).strict(), async (input) => {
    const session = await service.updateGitDelivery(input.swarmId, {
      ...(input.config !== undefined ? { config: input.config } : {}), ...(input.goal !== undefined ? { goal: input.goal } : {}),
    });
    return { gitDeliveryConfig: session.gitDeliveryConfig ?? null, gitDeliveryGoal: session.gitDeliveryGoal ?? null };
  });
  secure('git-delivery-snapshot', z.object({ swarmId }).strict(), (input) => ({ git: service.gitDeliverySnapshot(input.swarmId) }));
  secure('git-integration-takeover', z.object({ swarmId }).strict(), async (input) => ({ integration: await service.takeoverIntegration(input.swarmId) }));
  secure('git-integration-resume', z.object({ swarmId }).strict(), async (input) => ({ integration: await service.resumeIntegration(input.swarmId) }));
  secure('git-pending-settle', z.object({
    swarmId, memberId: z.string().min(1).max(64).optional(), mode: z.enum(['reconcile', 'discard']),
  }).strict(), async (input) => ({
    result: await service.settlePendingGitAction(input.swarmId, { memberId: input.memberId ?? null, mode: input.mode }),
  }));
  secure('git-approval-respond', z.object({
    swarmId, approvalId: gitApprovalId, decision: z.enum(GIT_APPROVAL_DECISIONS),
  }).strict(), async (input) => ({ outcome: await service.respondGitApproval(input.swarmId, input.approvalId, input.decision) }));
  secure('git-session-trust-revoke', z.object({ swarmId }).strict(), (input) => service.revokeGitSessionTrust(input.swarmId));
  secure('member-timeline', z.object({ swarmId, memberId: z.string().min(1).max(64) }).strict(), async (input) => {
    const member = service.store.getMember(input.memberId);
    if (!member || member.swarmId !== input.swarmId) throw new Error('成员不存在');
    return { timeline: await service.loadedMemberTimeline(input.memberId) };
  });

  const send = (channel: string, payload: unknown) => {
    const win = ctx.liveWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  };
  const patches = new WorkerTimelinePatchCoalescer((patch) => {
    if (host.roomAllowed) {
      const member = service.store.getMember(patch.workerHandle.replace(/^swarm:/, ''));
      if (!member || !host.roomAllowed(member.swarmId)) return;
    }
    send('swarm:member-timeline-patch', patch);
  }, 40);
  const offTimeline = host.onMemberTimeline((change) => {
    if (ctx.liveWindow()) patches.push(change);
  });
  // Board bursts (a land posts and resets the gate) collapse into one refresh per Swarm.
  const pending = new Map<string, { reason: string; timer: ReturnType<typeof setTimeout> }>();
  const offChanged = host.onChanged((id, reason) => {
    const entry = pending.get(id);
    if (entry) {
      entry.reason = reason;
      return;
    }
    pending.set(id, {
      reason,
      timer: setTimeout(() => {
        const latest = pending.get(id);
        pending.delete(id);
        if (host.roomAllowed?.(id) === false) return;
        send('swarm:changed', { swarmId: id, reason: latest?.reason ?? reason });
      }, CHANGE_THROTTLE_MS),
    });
  });

  return {
    dispose: () => {
      offTimeline();
      offChanged();
      patches.dispose();
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
    },
  };
}
