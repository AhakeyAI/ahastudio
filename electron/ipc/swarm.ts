import { z } from 'zod';
import { WorkerTimelinePatchCoalescer, type WorkerTimelineChange } from '../orchestration/worker-timeline.js';
import { swarmMemberTimelineHandle, type SwarmService } from '../swarm/swarm-service.js';
import type { SwarmCaller } from '../swarm/swarm-types.js';
import { buildSwarmSnapshot, listSwarmSummaries } from '../swarm/swarm-view.js';
import type { IpcContext } from './context.js';
import { handleSecure, mainWindowSenderPolicy } from './validators.js';

const swarmId = z.string().regex(/^sw_[A-Za-z0-9_-]{1,64}$/);
const sessionId = z.string().min(1).max(128);
const memberName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const CHANGE_THROTTLE_MS = 120;
const SWARM_WRITE_CHANNELS: ReadonlySet<string> = new Set(['start', 'unbind', 'approve-plan', 'post', 'member-action', 'verify', 'confirm-publish']);

export interface SwarmIpcHost {
  service: SwarmService;
  /** `/swarm` or `/teamwork` in a main conversation: creates the Swarm and binds the session as coordinator. */
  start: (input: { sessionId: string; mode: 'swarm' | 'teamwork'; objective: string }) => Promise<{ swarmId: string }>;
  /** Stops a conversation coordinating its Swarm (the Swarm and its members stay). */
  unbind: (sessionId: string) => Promise<void>;
  onMemberTimeline: (listener: (change: WorkerTimelineChange) => void) => () => void;
  onChanged: (listener: (swarmId: string, reason: string) => void) => () => void;
  /** Throws when the Swarm's owner (e.g. a newer-version, read-only Workstream) refuses writes (I10). */
  assertSwarmWritable?: (swarmId: string) => void;
  /** Throws when a nested Swarm's owning Workstream task does not target `local-main` (P1-05). */
  assertSwarmPublishAllowed?: (swarmId: string) => void;
  /** Same for the conversation behind `start` / `unbind`. */
  assertSessionWritable?: (sessionId: string) => void;
}

/** The person acting from the Swarm panel; the board shows them as `@user`. */
const person = (id: string): SwarmCaller => ({ swarmId: id, role: 'user', name: 'user', memberId: null });

/**
 * `swarm:*` IPC, parallel to `orchestration:*` and independent of the v1 OrchestrationService:
 * the Swarm panel reads snapshots and member timelines straight from `electron/swarm/`.
 */
export function registerSwarmIpc(ctx: IpcContext, host: SwarmIpcHost): { dispose: () => void } {
  const authorize = mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null);
  const secure = <T extends z.ZodTypeAny>(name: string, schema: T, handler: (input: z.infer<T>) => unknown) =>
    handleSecure(`swarm:${name}`, {
      authorize, schema,
      handler: async (input) => {
        const target = input as { swarmId?: unknown; sessionId?: unknown } | null;
        if (SWARM_WRITE_CHANNELS.has(name)) {
          if (typeof target?.swarmId === 'string') host.assertSwarmWritable?.(target.swarmId);
          if (typeof target?.sessionId === 'string') host.assertSessionWritable?.(target.sessionId);
        }
        return { ok: true, ...(await handler(input) as Record<string, unknown>) };
      },
    });
  const { service } = host;

  secure('list', z.object({}).strict(), () => ({ swarms: listSwarmSummaries(service) }));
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
  }).strict(), (input) => service.postMessage(person(input.swarmId), {
    text: input.text, ...(input.channel ? { channel: input.channel } : {}), ...(input.replyTo ? { replyTo: input.replyTo } : {}),
  }));
  secure('member-action', z.object({
    swarmId, name: memberName, action: z.enum(['sync', 'land', 'kill']), force: z.boolean().optional(),
  }).strict(), async (input) => {
    if (input.action === 'sync') return { result: await service.landing.sync(input.swarmId, input.name) };
    if (input.action === 'land') return { result: await service.landing.land(input.swarmId, input.name, '由人从 Swarm 面板落盘') };
    await service.killMember(input.swarmId, input.name, { force: input.force === true });
    return { result: { killed: input.name } };
  });
  secure('verify', z.object({ swarmId, scope: z.enum(['member', 'integration']), name: memberName.optional() }).strict(), async (input) => {
    const record = await service.landing.verify(person(input.swarmId), { scope: input.scope, ...(input.name ? { name: input.name } : {}) });
    return { verificationId: record.id };
  });
  secure('confirm-publish', z.object({ swarmId, headCommit: z.string().regex(/^[0-9a-f]{7,64}$/) }).strict(), async (input) => {
    host.assertSwarmPublishAllowed?.(input.swarmId);
    return { landingGate: await service.landing.confirmPublish(input.swarmId, input.headCommit) };
  });
  secure('member-timeline', z.object({ swarmId, memberId: z.string().min(1).max(64) }).strict(), (input) => {
    const member = service.store.getMember(input.memberId);
    if (!member || member.swarmId !== input.swarmId) throw new Error('成员不存在');
    return { timeline: service.memberTimeline(input.memberId) };
  });

  const send = (channel: string, payload: unknown) => {
    const win = ctx.liveWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  };
  const patches = new WorkerTimelinePatchCoalescer((patch) => send('swarm:member-timeline-patch', patch), 40);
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
