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
/** A waiter gains one priority step for every this long it has waited (never past urgent). */
export const DEFAULT_ADMISSION_AGING_MS = 5 * 60_000;
/** A parked agent taking its slot back after the person answered: ahead of every aged or urgent waiter. */
export const PARKED_RESUME_PRIORITY = -1;

import type { WorkspaceWriteMutex, WriteLease } from './workspace-write-mutex.js';

export type AdmissionBlock = 'capacity' | 'cli-capacity' | 'cooldown' | 'queue' | 'write-lock';

export interface AdmissionRequest {
  id: string;
  cliId: string;
  /** Only writable shared-folder turns carry a canonical directory key. */
  writeScopeKey?: string;
  holderLabel?: string;
  /** Lower starts sooner (0 urgent, 1 high, 2 normal, 3 low). */
  priority?: number;
  /** Still wants a turn and could start one now; a waiter that says no is forgotten. */
  eligible: () => boolean;
  /** The admitted turn is still being dispatched or running; the slot frees when this turns false. */
  running: () => boolean;
  /** Re-enters the owner's dispatch path, which calls `admit` again. */
  pump: () => void;
  /** The table forgot this waiter without admitting it (no longer eligible, `forget`, `close`). */
  onDropped?: () => void;
}

/** A parked agent's slot request: it is mid-turn already, so the table pumps it itself. */
export type ReadmitRequest = Pick<AdmissionRequest, 'id' | 'cliId' | 'eligible' | 'running'>;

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
  private readonly writeLeases = new Map<string, WriteLease>();
  /** Parked agents waiting for their slot back, and who to tell the outcome. */
  private readonly readmits = new Map<string, Array<(admitted: boolean) => void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduled = false;
  private closed = false;

  constructor(private readonly opts: { limits?: () => AdmissionLimits; now?: () => number; agingMs?: number; writeMutex?: WorkspaceWriteMutex } = {}) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** Priority after aging: one step better per `agingMs` waited, never better than urgent (0). */
  private effective(priority: number, since: number): number {
    const aging = this.opts.agingMs ?? DEFAULT_ADMISSION_AGING_MS;
    if (priority <= 0 || !(aging > 0)) return priority;
    return Math.max(0, priority - Math.floor(Math.max(0, this.now() - since) / aging));
  }

  private drop(waiter: Waiter): void {
    if (this.waiting.get(waiter.id) === waiter) this.waiting.delete(waiter.id);
    this.opts.writeMutex?.forget(waiter.id);
    try {
      waiter.onDropped?.();
    } catch (error) {
      console.warn('[admission] drop listener failed:', error);
    }
  }

  private stillEligible(waiter: Pick<AdmissionRequest, 'eligible'>): boolean {
    try {
      return waiter.eligible();
    } catch (error) {
      console.warn('[admission] eligibility check failed:', error);
      return false;
    }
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
    if (this.closed) return !request.writeScopeKey;
    if (request.writeScopeKey && !this.opts.writeMutex) throw new Error('目录写锁不可用，无法开始写入回合。');
    this.prune();
    const priority = request.priority ?? DEFAULT_TASK_PRIORITY;
    const known = this.waiting.get(request.id);
    const since = known?.since ?? this.now();
    const mine = this.effective(priority, since);
    let block = this.blockFor(request.cliId, request.id);
    if (!block) {
      for (const other of [...this.waiting.values()]) {
        if (other.id === request.id || other.pumped) continue;
        // A directory lock only orders writers of that directory. It must not
        // serialize readers or writers in unrelated directories.
        if (other.block === 'write-lock') continue;
        const theirs = this.effective(other.priority, other.since);
        const ahead = theirs < mine || (theirs === mine && other.since < since);
        if (!ahead || this.blockFor(other.cliId, other.id)) continue;
        // One waiter whose check throws must not keep the others out.
        if (!this.stillEligible(other)) {
          this.drop(other);
          continue;
        }
        block = 'queue';
        this.schedule();
        break;
      }
    }
    if (!block && request.writeScopeKey && this.opts.writeMutex) {
      const lease = this.opts.writeMutex.tryAcquire(request.writeScopeKey, request.id, request.holderLabel ?? request.id, () => this.poke(), mine);
      if (lease) this.writeLeases.set(request.id, lease);
      else block = 'write-lock';
    }
    if (block) {
      if (block !== 'write-lock') this.opts.writeMutex?.forget(request.id);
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

  /** Called after the post-turn snapshot, or after the OS exit fence confirms a crashed writer. */
  releaseWrite(id: string): void {
    this.writeLeases.get(id)?.release();
    this.writeLeases.delete(id);
    this.opts.writeMutex?.forget(id);
    this.poke();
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
    const order = [...this.waiting.values()]
      .map((waiter) => ({ waiter, rank: this.effective(waiter.priority, waiter.since) }))
      .sort((a, b) => a.rank - b.rank || a.waiter.since - b.waiter.since)
      .map((entry) => entry.waiter);
    for (const waiter of order) {
      if (this.waiting.get(waiter.id) !== waiter) continue;
      if (!this.stillEligible(waiter)) {
        this.drop(waiter);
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

  /**
   * A parked agent (mid-turn, waiting on the person, its slot released) wants its slot back before
   * it carries on. It queues ahead of everyone (`PARKED_RESUME_PRIORITY`, never aged) and `done`
   * learns the outcome exactly once: true when admitted (synchronously if a slot is free now), false
   * when it stopped being eligible, was forgotten or cancelled, or the table closed.
   */
  readmit(request: ReadmitRequest, done: (admitted: boolean) => void): void {
    const pending = this.readmits.get(request.id);
    if (pending) {
      pending.push(done);
      return;
    }
    const listeners = [done];
    this.readmits.set(request.id, listeners);
    const finish = (admitted: boolean) => {
      if (this.readmits.get(request.id) !== listeners) return;
      this.readmits.delete(request.id);
      for (const listener of listeners) {
        try {
          listener(admitted);
        } catch (error) {
          console.warn('[admission] readmit listener failed:', error);
        }
      }
    };
    const attempt = () => {
      if (this.readmits.get(request.id) !== listeners) return;
      if (!this.stillEligible(request)) {
        if (this.waiting.get(request.id)?.pump === attempt) this.waiting.delete(request.id);
        finish(false);
        return;
      }
      if (this.admit({ ...request, priority: PARKED_RESUME_PRIORITY, pump: attempt, onDropped: () => finish(false) })) finish(true);
    };
    attempt();
  }

  /** The parked agent stopped (interrupt, archive, exit): its pending readmit ends as not admitted. */
  cancelReadmit(id: string): void {
    const listeners = this.readmits.get(id);
    if (!listeners) return;
    const waiter = this.waiting.get(id);
    if (waiter?.priority === PARKED_RESUME_PRIORITY) this.waiting.delete(id);
    this.readmits.delete(id);
    for (const listener of listeners) {
      try {
        listener(false);
      } catch (error) {
        console.warn('[admission] readmit listener failed:', error);
      }
    }
  }

  /** Whether a parked agent is still waiting for its slot back. */
  isReadmitting(id: string): boolean {
    return this.readmits.has(id);
  }

  writeStatus(id: string): { queuedFor?: string; writeLockHolder?: string } {
    const waiter = this.waiting.get(id);
    if (waiter?.block !== 'write-lock' || !waiter.writeScopeKey) return {};
    const label = this.opts.writeMutex?.holderOf(waiter.writeScopeKey)?.holderLabel;
    return { queuedFor: 'write-lock', ...(label ? { writeLockHolder: label } : {}) };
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
    const waiter = this.waiting.get(id);
    if (waiter) this.drop(waiter);
    this.cancelReadmit(id);
    if (this.active.delete(id)) this.poke();
    this.opts.writeMutex?.forget(id);
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.active.clear();
    const waiters = [...this.waiting.values()];
    this.waiting.clear();
    this.cooldowns.clear();
    for (const waiter of waiters) this.drop(waiter);
    for (const id of [...this.readmits.keys()]) this.cancelReadmit(id);
  }
}

const BLOCK_TEXT: Record<AdmissionBlock, string> = {
  capacity: '同时运行的子 Agent 已达上限',
  'cli-capacity': '这个 CLI 同时运行的子 Agent 已达上限',
  cooldown: '这个 CLI 刚报告用量限额，正在冷却',
  queue: '有优先级更高或更早排队的子 Agent 在前',
  'write-lock': '等待目录写锁（另一位 Agent 正在写入）',
};

export function describeAdmissionBlock(block: AdmissionBlock): string {
  return BLOCK_TEXT[block];
}
