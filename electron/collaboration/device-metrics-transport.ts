import { randomUUID } from 'node:crypto';
import type { DeviceMetricsFrame, DeviceMetricsSnapshot } from './protocol.js';
import type { SystemMetricsSampler } from '../system-metrics.js';

type Route = 'direct' | 'relay';
type Target = { peer: string; detailActive: boolean; taskId?: string };
type View = Target & { route: Route; leaseId: string; renewed: number; sample?: { snapshot: DeviceMetricsSnapshot; receivedAt: number } };
type Lease = { route: Route; frame: Extract<DeviceMetricsFrame, { kind: 'device.metrics.subscribe' }>;
  expires: number; due: number };

interface Wire {
  online(peer: string): boolean;
  route(peer: string): Route | undefined;
  send(peer: string, route: Route, frame: DeviceMetricsFrame): Promise<unknown>;
  taskMetrics?(peer: string, taskId: string, signal: AbortSignal): Promise<Omit<NonNullable<DeviceMetricsSnapshot['task']>, 'taskId'> | undefined>;
}

/** Transient leases bound to a verified peer, with no outbox or persistence. */
export class DeviceMetricsTransport {
  private target?: Target;
  private view?: View;
  private readonly sampledUntil = new Map<string, number>();
  private readonly leases = new Map<string, Lease>();
  private timer?: ReturnType<typeof setInterval>;
  private sampling?: AbortController;
  private readonly sample = async (controller: AbortController, due: [string, Lease, Lease['frame']][]) => {
    const { timestamp: _timestamp, appProcesses: _processes, ...snapshot } =
      await this.sampler.sample(due.some(([, , frame]) => frame.detailActive), controller.signal);
    await Promise.all(due.map(async ([peer, lease, frame]) => {
      if (controller.signal.aborted || this.leases.get(peer) !== lease || lease.frame !== frame) return;
      const { detailActive, taskId, leaseId } = frame;
      const task = detailActive && taskId ? await this.wire.taskMetrics?.(peer, taskId, controller.signal) : undefined;
      if (controller.signal.aborted || this.leases.get(peer) !== lease || lease.frame !== frame ||
          lease.expires <= this.now() || !this.wire.online(peer)) return;
      try {
        await this.wire.send(peer, lease.route, {
          kind: 'device.metrics.snapshot', leaseId,
          snapshot: { ...snapshot, ...(task && taskId && { task: { ...task, taskId } }) },
        });
      } catch {
        if (lease.route === 'direct' && this.leases.get(peer) === lease) this.leases.delete(peer);
      }
    }));
  };

  constructor(private readonly wire: Wire,
    private readonly sampler: Pick<SystemMetricsSampler, 'sample' | 'resetCpu'>,
    private readonly now = () => performance.now()) {}

  watch(target?: Target) {
    this.target = target;
    this.tick();
  }

  latest(peer: string) {
    return this.view?.peer === peer ? this.view.sample : undefined;
  }

  receive(peer: string, route: Route, frame: DeviceMetricsFrame) {
    if (!this.wire.online(peer)) return;
    if (frame.kind === 'device.metrics.snapshot') {
      const view = this.view;
      if (view?.peer === peer && view.route === route && view.leaseId === frame.leaseId) {
        const { task, ...device } = frame.snapshot;
        const snapshot = task && view.detailActive && task.taskId === view.taskId ? frame.snapshot : device;
        view.sample = { snapshot, receivedAt: Date.now() };
      }
      return;
    }
    const lease = this.leases.get(peer);
    if (frame.kind === 'device.metrics.unsubscribe') {
      if (lease?.route === route && lease.frame.leaseId === frame.leaseId) this.leases.delete(peer);
    } else {
      if (lease?.route === route && lease.frame.leaseId === frame.leaseId) {
        if (lease.frame.taskId !== frame.taskId || (!lease.frame.detailActive && frame.detailActive)) lease.due = 0;
        lease.frame = frame;
        lease.expires = this.now() + 15_000;
      } else {
        if (!lease && this.leases.size >= 64) return;
        this.leases.set(peer, { route, frame, expires: this.now() + 15_000, due: this.sampledUntil.get(route + peer) ?? 0 });
      }
    }
    this.tick();
  }

  private dropView() {
    const view = this.view;
    this.view = undefined;
    if (view) void this.wire.send(view.peer, view.route, {
      kind: 'device.metrics.unsubscribe', leaseId: view.leaseId,
    }).catch(() => {});
  }

  tick() {
    const now = this.now();
    const target = this.target;
    const route = target && this.wire.online(target.peer) ? this.wire.route(target.peer) : undefined;
    const allowedRoute = route;
    if (this.view && (this.view.peer !== target?.peer || this.view.route !== allowedRoute)) this.dropView();
    if (target && allowedRoute) {
      const view = this.view ??= { ...target, route: allowedRoute, leaseId: randomUUID(), renewed: -Infinity };
      if (view.detailActive !== target.detailActive || view.taskId !== target.taskId ||
          now - view.renewed >= 10_000) {
        if (view.sample && (view.taskId !== target.taskId || !target.detailActive)) {
          view.sample = { ...view.sample, snapshot: { ...view.sample.snapshot, task: undefined } };
        }
        Object.assign(view, target, { renewed: now });
        void this.wire.send(view.peer, view.route, {
          kind: 'device.metrics.subscribe', leaseId: view.leaseId, detailActive: view.detailActive,
          ...(view.detailActive && view.taskId ? { taskId: view.taskId } : {}),
        }).catch(() => {
          if (this.view === view && view.renewed === now) view.renewed = this.now() - 8_000;
        });
      }
    }
    for (const [peer, lease] of this.leases) {
      if (lease.expires <= now || !this.wire.online(peer)) this.leases.delete(peer);
    }
    if (!this.leases.size && this.sampling) this.sampling.abort();
    if (!this.sampling) {
      const due = [...this.leases].filter(([, lease]) => lease.due <= now);
      if (due.length) {
        for (const [peer, until] of this.sampledUntil) if (until <= now) this.sampledUntil.delete(peer);
        for (const [peer, lease] of due) {
          lease.due = now + (lease.route === 'direct' ? 2_000 : 5_000);
          this.sampledUntil.set(lease.route + peer, lease.due);
        }
        const controller = this.sampling = new AbortController();
        void this.sample(controller, due.map(([peer, lease]) => [peer, lease, lease.frame])).catch(() => {}).finally(() => {
          this.sampling = undefined;
          if ([...this.leases.values()].some(lease => lease.due === 0)) this.tick();
        });
      }
    }
    if ((this.target || this.leases.size) && !this.timer) {
      this.timer = setInterval(() => this.tick(), 500);
      this.timer.unref();
    } else if (!this.target && !this.leases.size && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.sampler.resetCpu();
    }
  }

  reset() {
    this.target = undefined;
    this.dropView();
    this.leases.clear();
    this.tick();
  }
}
