/**
 * Turn admission for every sub-agent (Workstream task agents, listeners and Swarm members): a cap on
 * turns running at once (overall and per CLI) and a cool-down for a CLI that reported a usage limit.
 * A refused agent keeps its queued messages and is pumped again when a slot frees or the cool-down
 * ends, best priority first. Nothing here is persisted; a restart starts with an empty table.
 */
export interface AdmissionLimits {
  /** Turns running at once across all CLIs; 0 = no cap. */
  maxRunning: number;
  /** Turns running at once on one CLI; 0 = no cap. */
  maxRunningPerCli: number;
}

export const DEFAULT_ADMISSION_LIMITS: AdmissionLimits = { maxRunning: 4, maxRunningPerCli: 2 };
export const DEFAULT_TASK_PRIORITY = 2;

export type AdmissionBlock = 'capacity' | 'cli-capacity' | 'cooldown' | 'queue';

export interface AdmissionRequest {
  id: string;
  cliId: string;
  /** Lower starts sooner (0 urgent, 1 high, 2 normal, 3 low). */
  priority?: number;
  /** Still wants a turn and could start one now; a waiter that says no is forgotten. */
  eligible: () => boolean;
  /** The admitted turn is still being dispatched or running; the slot frees when this turns false. */
  running: () => boolean;
  /** Re-enters the owner's dispatch path, which calls `admit` again. */
  pump: () => void;
}

interface Waiter extends AdmissionRequest {
  priority: number;
  since: number;
  block: AdmissionBlock;
  /** Pumped and not back at the gate yet: it no longer holds others back. */
  pumped: boolean;
}

export interface AdmissionCooldown {
  cliId: string;
  until: number;
  reason: string;
}

export interface AdmissionSnapshot {
  limits: AdmissionLimits;
  running: number;
  runningByCli: Record<string, number>;
  waiting: Array<{ id: string; cliId: string; block: AdmissionBlock }>;
  cooldowns: AdmissionCooldown[];
}

function cap(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export class AgentAdmission {
  private readonly active = new Map<string, { cliId: string; running: () => boolean }>();
  private readonly waiting = new Map<string, Waiter>();
  private readonly cooldowns = new Map<string, AdmissionCooldown>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduled = false;
  private closed = false;

  constructor(private readonly opts: { limits?: () => AdmissionLimits; now?: () => number } = {}) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  limits(): AdmissionLimits {
    const raw = this.opts.limits?.() ?? DEFAULT_ADMISSION_LIMITS;
    return { maxRunning: cap(raw.maxRunning), maxRunningPerCli: cap(raw.maxRunningPerCli) };
  }

  private prune(): void {
    for (const [id, entry] of this.active) if (!entry.running()) this.active.delete(id);
    const now = this.now();
    for (const [cliId, cooldown] of this.cooldowns) if (cooldown.until <= now) this.cooldowns.delete(cliId);
  }

  private blockFor(cliId: string, selfId: string): AdmissionBlock | null {
    if (this.cooldowns.has(cliId)) return 'cooldown';
    const { maxRunning, maxRunningPerCli } = this.limits();
    let total = 0;
    let sameCli = 0;
    for (const [id, entry] of this.active) {
      if (id === selfId) continue;
      total += 1;
      if (entry.cliId === cliId) sameCli += 1;
    }
    if (maxRunning && total >= maxRunning) return 'capacity';
    if (maxRunningPerCli && sameCli >= maxRunningPerCli) return 'cli-capacity';
    return null;
  }

  /** Whether the agent may start a turn now. A refusal is remembered and pumped again later. */
  admit(request: AdmissionRequest): boolean {
    if (this.closed) return true;
    this.prune();
    const priority = request.priority ?? DEFAULT_TASK_PRIORITY;
    const known = this.waiting.get(request.id);
    const since = known?.since ?? this.now();
    let block = this.blockFor(request.cliId, request.id);
    if (!block) {
      for (const other of this.waiting.values()) {
        if (other.id === request.id || other.pumped) continue;
        const ahead = other.priority < priority || (other.priority === priority && other.since < since);
        if (!ahead || this.blockFor(other.cliId, other.id)) continue;
        if (!other.eligible()) {
          this.waiting.delete(other.id);
          continue;
        }
        block = 'queue';
        this.schedule();
        break;
      }
    }
    if (block) {
      this.waiting.set(request.id, { ...request, priority, since, block, pumped: false });
      if (block === 'cooldown') this.armTimer();
      return false;
    }
    this.waiting.delete(request.id);
    this.active.set(request.id, { cliId: request.cliId, running: request.running });
    return true;
  }

  /** A turn ended or a dispatch was abandoned: let the waiters try again. */
  poke(): void {
    if (this.waiting.size) this.schedule();
  }

  private schedule(): void {
    if (this.scheduled || this.closed) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.notify();
    });
  }

  private notify(): void {
    if (this.closed) return;
    this.prune();
    const order = [...this.waiting.values()].sort((a, b) => a.priority - b.priority || a.since - b.since);
    for (const waiter of order) {
      let eligible = false;
      try {
        eligible = waiter.eligible();
      } catch {
        eligible = false;
      }
      if (!eligible) {
        this.waiting.delete(waiter.id);
        continue;
      }
      if (this.blockFor(waiter.cliId, waiter.id)) continue;
      waiter.pumped = true;
      try {
        waiter.pump();
      } catch (error) {
        console.warn('[admission] pump failed:', error);
      }
    }
    this.armTimer();
  }

  /** Why the agent is waiting for a turn, or null when it is not held back here. */
  waitReason(id: string): AdmissionBlock | null {
    const waiter = this.waiting.get(id);
    if (!waiter) return null;
    this.prune();
    return this.blockFor(waiter.cliId, id) ?? waiter.block;
  }

  /** A CLI reported a usage limit: no new turn starts on it until `until`. */
  noteLimit(cliId: string, until: number, reason: string): void {
    if (this.closed || until <= this.now()) return;
    const current = this.cooldowns.get(cliId);
    if (current && current.until >= until) return;
    this.cooldowns.set(cliId, { cliId, until, reason: reason.slice(0, 300) });
    this.armTimer();
  }

  cooldown(cliId: string): AdmissionCooldown | null {
    this.prune();
    return this.cooldowns.get(cliId) ?? null;
  }

  /** The person spoke to an agent on this CLI directly: try it again now. */
  clearCooldown(cliId: string): boolean {
    if (!this.cooldowns.delete(cliId)) return false;
    this.poke();
    return true;
  }

  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.closed || !this.cooldowns.size || !this.waiting.size) return;
    const next = Math.min(...[...this.cooldowns.values()].map((c) => c.until));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.schedule();
    }, Math.max(0, next - this.now()) + 50);
    this.timer.unref?.();
  }

  snapshot(): AdmissionSnapshot {
    this.prune();
    const runningByCli: Record<string, number> = {};
    for (const entry of this.active.values()) runningByCli[entry.cliId] = (runningByCli[entry.cliId] ?? 0) + 1;
    return {
      limits: this.limits(),
      running: this.active.size,
      runningByCli,
      waiting: [...this.waiting.values()].map((w) => ({ id: w.id, cliId: w.cliId, block: this.blockFor(w.cliId, w.id) ?? w.block })),
      cooldowns: [...this.cooldowns.values()].map((c) => ({ ...c })),
    };
  }

  forget(id: string): void {
    this.waiting.delete(id);
    if (this.active.delete(id)) this.poke();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.active.clear();
    this.waiting.clear();
    this.cooldowns.clear();
  }
}

const BLOCK_TEXT: Record<AdmissionBlock, string> = {
  capacity: '同时运行的子 Agent 已达上限',
  'cli-capacity': '这个 CLI 同时运行的子 Agent 已达上限',
  cooldown: '这个 CLI 刚报告用量限额，正在冷却',
  queue: '有优先级更高或更早排队的子 Agent 在前',
};

export function describeAdmissionBlock(block: AdmissionBlock): string {
  return BLOCK_TEXT[block];
}
