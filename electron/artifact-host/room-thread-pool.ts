import type { AgentSessionManager, AgentSessionInfo } from '../orchestration/agent-session-manager.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { Thread } from './room-turn.js';
import { parseReply } from './room-stream.js';

type Idle = { session: AgentSessionInfo; scope: string; timer: NodeJS.Timeout };
// Only successful, read-only conversations can stay warm. A writer always closes
// through AgentSessionManager's exit fence, even when its provider thread resumes.
export class RoomThreadPool {
  private idle = new Map<string, Idle>();
  private closing = new Map<string, Promise<void>>();
  private failed = new Map<string, AgentSessionInfo>();
  private retiring = new Set<string>();
  private epoch = 0;
  constructor(
    private agents: AgentSessionManager,
    private threads: Record<string, Thread>,
    private ttl = 60000,
  ) {}
  take(member: string, scope: string) {
    const idle = this.idle.get(member);
    if (idle) {
      clearTimeout(idle.timer);
      this.idle.delete(member);
      if (idle.scope === scope && this.agents.roomReady?.(idle.session.id)) return idle.session;
      this.retire(idle.session);
    }
  }
  retire(session: AgentSessionInfo) {
    const active = this.closing.get(session.id);
    if (active) return active;
    this.retiring.add(session.id);
    this.failed.delete(session.id);
    const task = Promise.resolve().then(() => this.agents.close(session.id, { requireExit: true }));
    this.closing.set(session.id, task);
    void task.then(
      () => {
        this.closing.delete(session.id);
        this.retiring.delete(session.id);
      },
      () => {
        this.closing.delete(session.id);
        this.failed.set(session.id, session);
      },
    );
    return task;
  }
  get pending() {
    return this.retiring.size > 0;
  }
  evict(member: string) {
    const idle = this.idle.get(member);
    if (!idle) return;
    clearTimeout(idle.timer);
    this.idle.delete(member);
    return this.retire(idle.session);
  }
  async drain(reset = false, inFlight: Promise<unknown>[] = []) {
    this.epoch++;
    for (const session of [...this.failed.values()]) void this.retire(session);
    for (const key of this.idle.keys()) this.evict(key);

    const current = [...this.closing.values()];
    await Promise.allSettled(inFlight);
    const results = await Promise.allSettled([...current, ...this.closing.values()]);
    const failed = results.find((r) => r.status === 'rejected');
    if (failed || this.failed.size)
      throw Error('讨论线程退出未确认，请重试关闭' + (failed ? ' · ' + String(failed.reason) : ''));
    if (reset) for (const key of Object.keys(this.threads)) delete this.threads[key];
  }
  lease(member: string, scope: string) {
    if (this.failed.size) throw Error('旧讨论线程退出未确认，请重试关闭');
    const epoch = this.epoch;
    let prior = this.threads[member]?.scope === scope ? this.threads[member] : undefined;
    return {
      get prior() { return prior; },
      discard: () => {
        if (prior && this.threads[member] === prior) delete this.threads[member];
        prior = undefined;
      },
      session: this.take(member, scope),
      finish: async (
        session: AgentSessionInfo,
        usage: Record<string, number> | null | undefined,
        answer: string,
        signal: AbortSignal,
        context: string[] = [],
        landed?: { scope: string; stable: boolean; execution: Thread['execution']; codexTurnKeys?: string[] },
      ) => {
        if (
          this.retiring.has(session.id) ||
          epoch !== this.epoch ||
          signal.aborted
        )
          return false;
        const id = session.id;
        const metrics = () => this.agents.maintenanceState?.(id);
        let ratio = metrics()?.contextUsage?.ratio ?? 0;
        if (session.permission.readOnly && ratio >= 0.78 && metrics()?.supportsCompact) {
          const result = await this.agents.compactSession(id);
          if (result.status !== 'accepted' && session.provider === 'codex') {
            // In particular, the account may have changed between the answer
            // and automatic compaction. Keep the local exchange, retire its lease.
            if (prior && this.threads[member] === prior) delete this.threads[member];
            return false;
          }
          if (result.status === 'accepted') {
            while (this.agents.sessionBusy(id)) await delay(100, undefined, { signal });
            ratio = metrics()?.contextUsage?.ratio ?? ratio;
          }
        }
        if (epoch !== this.epoch || signal.aborted) return false;
        // A maintenance reconnect must never start a new writer outside the turn mutex.
        const fresh = ratio >= (session.permission.readOnly ? 0.85 : 0.78);
        const reusable = !fresh && !!session.providerSessionId && (!landed || landed.stable) &&
          (!landed?.codexTurnKeys || landed.codexTurnKeys.length < 4096);
        this.threads[member] = {
          scope: landed?.scope ?? scope,
          execution: landed?.execution,
          ...(reusable && landed?.codexTurnKeys ? { codexTurnKeys: landed.codexTurnKeys } : {}),
          id: reusable ? session.providerSessionId! : '',
          usage: ratio,
          input: (prior?.input ?? 0) + (usage?.inputTokens ?? usage?.input_tokens ?? 0),
          output: (prior?.output ?? 0) + (usage?.outputTokens ?? usage?.output_tokens ?? 0),
          cached: (prior?.cached ?? 0) + (usage?.cachedInputTokens ?? usage?.cached_input_tokens ?? 0),
          summary: fresh && (!landed || landed.stable)
            ? [...context, parseReply(answer).text.slice(0, 1600)].join('\n')
            : undefined,
        };
        if (!reusable || (landed && landed.scope !== scope) || session.sessionRole === 'orchestrator' || !session.permission.readOnly || !this.agents.roomReady?.(id)) return false;
        while (this.idle.size >= 2) this.evict(this.idle.keys().next().value!);
        const timer = setTimeout(() => this.evict(member), this.ttl);
        timer.unref();
        this.idle.set(member, { session, scope, timer });
        return true;
      },
    };
  }
}
