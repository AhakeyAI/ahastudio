import type { WorkstreamWakeEvent } from './workstream-wake-queue.js';
import { WorkstreamError, type Workstream } from './workstream-types.js';

/**
 * The objective of a Workstream: what "done" means (acceptance criteria), how much the host may spend
 * getting there (limits) and where it stands. The goal text itself stays `Workstream.goal`.
 *
 * The host never judges the work (ADR D7.1): it checks that progress happens and that a completion
 * claim carries evidence for every criterion; only the person marks an objective achieved.
 */
export type ObjectiveStatus = 'draft' | 'active' | 'proposed' | 'achieved' | 'paused';
export type ObjectivePauseReason = 'person' | 'interrupted' | 'budget' | 'no-progress' | 'blocked' | 'stuck' | 'restart';

export interface ObjectiveLimits {
  /** How many times the host may push an idle Orchestrator on. */
  maxFollowUps: number;
  /** Wall-clock hours since the budget started; null: no limit. */
  maxHours: number | null;
  /** Sub-agent turns since the budget started; null: no limit. */
  maxAgentTurns: number | null;
}

export interface WorkstreamObjective {
  /** Changes with every decision of the person, so a wake composed for an older state is recognized. */
  revision: number;
  criteria: string[];
  limits: ObjectiveLimits;
  /** False: an active objective waits for the person after the app was restarted. */
  resumeOnRestart: boolean;
  status: ObjectiveStatus;
  /** The goal the Orchestrator proposed; it becomes `Workstream.goal` once the person approves. Null unless a draft. */
  draftGoal: string | null;
  pauseReason: ObjectivePauseReason | null;
  /** Why it is paused, or the person's feedback on a rejected completion claim. */
  note: string | null;
  /** When the person started this objective; unlike `startedAt` it never moves. */
  createdAt: number;
  /** When the budget started, moved on by every stretch it was stopped. */
  startedAt: number;
  /** When it last stopped being active; the used hours stand still from then on. Null while active. */
  stoppedAt: number | null;
  followUps: number;
  baselineTurns: number;
  /** Consecutive idle checks that found nothing changed since the previous one. */
  noProgress: number;
  signature: string | null;
  /** One entry per criterion, in order, once the Orchestrator claimed completion. */
  evidence: string[] | null;
  updatedAt: number;
}

export interface ObjectiveInput { goal: string; criteria: string[]; limits: ObjectiveLimits; resumeOnRestart?: boolean }
export type ObjectiveAction = 'pause' | 'resume' | 'confirm' | 'reject' | 'clear';

/** Throws unless the running turn was started by the person's own message sent after `since`; resolves to their words. */
export type ObjectiveChatApproval = (since: number, action: string) => string;

export interface ObjectiveView {
  /** The Workstream's goal, or the proposed one of a draft. */
  goal: string;
  objective: Omit<WorkstreamObjective, 'signature' | 'baselineTurns' | 'revision' | 'draftGoal'> | null;
  usage: { followUps: number; hours: number; agentTurns: number } | null;
  /** What an active objective is waiting for right now; null: nothing, the next idle check pushes it on. */
  waiting: 'person' | 'agents' | null;
  /** What a new objective of this Workstream starts with. */
  resumeByDefault: boolean;
}

export const DEFAULT_OBJECTIVE_LIMITS: ObjectiveLimits = { maxFollowUps: 10, maxHours: 8, maxAgentTurns: null };
export const OBJECTIVE_MAX_CRITERIA = 12;
export const OBJECTIVE_CRITERION_MAX_CHARS = 500;
export const OBJECTIVE_NOTE_MAX_CHARS = 1_000;
const GOAL_MAX_CHARS = 4_000;
const EVIDENCE_MAX_CHARS = 1_000;
/** Idle checks without any change before the host stops pushing. */
export const OBJECTIVE_NO_PROGRESS_LIMIT = 3;
/** How long everything must have been quiet before the host pushes. */
export const OBJECTIVE_QUIET_MS = 2 * 60_000;
/** Below the wake queue's 4 KiB per-event cap, so an objective wake never spills into a document. */
const WAKE_TEXT_MAX_BYTES = 3_500;
const WAKE_KEY_PREFIX = 'objective:';
const HOUR_MS = 3_600_000;

const PAUSE_LABELS: Record<ObjectivePauseReason, string> = {
  person: '人暂停了目标', interrupted: '协调者的上一轮被中断', budget: '预算已用完', 'no-progress': '连续几次检查都没有新进展', blocked: '协调者报告无法继续',
  stuck: '子 Agent 收不到消息', restart: '应用重启后等人确认',
};

/** Pauses that only stop the pushing: the Orchestrator may still clear up what is stuck. */
const DISPATCH_WHILE_PAUSED: ReadonlySet<ObjectivePauseReason> = new Set(['no-progress', 'blocked', 'stuck']);

const invalid = (message: string): never => { throw new WorkstreamError('invalid_argument', message); };
const refused = (message: string, reason: string): never => { throw new WorkstreamError('operation_rejected', message, { reason }); };

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
}

function whole(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return invalid(`${label}必须是 ${min} 到 ${max} 之间的整数。`);
  return value;
}

export function parseObjectiveLimits(value: ObjectiveLimits): ObjectiveLimits {
  const { maxHours } = value;
  if (maxHours !== null && !(typeof maxHours === 'number' && maxHours > 0 && maxHours <= 720)) invalid('最长时间必须大于 0，且不超过 720 小时。');
  return {
    maxFollowUps: whole(value.maxFollowUps, 1, 200, '自动推进次数'),
    maxHours,
    maxAgentTurns: value.maxAgentTurns === null ? null : whole(value.maxAgentTurns, 1, 10_000, '子 Agent 轮次'),
  };
}

export function parseObjectiveCriteria(value: readonly unknown[]): string[] {
  const criteria = value.map((entry) => (typeof entry === 'string' ? entry.trim() : '')).filter(Boolean);
  if (criteria.length === 0) invalid('至少写一条验收标准。');
  if (criteria.length > OBJECTIVE_MAX_CRITERIA) invalid(`验收标准最多 ${OBJECTIVE_MAX_CRITERIA} 条。`);
  if (criteria.some((entry) => entry.length > OBJECTIVE_CRITERION_MAX_CHARS)) invalid(`每条验收标准不超过 ${OBJECTIVE_CRITERION_MAX_CHARS} 字。`);
  return criteria;
}

/** A stored record, or null when it cannot be trusted (the objective is then off, never guessed). */
function restoreObjective(value: unknown): WorkstreamObjective | null {
  try {
    const raw = value as WorkstreamObjective;
    const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : invalid('count'));
    if (!['draft', 'active', 'proposed', 'achieved', 'paused'].includes(raw.status)) return null;
    if (raw.status === 'draft' && (typeof raw.draftGoal !== 'string' || !raw.draftGoal)) return null;
    const evidence = Array.isArray(raw.evidence) ? raw.evidence.map(String) : null;
    return {
      revision: count(raw.revision), criteria: parseObjectiveCriteria(raw.criteria), limits: parseObjectiveLimits(raw.limits), resumeOnRestart: raw.resumeOnRestart === true, status: raw.status,
      pauseReason: raw.status === 'paused' ? (raw.pauseReason && raw.pauseReason in PAUSE_LABELS ? raw.pauseReason : 'person') : null,
      draftGoal: raw.status === 'draft' ? raw.draftGoal : null, note: typeof raw.note === 'string' ? raw.note : null,
      createdAt: count(raw.createdAt ?? raw.startedAt), startedAt: count(raw.startedAt), stoppedAt: raw.status === 'active' ? null : count(raw.stoppedAt ?? raw.updatedAt), followUps: count(raw.followUps), baselineTurns: count(raw.baselineTurns), noProgress: count(raw.noProgress),
      signature: typeof raw.signature === 'string' ? raw.signature : null, evidence, updatedAt: count(raw.updatedAt),
    };
  } catch {
    return null;
  }
}

/** Where objectives are kept (`app-state.db`, one document per Workstream). */
export interface ObjectiveStorage {
  readObjectives(): Promise<{ workstreamId: string; objective: unknown }[]>;
  saveObjective(input: { workstreamId: string; objective: Record<string, unknown> | null }): Promise<unknown>;
}

/** The stored objectives, held in memory; a change is visible only once it is durable. */
export class WorkstreamObjectives {
  private readonly records = new Map<string, WorkstreamObjective>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly storage: ObjectiveStorage) {}

  async load(): Promise<void> {
    for (const { workstreamId, objective } of await this.storage.readObjectives()) {
      const record = restoreObjective(objective);
      if (!record) {
        console.warn(`[workstream] the stored objective of ${workstreamId} is not readable; it stays off`);
        continue;
      }
      const wait = record.status === 'active' && !record.resumeOnRestart;
      if (wait) Object.assign(record, { status: 'paused', pauseReason: 'restart', note: null, stoppedAt: Date.now() });
      // In memory first: a failed write must not let the objective spend quota unasked.
      this.records.set(workstreamId, record);
      if (wait) await this.update(workstreamId, (current) => current).catch((error) => console.warn('[workstream] could not save the restart pause of an objective:', error));
    }
  }

  get(workstreamId: string): WorkstreamObjective | null {
    return structuredClone(this.records.get(workstreamId) ?? null);
  }

  ids(): string[] { return [...this.records.keys()]; }

  /**
   * One serialized change: `change` gets the current record and returns the next one, null to remove it,
   * or undefined to leave it (the promise then resolves to false).
   */
  update(workstreamId: string, change: (current: WorkstreamObjective | null) => WorkstreamObjective | null | undefined): Promise<boolean> {
    const run = this.writes.then(async () => {
      const next = change(this.get(workstreamId));
      if (next === undefined) return false;
      await this.storage.saveObjective({ workstreamId, objective: next as unknown as Record<string, unknown> | null });
      if (next) this.records.set(workstreamId, structuredClone(next));
      else this.records.delete(workstreamId);
      return true;
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  async forget(workstreamId: string): Promise<void> {
    await this.update(workstreamId, (current) => (current ? null : undefined));
  }
}

/** What the loop reads from and does to the running Workstream (bound by `WorkstreamService`). */
export interface ObjectiveHost {
  workstream(id: string): Workstream | undefined;
  /** The Workstream may take host-started work: not archived, read-only or being deleted. */
  available(id: string): boolean;
  setGoal(id: string, goal: string): Promise<void>;
  /** Turns of every sub-agent so far, archived ones included. */
  agentTurns(id: string): number;
  waitingOn(id: string): 'person' | 'agents' | null;
  /** Names the agents when all that is left to wait for are messages nothing will deliver; else null. */
  stuckAgents(id: string): string | null;
  /** The Orchestrator conversation could take a system turn now and nothing is queued for it. */
  orchestratorReady(id: string): boolean;
  orchestratorInterrupted(id: string): Promise<boolean>;
  /** Sub-agents work here without asking, so an app restart need not stop the objective either. */
  resumeByDefault?(id: string): boolean;
  /** Changes when the work itself moved (task states, sub-agent turns, documents), not on notes or chatter. */
  progressSignature(id: string): Promise<string>;
  wake(id: string, event: WorkstreamWakeEvent): void;
  record(id: string, from: 'user' | 'host' | 'orchestrator', summary: string): void;
  changed(id: string): void;
  now(): number;
}

/**
 * Keeps an unfinished objective moving: when the Orchestrator and every sub-agent have been quiet for a
 * while and nobody waits on the person, the Orchestrator gets one system turn. It stops at the person's
 * limits and when nothing changes any more.
 */
export class WorkstreamObjectiveLoop {
  private readonly quietSince = new Map<string, number>();
  private sweeping = false;

  constructor(readonly objectives: WorkstreamObjectives, private readonly host: ObjectiveHost, private readonly quietMs = OBJECTIVE_QUIET_MS) {}

  static isObjectiveWake(event: Pick<WorkstreamWakeEvent, 'dedupeKey'>): boolean {
    return event.dedupeKey?.startsWith(WAKE_KEY_PREFIX) ?? false;
  }

  view(id: string): ObjectiveView {
    const record = this.objectives.get(id);
    const goal = record?.draftGoal ?? this.host.workstream(id)?.goal ?? '';
    const resumeByDefault = this.host.resumeByDefault?.(id) ?? false;
    if (!record) return { goal, objective: null, usage: null, waiting: null, resumeByDefault };
    const { signature: _signature, baselineTurns: _baseline, revision: _revision, draftGoal: _draftGoal, ...objective } = record;
    return {
      goal, objective, usage: this.usage(id, record), waiting: record.status === 'active' ? this.host.waitingOn(id) : null, resumeByDefault,
    };
  }

  private usage(id: string, record: WorkstreamObjective): { followUps: number; hours: number; agentTurns: number } {
    return {
      followUps: record.followUps,
      hours: Math.max(0, (record.stoppedAt ?? this.host.now()) - record.startedAt) / HOUR_MS,
      agentTurns: Math.max(0, this.host.agentTurns(id) - record.baselineTurns),
    };
  }

  /** The limit that is used up while work may still be running, or null. Follow-ups only count at the next push. */
  private overLimit(id: string, record: WorkstreamObjective): string | null {
    const used = this.usage(id, record);
    if (record.limits.maxHours !== null && used.hours >= record.limits.maxHours) return `已运行 ${record.limits.maxHours} 小时，达到时间上限。`;
    if (record.limits.maxAgentTurns !== null && used.agentTurns >= record.limits.maxAgentTurns) {
      return `子 Agent 已运行 ${used.agentTurns} 轮，达到上限 ${record.limits.maxAgentTurns} 轮。`;
    }
    return null;
  }

  private fresh(id: string, signature: string): Pick<WorkstreamObjective, 'startedAt' | 'stoppedAt' | 'followUps' | 'baselineTurns' | 'noProgress' | 'signature' | 'updatedAt'> {
    const now = this.host.now();
    return { startedAt: now, stoppedAt: null, followUps: 0, baselineTurns: this.host.agentTurns(id), noProgress: 0, signature, updatedAt: now };
  }

  private spent(id: string, record: WorkstreamObjective): boolean {
    return record.followUps >= record.limits.maxFollowUps || this.overLimit(id, record) !== null;
  }

  /** Goes on where it stopped: the rest of the budget is still there, and only a spent one starts over. */
  private goOn(id: string, current: WorkstreamObjective, signature: string): Partial<WorkstreamObjective> {
    if (this.spent(id, current)) return this.fresh(id, signature);
    const now = this.host.now();
    return { startedAt: current.startedAt + (now - (current.stoppedAt ?? now)), stoppedAt: null, noProgress: 0, signature, updatedAt: now };
  }

  /** Clock-based, so a wake from before the objective was cleared never matches the next one. */
  private nextRevision(current: WorkstreamObjective | null): number {
    return Math.max(this.host.now(), (current?.revision ?? 0) + 1);
  }

  // The person ------------------------------------------------------------------------------------

  /** Sets or changes the objective. A paused one stays paused; a running one keeps the budget it already used. */
  async save(id: string, input: ObjectiveInput): Promise<void> {
    const goal = input.goal.trim();
    if (!goal) invalid('请写明目标。');
    const criteria = parseObjectiveCriteria(input.criteria);
    const limits = parseObjectiveLimits(input.limits);
    const signature = await this.host.progressSignature(id);
    await this.host.setGoal(id, goal);
    let approved = false;
    await this.objectives.update(id, (current) => {
      approved = current?.status === 'draft';
      const next = { criteria, limits, resumeOnRestart: input.resumeOnRestart ?? current?.resumeOnRestart ?? this.host.resumeByDefault?.(id) ?? false, evidence: null, revision: this.nextRevision(current), updatedAt: this.host.now() };
      if (current?.status === 'paused') return { ...current, ...next };
      if (current?.status === 'active') return { ...current, ...next, note: null, noProgress: 0, signature };
      const createdAt = current?.status === 'proposed' ? current.createdAt : this.host.now();
      return { ...next, status: 'active', draftGoal: null, pauseReason: null, note: null, createdAt, ...this.fresh(id, signature) };
    });
    const record = this.objectives.get(id)!;
    this.host.record(id, 'user', `${approved ? '人同意了协调者提议的目标' : '人设定了目标'}：${clip(goal, 300)}（验收标准 ${criteria.length} 条）`);
    this.settled(id);
    if (record.status === 'active') this.push(id, record, 'P0', `${approved ? '人同意了你提议的目标（以下面的内容为准）' : '人设定或修改了这个 Workstream 的目标'}，请持续推进，直到每条验收标准都满足。`);
  }

  async act(id: string, action: ObjectiveAction, note = ''): Promise<void> {
    const text = note.trim();
    if (text.length > OBJECTIVE_NOTE_MAX_CHARS) invalid(`说明不超过 ${OBJECTIVE_NOTE_MAX_CHARS} 字。`);
    const signature = action === 'resume' || action === 'reject' ? await this.host.progressSignature(id) : '';
    let renewed = false;
    let draft = false;
    await this.objectives.update(id, (current) => {
      if (!current) return refused('还没有设定目标。', 'no_objective');
      renewed = this.spent(id, current);
      draft = current.status === 'draft';
      const next = { ...current, revision: this.nextRevision(current), updatedAt: this.host.now() };
      const expect = (...states: ObjectiveStatus[]) => { if (!states.includes(current.status)) refused('目标的状态已经变化，请刷新后再试。', 'objective_changed'); };
      switch (action) {
        case 'pause':
          expect('active');
          return { ...next, status: 'paused', pauseReason: 'person', note: text || null, stoppedAt: this.host.now() };
        case 'resume':
          expect('paused');
          return { ...next, status: 'active', pauseReason: null, note: text || null, evidence: null, ...this.goOn(id, current, signature) };
        case 'reject':
          expect('proposed');
          if (!text) invalid('请说明还差什么。');
          return { ...next, status: 'active', note: text, evidence: null, ...this.goOn(id, current, signature) };
        case 'confirm':
          expect('proposed');
          return { ...next, status: 'achieved', note: null };
        case 'clear':
          return null;
      }
    });
    const said: Record<ObjectiveAction, string> = {
      pause: '人暂停了目标', resume: `人让目标继续推进${renewed ? '（预算重新计算）' : ''}`, reject: '人认为目标还没有达成', confirm: '人确认目标已达成', clear: draft ? '人没有采用协调者提议的目标' : '人清除了目标设置',
    };
    this.host.record(id, 'user', `${said[action]}${text ? `：${clip(text, 400)}` : ''}`);
    this.settled(id);
    const record = this.objectives.get(id);
    if (record?.status !== 'active') return;
    this.push(id, record, 'P0', action === 'reject' ? '人看过你的完成报告，认为目标还没有达成。' : '人让目标继续推进。');
  }

  // The Orchestrator -------------------------------------------------------------------------------

  /**
   * `ReportObjective`: read the contract, propose one, start what the person agreed to in the conversation,
   * claim completion with evidence, or say that nothing can go on.
   */
  async report(id: string, args: Record<string, unknown>, approval: ObjectiveChatApproval): Promise<Record<string, unknown>> {
    if (args.status === 'propose') return this.propose(id, args);
    const record = this.objectives.get(id);
    if (!record) return refused('这个 Workstream 没有设定目标，无需报告。人要你把一件事持续做到完成时，可以用 ReportObjective(status="propose") 提议一个。', 'no_objective');
    if (args.status === 'read') return { ...this.view(id) };
    if (args.status === 'start') return this.start(id, record, args, approval);
    if (record.status === 'draft') return refused('提议的目标还没有得到人的同意。', 'objective_not_approved');
    if (args.status === 'achieved') {
      const evidence = Array.isArray(args.evidence) ? args.evidence.map((entry) => (typeof entry === 'string' ? entry.trim() : '')) : [];
      if (evidence.length !== record.criteria.length || evidence.some((entry) => !entry)) {
        invalid(`evidence 必须按顺序为每条验收标准各写一条证据（共 ${record.criteria.length} 条）：\n${record.criteria.map((entry, i) => `${i + 1}. ${entry}`).join('\n')}`);
      }
      if (evidence.some((entry) => entry.length > EVIDENCE_MAX_CHARS)) invalid(`每条证据不超过 ${EVIDENCE_MAX_CHARS} 字；更长的内容请发布到共享空间后引用。`);
      await this.objectives.update(id, (current) => {
        if (!current || current.revision !== record.revision) return refused('人刚刚修改了目标，请用 ReportObjective(status="read") 重新核对。', 'objective_changed');
        if (current.status === 'achieved') return refused('人已经确认目标达成。', 'objective_changed');
        return { ...current, status: 'proposed', pauseReason: null, note: null, evidence, stoppedAt: current.stoppedAt ?? this.host.now(), updatedAt: this.host.now() };
      });
      this.host.record(id, 'orchestrator', `报告目标已达成，等待人确认：${clip(evidence.join('；'), 600)}`);
      this.settled(id);
      return { status: 'proposed', note: '已交给人确认。只有人能把目标标记为达成；确认前宿主不再催促，请不要继续派发新工作。' };
    }
    if (args.status === 'blocked') {
      const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
      if (!reason) invalid('status="blocked" 需要 reason：说明卡在哪里、需要人做什么。');
      if (reason.length > OBJECTIVE_NOTE_MAX_CHARS) invalid(`reason 不超过 ${OBJECTIVE_NOTE_MAX_CHARS} 字。`);
      if (record.status !== 'active') return refused('目标当前没有在推进。', 'objective_changed');
      await this.pause(id, record.revision, 'blocked', reason, 'orchestrator');
      return { status: 'paused', note: '目标已暂停，等人处理后继续。' };
    }
    return invalid('status 必须是 read、propose、start、achieved 或 blocked。');
  }

  /** Stores a draft; nothing starts and `Workstream.goal` stays as it is until the person approves. */
  private async propose(id: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
    if (!goal) invalid('status="propose" 需要 goal：写明要达成的结果。');
    if (goal.length > GOAL_MAX_CHARS) invalid(`goal 不超过 ${GOAL_MAX_CHARS} 字。`);
    const criteria = parseObjectiveCriteria(Array.isArray(args.criteria) ? args.criteria : []);
    const asked = args.limits && typeof args.limits === 'object' ? args.limits as Partial<ObjectiveLimits> : {};
    await this.objectives.update(id, (current) => {
      if (current && current.status !== 'draft' && current.status !== 'achieved') {
        return refused('已经有一个目标了，只有人能修改它；需要改动时请告诉人。', 'objective_exists');
      }
      const base = current?.status === 'draft' ? current.limits : DEFAULT_OBJECTIVE_LIMITS;
      const limits = parseObjectiveLimits({
        maxFollowUps: asked.maxFollowUps ?? base.maxFollowUps, maxHours: asked.maxHours ?? base.maxHours, maxAgentTurns: asked.maxAgentTurns ?? base.maxAgentTurns,
      });
      const fresh = this.fresh(id, '');
      return {
        revision: this.nextRevision(current), criteria, limits, resumeOnRestart: this.host.resumeByDefault?.(id) ?? false, status: 'draft', draftGoal: goal, pauseReason: null, note: null, evidence: null,
        createdAt: fresh.updatedAt, ...fresh, stoppedAt: fresh.updatedAt, signature: null,
      };
    });
    this.host.record(id, 'orchestrator', `提议了目标，等待人同意：${clip(goal, 300)}（验收标准 ${criteria.length} 条）`);
    this.settled(id);
    return {
      status: 'draft', limits: this.objectives.get(id)!.limits,
      note: '已提交给人，还没有开始。请在回复里写出目标、验收标准和预算，请人同意或提出修改，然后结束这一轮。人在后面的消息里同意后，用 ReportObjective(status="start") 开始；要修改就重新 propose。',
    };
  }

  /** The person agreed in the conversation: starts a draft, resumes a paused objective, or goes on after a completion claim. */
  private async start(id: string, record: WorkstreamObjective, args: Record<string, unknown>, approval: ObjectiveChatApproval): Promise<Record<string, unknown>> {
    if (record.status === 'active') return { status: 'active', note: '目标已经在推进，直接继续工作即可。' };
    if (record.status === 'achieved') return refused('人已经确认目标达成；有新的目标请用 status="propose" 提议。', 'objective_changed');
    const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
    if (reason.length > OBJECTIVE_NOTE_MAX_CHARS) invalid(`reason 不超过 ${OBJECTIVE_NOTE_MAX_CHARS} 字。`);
    const draft = record.status === 'draft';
    // The later of both: a claim made while paused keeps its older `stoppedAt`.
    const words = approval(Math.max(record.stoppedAt ?? 0, record.updatedAt), draft ? '开始提议的目标' : '继续目标');
    const signature = await this.host.progressSignature(id);
    if (draft) await this.host.setGoal(id, record.draftGoal!);
    await this.objectives.update(id, (current) => {
      if (!current || current.revision !== record.revision || current.status !== record.status) return refused('目标的状态刚刚变化，请用 ReportObjective(status="read") 重新核对。', 'objective_changed');
      const next = { ...current, revision: this.nextRevision(current), status: 'active' as const, draftGoal: null, pauseReason: null, note: reason || null, evidence: null };
      return draft ? { ...next, createdAt: this.host.now(), ...this.fresh(id, signature) } : { ...next, ...this.goOn(id, current, signature) };
    });
    this.host.record(id, 'user', `人在对话中${draft ? '同意了提议的目标' : '让目标继续推进'}（「${clip(words, 200)}」）`);
    this.settled(id);
    return { ...this.view(id), note: '目标已开始推进，请现在就继续工作，直到每条验收标准都满足。' };
  }

  /**
   * Refuses new sub-agent work the Orchestrator starts on its own once the objective is stopped by the
   * person or its budget. A turn the person's own message started is always free to dispatch.
   */
  assertMayDispatch(id: string, personTurn: boolean): void {
    const record = this.objectives.get(id);
    if (!record || personTurn) return;
    let why: string | null = null;
    if (record.status === 'active') {
      why = this.overLimit(id, record);
      if (why) void this.pause(id, record.revision, 'budget', why).catch((error) => console.warn('[workstream] could not pause an objective:', error));
    } else if (record.status === 'paused' && !DISPATCH_WHILE_PAUSED.has(record.pauseReason ?? 'person')) {
      why = `${PAUSE_LABELS[record.pauseReason ?? 'person']}。${record.note ?? ''}`;
    }
    if (why) refused(`目标已停止推进，不能再派发新工作：${why} 请整理现状并简短告诉人；人继续目标或亲自发消息安排后才能派发。人在后面的消息里让你继续时，先调用 ReportObjective(status="start")。`, 'objective_stopped');
  }

  /** What the Orchestrator's instructions and briefings say about the objective. */
  promptLines(id: string, maxChars = OBJECTIVE_CRITERION_MAX_CHARS): string[] {
    const record = this.objectives.get(id);
    if (!record) return [];
    return [
      ...(record.draftGoal ? [`Proposed objective, not approved yet: ${clip(record.draftGoal, maxChars)}`] : []),
      `Objective: ${record.status}${record.pauseReason ? ` (${record.pauseReason})` : ''}. Acceptance criteria:`,
      ...record.criteria.map((entry, i) => `${i + 1}. ${clip(entry, maxChars)}`),
    ];
  }

  /** Goes with the person's own message while the objective waits for a word from them; empty otherwise. */
  personTurnNote(id: string): string {
    const record = this.objectives.get(id);
    const waits: Partial<Record<ObjectiveStatus, string>> = {
      draft: `The objective you proposed ("${clip(record?.draftGoal ?? '', 200)}") waits for the person's approval. If this message approves it, call ReportObjective(status="start") first; if they want changes, propose it again.`,
      paused: `The objective is paused (${PAUSE_LABELS[record?.pauseReason ?? 'person']}${record?.note ? `: ${clip(record.note, 200)}` : ''}). If this message tells you to go on with it, call ReportObjective(status="start", reason=<what they decided>) first.`,
      proposed: 'You reported the objective as done; the person confirms that in the app. If this message says something is still missing, call ReportObjective(status="start", reason=<what is missing>) first.',
    };
    const text = record && waits[record.status];
    return text ? `[Host notice, not from the person] ${text} Otherwise just do what the message asks; the objective stays as it is.\n\n` : '';
  }

  // Idle check -------------------------------------------------------------------------------------

  /** Called every minute. Resolves to the Workstreams that were pushed. */
  async sweep(): Promise<string[]> {
    if (this.sweeping) return [];
    this.sweeping = true;
    const pushed: string[] = [];
    try {
      for (const id of this.objectives.ids()) {
        try {
          if (await this.check(id)) pushed.push(id);
        } catch (error) {
          console.warn(`[workstream] objective check of ${id} failed:`, error);
        }
      }
    } finally {
      this.sweeping = false;
    }
    return pushed;
  }

  private quiet(id: string): boolean {
    return this.host.available(id) && this.host.waitingOn(id) === null && this.host.orchestratorReady(id);
  }

  private async check(id: string): Promise<boolean> {
    const record = this.objectives.get(id);
    if (record?.status !== 'active' || !this.host.available(id)) {
      this.quietSince.delete(id);
      return false;
    }
    const spent = this.overLimit(id, record);
    if (spent) {
      await this.pause(id, record.revision, 'budget', spent);
      return false;
    }
    if (!this.quiet(id)) {
      this.quietSince.delete(id);
      // Only once the Orchestrator is done with the last reminder, so it had its chance to clear it.
      const stuck = this.host.waitingOn(id) === 'agents' && this.host.orchestratorReady(id) ? this.host.stuckAgents(id) : null;
      if (stuck) await this.pause(id, record.revision, 'stuck', stuck);
      return false;
    }
    const now = this.host.now();
    const since = this.quietSince.get(id) ?? now;
    this.quietSince.set(id, since);
    if (now - since < this.quietMs) return false;
    if (await this.host.orchestratorInterrupted(id)) {
      await this.pause(id, record.revision, 'interrupted', '协调者的上一轮没有正常结束，宿主没有自动重新开始。');
      return false;
    }
    if (record.followUps >= record.limits.maxFollowUps) {
      await this.pause(id, record.revision, 'budget', `宿主已自动推进 ${record.followUps} 次，达到上限。`);
      return false;
    }
    const signature = await this.host.progressSignature(id);
    const noProgress = signature === record.signature ? record.noProgress + 1 : 0;
    if (noProgress >= OBJECTIVE_NO_PROGRESS_LIMIT) {
      await this.pause(id, record.revision, 'no-progress', `连续 ${OBJECTIVE_NO_PROGRESS_LIMIT} 次检查，任务状态、子 Agent 轮次和共享文档都没有变化。`);
      return false;
    }
    // The count is durable before the turn starts: a crash may cost one push, never grant an extra one.
    const counted = await this.objectives.update(id, (current) => (
      current?.status === 'active' && current.revision === record.revision && this.quiet(id)
        ? { ...current, followUps: current.followUps + 1, noProgress, signature, updatedAt: this.host.now() } : undefined));
    this.quietSince.delete(id);
    if (!counted) return false;
    const current = this.objectives.get(id)!;
    this.host.record(id, 'host', `目标还没有达成，且所有 Agent 都空闲：已让协调者继续推进（第 ${current.followUps}/${current.limits.maxFollowUps} 次）。`);
    this.host.changed(id);
    this.push(id, current, 'P1', `目标还没有达成，但你和所有子 Agent 都空闲了。${noProgress ? `距上次检查没有新进展（${noProgress}/${OBJECTIVE_NO_PROGRESS_LIMIT}），请换个办法，不要重复同样的步骤。` : ''}`);
    return true;
  }

  private async pause(id: string, revision: number, reason: ObjectivePauseReason, note: string, from: 'host' | 'orchestrator' = 'host'): Promise<void> {
    const paused = await this.objectives.update(id, (current) => (
      current?.status === 'active' && current.revision === revision
        ? { ...current, status: 'paused', pauseReason: reason, note, stoppedAt: this.host.now(), updatedAt: this.host.now() } : undefined));
    if (!paused) return;
    this.host.record(id, from, `目标已暂停（${PAUSE_LABELS[reason]}）：${clip(note, 600)}`);
    this.settled(id);
  }

  private settled(id: string): void {
    this.quietSince.delete(id);
    this.host.changed(id);
  }

  private push(id: string, record: WorkstreamObjective, priority: 'P0' | 'P1', lead: string): void {
    this.host.wake(id, {
      priority, kind: 'notice', text: this.wakeText(id, record, lead), dedupeKey: `${WAKE_KEY_PREFIX}${id}:${record.revision}`,
      stale: () => {
        const current = this.objectives.get(id);
        return current?.status !== 'active' || current.revision !== record.revision;
      },
    });
  }

  private wakeText(id: string, record: WorkstreamObjective, lead: string): string {
    const used = this.usage(id, record);
    const { limits } = record;
    const budget = [
      `自动推进 ${used.followUps}/${limits.maxFollowUps} 次`,
      ...(limits.maxHours === null ? [] : [`${used.hours.toFixed(1)}/${limits.maxHours} 小时`]),
      ...(limits.maxAgentTurns === null ? [] : [`子 Agent ${used.agentTurns}/${limits.maxAgentTurns} 轮`]),
    ].join('，');
    const compose = (goalMax: number, criterionMax: number, cut: boolean) => [
      `[objective] ${lead}`,
      `目标：${clip(this.host.workstream(id)?.goal ?? '', goalMax)}`,
      '验收标准：',
      ...record.criteria.map((entry, i) => `${i + 1}. ${clip(entry, criterionMax)}`),
      ...(record.note ? [`人的说明：${clip(record.note, cut ? 200 : OBJECTIVE_NOTE_MAX_CHARS)}`] : []),
      ...(cut ? ['（以上有节略，完整内容用 ReportObjective(status="read") 读取）'] : []),
      `预算已用：${budget}。`,
      '请选一种做法：派发或推进下一步；需要人决定时用 AskUser；每条标准都满足且你核对过证据时用 ReportObjective(status="achieved", evidence=[逐条证据])；确实无法继续时用 ReportObjective(status="blocked", reason)。不要只回复状态。',
    ].join('\n');
    const full = compose(4_000, OBJECTIVE_CRITERION_MAX_CHARS, false);
    return Buffer.byteLength(full, 'utf8') <= WAKE_TEXT_MAX_BYTES ? full : compose(150, 40, true);
  }

  forget(id: string): Promise<void> {
    this.quietSince.delete(id);
    return this.objectives.forget(id);
  }
}
