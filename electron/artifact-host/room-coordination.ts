import type { OfficeCaller } from '../agent-runtime/tool-defs.js';
import type { OfficeWriter } from './office-writer.js';
import type { WorkerTimelineSnapshot, WorkerTimelinePatch } from '../orchestration/worker-timeline.js';
import type { WorkstreamSnapshotView } from '../workstream/workstream-view.js';
import { initialRoomRemovalCheck } from './room-directory.js';
import type { RoomAddress } from '../artifacts/room-directory.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileDurable } from '../persistence/durable-file-write.js';
import { existsSync } from 'node:fs';
import { identity, roomRepository } from './room-relocate.js';
import type { AgentSessionManager } from '../orchestration/agent-session-manager.js';
import type { TurnDelivery } from '../orchestration/agent-session-driver.js';
import type { WorkstreamService } from '../workstream/workstream-service.js';
import type { SwarmService } from '../swarm/swarm-service.js';
import { writeScopeKey } from '../agent-runtime/workspace-write-mutex.js';
import { shortBranchName } from '../agent-runtime/git-delivery-policy.js';
import { FULL_GIT_OID } from '../git/git-exec.js';
import type { WorkstreamWakeEvent } from '../workstream/workstream-wake-queue.js';
import { taskBlockerIds } from '../workstream/workstream-task-deps.js';
import type { LocalCheckoutConsent } from '../git/git-merge.js';
import { WorkstreamError, type WorkstreamAgent, type WorkstreamTask } from '../workstream/workstream-types.js';
import { isWorkstreamReadCall, type WorkstreamCaller } from '../workstream/workstream-permissions.js';

type GitApproval = { id: string; actorId: string | null; swarmId?: string | null; sourceTask?: string | null };
const task = z.strictObject({
  title: z.string().trim().min(1).max(160), role: z.string().trim().min(1).max(80),
  writes: z.boolean(), dependsOn: z.array(z.number().int().positive()).max(16),
});
const proposal = z.strictObject({
  summary: z.string().trim().min(1).max(600), tasks: z.array(task).min(1).max(16),
}).refine(p => p.tasks.every((t, index) => t.dependsOn.every(n => n <= index)));
export type RoomPlan = z.infer<typeof proposal> & { id: string };

export function readRoomPlan(answer: string): RoomPlan | undefined {
  let value;
  try { value = JSON.parse(answer.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '')); }
  catch { return; }
  if (!value || !Object.hasOwn(value, 'roomPlan')) return;
  const parsed = proposal.safeParse(value.roomPlan);
  if (!parsed.success) throw Error('编排计划字段或依赖顺序有误，未启动子任务。请林夏重新规划。');
  return { ...parsed.data, id: randomUUID() };
}

// Only routing and admission state lives here. SystemWakeQueue is the sole owner
// of wake contents and receipts, including across a change of coordinator.
const route = z.object({
  roomId: z.uuid().optional(),
  taskRooms: z.record(z.string(), z.uuid()).optional(),
  taskArtifacts: z.record(z.string(), z.string()).optional(),
  taskVersions: z.record(z.string(), z.string()).optional(),
  workbenchWakes: z.array(z.string()).optional(),
  turns: z.record(z.string(), z.object({
    agent: z.string(), task: z.string(), room: z.uuid(), session: z.string(), artifact: z.string(), version: z.string().optional(),
  })).optional(),
  askRooms: z.record(z.string(), z.uuid()).optional(),
  overflowRooms: z.record(z.string(), z.uuid()).optional(),
  root: z.string(), proof: z.string(), artifact: z.string().nullable(),
  state: z.enum(['ready', 'paused', 'detached']), unknown: z.boolean(),
  approval: z.object({
    id: z.string(), tasks: z.array(task.extend({ taskId: z.string().optional(), closed: z.boolean().optional() })),
  }).optional(),
  repoProof: z.string().optional(), isolated: z.array(z.string()).default([]),
  trees: z.record(z.string(), z.string()).default({}),
});
type Route = z.infer<typeof route>;
type Endpoint = {
  roomId?: string; root: string; artifact: () => string; version?: () => string; writable: () => boolean; busy: () => boolean;
  wake: (prompt: string) => Promise<TurnDelivery>; changed: () => void;
};
export class RoomCoordination {
  office?:OfficeWriter;
  offersOffice({id,session,agent,task,team}:OfficeCaller) {
    const r=this.routes.get(id);
    const room=this.rooms.get(id);
    const ws=this.service.store.getWorkstream(id);
    if(!this.office || !r?.roomId || !r.artifact || !room || this.foreground?.endpoint!==room ||
       room.roomId!==r.roomId || room.artifact()!==r.artifact || this.handovers.has(id) || this.paused(id) ||
       !ws || ws.status==='archived' || this.service.store.isWorkstreamReadOnly(id) || this.service.isDeleting(id))return false;
    if(session) return this.sessions.get(id)===session && this.agents.roomCoordinator(session)==='direct';
    const a=agent && this.service.store.getAgent(id,agent);
    if(!a || !a.taskId || !['codex','claude','pi'].includes(a.cliId) || a.archived || a.lastOutcomeUnknown ||
       a.readOnly || a.policyCap==='read-only' || a.integrationId || this.checkWorker(id,a.id,r) ||
       r.taskRooms?.[a.taskId]!==r.roomId || r.taskArtifacts?.[a.taskId]!==r.artifact ||
       !r.approval?.tasks.some(t=>t.taskId===a.taskId && t.writes && !t.closed))return false;
    const record=this.service.tasks.readTask(id,a.taskId);
    if(!record || record.deletedAt || ['done','canceled'].includes(record.status))return false;
    if(team) {
      const member=this.swarm.store.getMember(a.id), group=this.swarm.store.getSession(team);
      if(a.role!=='swarm-member' || a.swarmSessionId!==team || a.swarmMemberId!==a.id || record.swarmSessionId!==team ||
         group?.phase!=='executing' || group.repoRootPath!==r.root || this.swarm.store.ownerOf(team)!==id ||
         !member || member.readOnly || member.state==='killed' || member.cwd!==a.cwd || member.swarmId!==team ||
         member.inheritedFromId || member.lastOutcomeUnknown || r.isolated.includes(team))return false;
    } else if(a.role!=='task-agent' || record.swarmSessionId || record.assigneeAgentId!==a.id || task!==a.taskId)return false;
    if(a.workspaceMode==='worktree')return this.ownsWritingTree(id,r,record,a);
    return a.workspaceMode==='shared-folder' && a.cwd===r.root && !a.worktreePath;
  }
  private officeScope(c:OfficeCaller) {
    if(!this.offersOffice(c))return;
    if(c.session){
      const root=this.routes.get(c.id)!.root;
      const turn=this.agents.roomOfficeTurn(c.session,root);
      if(turn)return {mode:'direct' as const,actor:c.session,turn,root};
      return;
    }
    const a=this.service.store.getAgent(c.id,c.agent!)!;
    const turn=c.team?this.swarm.officeTurn(a.id):this.service.runner.officeTurn(a.id,a.cwd);
    if(turn && (a.workspaceMode==='shared-folder'||a.workspaceMode==='worktree'))
      return {mode:a.workspaceMode,actor:a.id,turn,root:a.cwd};
  }
  async officeEdit(c:OfficeCaller,args:unknown,signal?:AbortSignal) {
    const scope=this.officeScope(c);
    if(!scope || !this.office)throw new WorkstreamError('permission_denied','本回合无 Office 改稿授权');
    const epoch=this.epochs.get(c.id);
    return this.office.run(scope,args,()=>{
      const active=this.officeScope(c);
      return !!active && epoch===this.epochs.get(c.id) && active.turn===scope.turn && active.root===scope.root && active.mode===scope.mode;
    },signal);
  }
  private routes = new Map<string, Route>();
  // The visible room is not necessarily the one holding the single coordinator.
  private foreground?: { id: string; endpoint: Endpoint };
  private shell = false;
  get inShell() { return this.shell; }
  setShell(active: boolean) {
    this.shell = active;
    if (!active) this.foreground = undefined;
  }
  private rooms = new Map<string, Endpoint>();
  private epochs = new Map<string, number>();
  private handovers = new Set<string>();
  private sessions = new Map<string, string>();
  // Capabilities only cross a turn boundary through host-tagged task receipts.
  private dispatch = new Map<string, { generation: string; initial: boolean; session?: string }>();
  private pendingCounts = new Map<string, number>();
  private saving = Promise.resolve();
  private failed = false;
  private heldRoots = new Set<string>();
  private confirmingMerge = new Set<string>();
  private stopping = new Map<string, Promise<void>>();

  constructor(private dir: string, readonly service: WorkstreamService, private swarm: SwarmService,
    private agents: AgentSessionManager, private oldSession: (id: string) => string | null,
    private confirm: (message: string) => Promise<boolean>) {}

  private get file() { return join(this.dir, 'coordination.json'); }
  async load() {
    this.roomRemoved = await initialRoomRemovalCheck(this.dir);
    this.service.roomGuard = this;
    this.swarm.roomGuard = this;
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      this.routes = new Map(z.array(z.tuple([z.string(), route])).parse(data));
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    for (const id of this.routes.keys()) {
      if (!this.service.store.getWorkstream(id)) this.routes.delete(id);
      else this.valid(id);
    }
    // The root can disappear while the room is in the background with a writer running.
    const timer = setInterval(() => {
      for (const [id, record] of this.routes) {
        if (!this.service.store.getWorkstream(id)) continue;
        if (record.state !== 'detached' && (this.rooms.has(id) || record.artifact)) this.valid(id);
        const room = this.rooms.get(id);
        if (room && record.artifact && record.state === 'paused') {
          const pending = this.service.wakeQueue.pending(id).length;
          if (this.pendingCounts.get(id) !== pending) {
            this.pendingCounts.set(id, pending);
            room.changed();
          }
        }
        if (record.state !== 'detached' && this.heldRoots.has(record.root) && !this.writerBlocked(record.root)) {
          this.heldRoots.delete(record.root);
          this.resume(id);
        }
      }
    }, 500);
    timer.unref();
    return () => clearInterval(timer);
  }
  private save() {
    const json = JSON.stringify([...this.routes]);
    const write = this.saving.then(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeFileDurable(this.file + '.' + randomUUID(), this.file, json, 0o600);
    });
    this.saving = write.catch(e => { this.failed = true; console.warn('[room] coordination persistence failed', e); });
    return write;
  }
  private valid(id: string) {
    if (this.failed) return false;
    const r = this.routes.get(id);
    if (!r) return true;
    if (r.state === 'detached') return false;
    const ws = this.service.store.getWorkstream(id);
    if (!ws) return false;
    if (ws.repos.length === 1 && ws.repos[0].rootPath === r.root && r.proof && identity(r.root) === r.proof) {
      const git = roomRepository(r.root);
      if (!r.repoProof && git) { r.repoProof = git.proof; void this.save(); }
      if (!r.repoProof || git?.proof === r.repoProof) return true;
    }
    this.detach(id);
    return false;
  }
  private invalidate(id: string) { this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1); }
  placement(id: string, root: string) {
    const r = this.routes.get(id);
    if (!r) return;
    const generation = this.epochs.get(id);
    return () => !this.paused(id) && r.root === root && this.epochs.get(id) === generation &&
      !this.service.store.isWorkstreamReadOnly(id) && this.service.store.getWorkstream(id)?.status !== 'archived';
  }
  // Git sources and inherited readers must agree on the same physical writer.
  // A nested task has a team owner, never a synthetic single-agent assignee.
  private ownsWritingTree(id: string, r: Route, record: WorkstreamTask, agent: WorkstreamAgent, session?: string): boolean {
    if (record.workstreamId !== id || record.deletedAt || ['done', 'canceled'].includes(record.status) ||
        agent.workstreamId !== id || agent.taskId !== record.id || agent.archived || agent.readOnly ||
        agent.lastOutcomeUnknown || agent.policyCap === 'read-only' || agent.integrationId ||
        agent.workspaceMode !== 'worktree' || !agent.worktreePath || agent.worktreePath === r.root ||
        !agent.branch || (record.repoId && record.repoId !== agent.repoId)) return false;
    if (agent.role === 'swarm-member') {
      const teamId = record.swarmSessionId;
      if (!teamId || teamId !== agent.swarmSessionId || agent.swarmMemberId !== agent.id ||
          r.isolated.includes(teamId) || this.swarm.store.ownerOf(teamId) !== id ||
          !this.service.store.getWorkstream(id)?.swarmSessionIds.includes(teamId)) return false;
      const team = this.swarm.store.getSession(teamId);
      const member = this.swarm.store.getMember(agent.id);
      if (!team || team.phase !== 'executing' || team.repoRootPath !== r.root ||
          (session && team.coordinatorSessionId !== session) || !member || member.id !== agent.id || member.swarmId !== teamId ||
          member.state === 'killed' || member.lastOutcomeUnknown || member.readOnly || !member.ownsBranch || !agent.ownsBranch ||
          member.inheritedFromId || member.integrationId ||
          member.workspaceMode !== 'worktree' || member.worktreePath !== agent.worktreePath ||
          member.cwd !== agent.cwd || member.branch !== agent.branch) return false;
    } else if (agent.role !== 'task-agent' || record.swarmSessionId || agent.swarmSessionId ||
               record.assigneeAgentId !== agent.id) return false;
    return !this.checkWorker(id, agent.id, r);
  }
  private inheritedTreeValid(id: string, r: Route, agent: WorkstreamAgent): boolean {
    if (!agent.swarmSessionId || !agent.taskId || agent.role !== 'swarm-member' || agent.swarmMemberId !== agent.id ||
        agent.workstreamId !== id || agent.archived || !agent.readOnly || agent.workspaceMode !== 'inherit' ||
        agent.worktreePath || agent.branch || agent.ownsBranch || agent.integrationId) return false;
    const reader = this.swarm.store.getMember(agent.id);
    const record = this.service.tasks.readTask(id, agent.taskId);
    if (!reader || reader.id !== agent.id || !reader.readOnly || reader.state === 'killed' || reader.workspaceMode !== 'inherit' ||
        reader.cwd !== agent.cwd || reader.worktreePath || reader.branch || reader.ownsBranch || reader.integrationId ||
        reader.swarmId !== agent.swarmSessionId || !agent.mesh ||
        reader.inheritedFromId !== agent.mesh.inheritedFromId || !record || record.swarmSessionId !== reader.swarmId) return false;
    let writerId = reader.inheritedFromId;
    if (!writerId) {
      // Pre-upgrade records have only cwd. Require one previously pinned tree
      // in this very team, then apply every normal ownership check to it.
      const matches = this.swarm.store.listMembers(reader.swarmId).filter(m =>
        !m.readOnly && m.worktreePath === reader.cwd && r.trees[m.id]);
      if (matches.length !== 1) return false;
      writerId = matches[0].id;
    }
    const writer = this.service.store.getAgent(id, writerId);
    return !!writer && writer.role === 'swarm-member' && writer.worktreePath === reader.cwd &&
      this.ownsWritingTree(id, r, record, writer);
  }
  private checkWorker(id: string, agentId: string, r: Route): string | undefined {
    const agent = this.service.store.getAgent(id, agentId);
    if (!agent || agent.role === 'orchestrator') return;
    const repo = this.service.store.getWorkstream(id)?.repos[0];
    const invalid = '原代理所属仓库、工作树或分支已变化，请重新派发。原工作区已保留。';
    if (r.isolated.includes(agentId) || !repo || agent.repoId && agent.repoId !== repo.repoId) return invalid;
    if (agent.mesh?.inheritedFromId || !agent.worktreePath && agent.readOnly && agent.cwd !== r.root && agent.swarmMemberId) {
      return !r.trees[agentId] && this.inheritedTreeValid(id, r, agent)
        ? undefined : '只读审阅的来源成员、工作树或分支已变化，请核查原写者并重新派发。';
    }
    if (agent.worktreePath && agent.worktreePath !== r.root) {
      const tree = roomRepository(agent.cwd);
      const path = identity(agent.cwd);
      if (agent.cwd !== agent.worktreePath || !path || !tree?.linked || !tree.dir || tree.proof !== r.repoProof ||
          !agent.branch || tree.branch !== agent.branch) return invalid;
      const pin = [path, tree.dir, agent.branch, agent.repoId].join(':');
      if (r.trees[agentId] && r.trees[agentId] !== pin) return invalid;
      if (!r.trees[agentId]) { r.trees[agentId] = pin; void this.save(); }
      return;
    }
    if (agent.cwd !== r.root || r.trees[agentId]) return invalid;
    if (agent.readOnly || agent.workspaceMode === 'worktree' && !agent.worktreePath) return;
    const git = roomRepository(r.root);
    if (repo.gitState === 'ready' || git?.ready || !git && existsSync(join(r.root, '.git')))
      return '项目已成为 Git 仓库，请重新派发至独立工作树。';
  }
  workerIssue(id: string, agentId: string) {
    const r = this.routes.get(id);
    if (!r) return;
    if (this.paused(id)) return '项目已暂停或目录失效，请先恢复项目。';
    return this.checkWorker(id, agentId, r);
  }
  private revoke(id: string) {
    this.sessions.delete(id);
    this.dispatch.delete(id);
    this.service.revokeCoordinator(id);
  }
  detach(id: string) {
    const r = this.routes.get(id);
    if (!r || r.state === 'detached') return;
    this.invalidate(id);
    r.state = 'detached';
    this.revoke(id);
    void this.save();
    const stops: Promise<void>[] = [];
    for (const a of this.service.store.listAgents(id)) {
      if (a.role === 'orchestrator' || a.swarmMemberId || !this.service.runner.hasRuntime(a.id)) continue;
      stops.push(this.service.runner.stopForDetached(id, a.id));
    }
    for (const s of this.swarm.store.sessionsOwnedBy(id)) stops.push(this.swarm.stopForDetached(s.id));
    this.stopping.set(id, Promise.allSettled(stops).then(results => {
      for (const r of results) if (r.status === 'rejected') console.warn('[room] writer remains fenced', r.reason);
      this.stopping.delete(id);
    }));
    this.rooms.get(id)?.changed();
  }
  async waitForDetached(id: string) {
    this.valid(id);
    await this.stopping.get(id);
    if (this.routes.get(id)?.state !== 'detached') return;
    // A worktree add launched before invalidation may still be settling.
    await Promise.all(this.service.store.listAgents(id).map(a => this.service.runner.workspacePreparation?.(a.id)));
    if (this.service.store.listAgents(id).some(a => a.role !== 'orchestrator' &&
        (a.swarmMemberId ? this.swarm.hasLiveWriter(a.swarmMemberId) : this.service.runner.hasLiveWriter(a.id))))
      throw Error('仍在等待旧写进程退出。');
  }
  async relocated(id: string, root: string) {
    const r = this.routes.get(id);
    if (!r || r.state !== 'detached') return;
    await this.waitForDetached(id);
    const proof = identity(root);
    const repoProof = roomRepository(root)?.proof;
    const current = () => this.service.store.getWorkstream(id)?.repos[0]?.rootPath === root &&
      this.service.store.getActiveWorkstreamId() === id && !this.service.store.isWorkstreamReadOnly(id);
    const queued = this.service.store.listAgents(id).some(a => a.pendingMessageCount || a.lastOutcomeUnknown) ||
      this.swarm.store.sessionsOwnedBy(id).some(team => this.swarm.store.listMembers(team.id).some(m => m.pendingWakeSeqs.length));
    if (!proof || !current() || (queued && !await this.confirm('已重定位项目。确认在新目录继续尚未启动的子任务？\n' + root)) ||
        identity(root) !== proof || roomRepository(root)?.proof !== repoProof || !current()) return;
    const agents = this.service.store.listAgents(id, { includeArchived: true });
    const same = r.proof === proof && r.repoProof === repoProof;
    const next = { ...r, root, proof, repoProof };
    if (!same) delete r.approval;
    for (const team of this.swarm.store.sessionsOwnedBy(id)) {
      if (!same) {
        if (!r.isolated.includes(team.id)) r.isolated.push(team.id);
      } else if (team.repoRootPath === r.root && root !== r.root) {
        this.swarm.store.runMutation(() => { team.repoRootPath = root; });
      }
    }
    for (const a of agents) {
      if (a.role === 'orchestrator' || r.isolated.includes(a.id)) continue;
      const linked = a.worktreePath && a.worktreePath !== r.root ||
        (a.readOnly && a.swarmMemberId && a.cwd !== r.root);
      if (!same || (!linked && a.cwd !== r.root)) {
        r.isolated.push(a.id);
        continue;
      }
      if (linked) {
        // A move may require 'git worktree repair'. Leave the original tree
        // untouched and revalidate it again on every dispatch.
        const issue = this.checkWorker(id, a.id, next);
        if (issue && !a.swarmMemberId) this.service.store.updateAgent(id, a.id, { lastError: issue });
        continue;
      }
      if (this.service.runner.hasLiveWriter(a.id)) throw Error('仍在等待旧写进程退出。');
      if (a.swarmMemberId) {
        const m = this.swarm.store.getMember(a.swarmMemberId);
        if (m) this.swarm.store.runMutation(() => { m.cwd = root; if (m.worktreePath) m.worktreePath = root; if (root !== r.root) m.providerSessionId = null; });
      } else this.service.store.updateAgent(id, a.id, { cwd: root, worktreePath: a.worktreePath ? root : null, ...(root !== r.root ? { providerSessionId: null } : {}) });
    }
    await this.service.store.flushDurable();
    if (identity(root) !== proof || roomRepository(root)?.proof !== repoProof || !current())
      throw Error('重定位目录已变化，请重新核对。');
    Object.assign(r, { root, proof, repoProof, state: 'paused' });
    await this.save();
  }
  attach(endpoint: Endpoint, detached: boolean) {
    const id = this.service.store.getActiveWorkstreamId();
    const ws = id && this.service.store.getWorkstream(id);
    if (!ws || !id || ws.isDefault || ws.repos.length !== 1 || ws.repos[0].rootPath !== endpoint.root) return;
    let r = this.routes.get(id);
    if (!r) {
      r = { root: endpoint.root, proof: identity(endpoint.root), artifact: null, state: 'ready', unknown: false, isolated: [], trees: {} };
      this.routes.set(id, r);
      void this.save();
    }
    if (detached) this.detach(id);
    const update = () => {
      if (this.rooms.get(id) !== endpoint || !this.valid(id)) return;
      const next = endpoint.writable() ? 'ready' : 'paused';
      if (r.state === next) return;
      this.invalidate(id);
      r.state = next;
      this.pendingCounts.delete(id);
      if (next === 'paused' && r.artifact) this.revoke(id);
      void this.save();
      this.resume(id);
    };
    const focus = () => {
      if (endpoint.roomId) {
        this.shell = true;
        this.foreground = { id, endpoint };
      }
      if (!r.artifact || r.roomId === endpoint.roomId) this.rooms.set(id, endpoint);
      update();
      this.idle(id);
    };
    const blur = () => {
      if (this.foreground?.endpoint === endpoint) this.foreground = undefined;
    };
    focus();
    return {
      id, update, focus, blur, unknown: () => r.unknown,
      state: () => ({
        workstreamId: id, roomId: endpoint.roomId,
        enabled: this.valid(id) && endpoint.writable() && (!endpoint.roomId || this.foreground?.endpoint === endpoint),
        pending: r.artifact && r.roomId === endpoint.roomId && r.artifact === endpoint.artifact()
          ? this.service.wakeQueue.pending(id).filter(event => !r.roomId || this.owner(id, event) === r.roomId).length : 0,
        needsRelocation: r.state === 'detached',
      }),
      release: () => {
        blur();
        if (this.rooms.get(id) !== endpoint) return;
        this.rooms.delete(id);
        this.pendingCounts.delete(id);
        if (r.artifact) this.revoke(id);
      },
    };
  }
  // Bind at dispatch, never at read time. A handle survives reassignment and CLI changes.
  recordTurn(agent: WorkstreamAgent, key: string) {
    const r = this.routes.get(agent.workstreamId), task = agent.taskId, session = agent.providerSessionId;
    if (!r || !task || !session || r.turns?.[key]) return;
    const room = r.taskRooms?.[task], artifact = r.taskArtifacts?.[task];
    if (!room || !artifact) return;
    (r.turns ??= {})[key] = { agent: agent.id, task, room, session, artifact, version: r.taskVersions?.[task] };
    void this.save();
  }
  private turnRoom(id: string, agent: string, key: string) {
    const r = this.routes.get(id), turn = r?.turns?.[key];
    if (turn && turn.agent === agent && turn.session && turn.room === r?.taskRooms?.[turn.task] &&
        turn.artifact === r.taskArtifacts?.[turn.task] && turn.version === r.taskVersions?.[turn.task]) return turn.room;
  }
  mayResume(agent: WorkstreamAgent) {
    const r = this.routes.get(agent.workstreamId);
    const room = agent.taskId && r?.taskRooms?.[agent.taskId];
    if (!room || !agent.providerSessionId) return true;
    const matches = Object.entries(r?.turns ?? {}).filter(([, t]) =>
      t.agent === agent.id && t.session === agent.providerSessionId);
    return !!matches.length && matches.every(([key]) => this.turnRoom(agent.workstreamId, agent.id, key) === room);
  }
  isolate(agent: WorkstreamAgent, nextTask: string) {
    const tasks = this.routes.get(agent.workstreamId)?.taskRooms;
    if (!tasks) return false;
    const prior = agent.taskId ? tasks[agent.taskId] : undefined;
    return prior !== tasks[nextTask] || !this.mayResume(agent);
  }
  private previous(id: string, agentId: string, room: string) {
    const turns = Object.entries(this.routes.get(id)?.turns ?? {});
    return turns.reverse().find(([key]) => this.turnRoom(id, agentId, key) === room)?.[1];
  }
  private filterTurns(id: string, agent: string, room: string, snapshot: WorkerTimelineSnapshot) {
    const turns = snapshot.turns.filter(t => this.turnRoom(id, agent, t.key) === room);
    const live = this.agentRoom(id, agent) === room;
    return { ...snapshot, alive: live && snapshot.alive, providerSessionId: null, turns };
  }
  transcriptFilter(agent: WorkstreamAgent, session: string | null, task?: string | null) {
    const id = agent.workstreamId, route = this.routes.get(id);
    const room = session && this.sessions.get(id) === session ? route?.roomId : task && route?.taskRooms?.[task];
    if (!room) return;
    if (this.agentRoom(id, agent.id) !== room && !this.previous(id, agent.id, room))
      throw new WorkstreamError('permission_denied', '请返回发起讨论室处理该请求。');
    if (!agent.swarmMemberId) return (key: string) => this.turnRoom(id, agent.id, key) === room;
  }
  // Capture the endpoint before the first await, including a change between workbench and shell.
  readScope() {
    const shell = this.shell, focus = this.foreground;
    return () => {
      if (this.shell !== shell || shell && focus !== this.foreground)
        throw new WorkstreamError('permission_denied', '请返回发起讨论室处理该请求。');
    };
  }
  canView(id: string, agent: string) {
    const room = this.current(id);
    return !this.shell || !!room && (this.allowed(id, { agentId: agent }) || !!this.previous(id, agent, room));
  }
  timeline(id: string, agent: string, snapshot: WorkerTimelineSnapshot | null) {
    if (!this.shell || !snapshot) return snapshot;
    const room = this.current(id);
    if (!room || !this.canView(id, agent)) throw Error('请返回发起讨论室处理该请求。');
    return this.filterTurns(id, agent, room, snapshot);
  }
  patch(patch: WorkerTimelinePatch) {
    if (!this.shell) return patch;
    const id = this.foreground?.id, agent = patch.workerHandle.match(/^workstream:(.+)$/)?.[1];
    const room = id && this.current(id);
    if (!id || !agent || !room || !this.allowed(id, { agentId: agent })) return;
    const visible = (key: string) => this.turnRoom(id, agent, key) === room;
    return { ...patch, header: { ...patch.header, providerSessionId: null },
      turns: patch.turns.filter(t => visible(t.key)), removedItems: patch.removedItems?.filter(t => visible(t.turnKey)) };
  }
  historyFilter(handle: string) {
    const verify = this.readScope();
    const check = (key: string) => {
      verify();
      if (!this.shell) return true;
      const id = this.foreground?.id, room = id && this.current(id);
      if (!id || !room) return false;
      if (handle.startsWith('swarm:')) return this.allowed(id, { agentId: handle.slice(6) });
      if (!handle.startsWith('workstream:')) return false;
      return this.turnRoom(id, handle.slice(11), key) === room;
    };
    return check;
  }
  private agentRoom(id: string, agentId: string) {
    const agent = this.service.store.getAgent(id, agentId);
    if (!agent?.taskId) return;
    return this.routes.get(id)?.taskRooms?.[agent.taskId];
  }
  private teamRoom(id: string, swarmId: string) {
    const tasks = this.routes.get(id)?.taskRooms ?? {};
    return Object.entries(tasks).find(([key]) => this.service.tasks.readTask(id, key)?.swarmSessionId === swarmId)?.[1];
  }
  private owner(id: string, event: WorkstreamWakeEvent) {
    const [type, key] = event.dedupeKey?.split(':') ?? [];
    if (!key) return;
    const r = this.routes.get(id);
    if (type === 'task' || type === 'agent-task') return r?.taskRooms?.[key];
    if (type === 'swarm') return this.teamRoom(id, key);
    if (type === 'ask') return r?.askRooms?.[key];
    if (type === 'room-comment' && event.kind === 'doc-comment') return key;
    // Legacy agent-only and unaddressed events stay with the workbench.
  }
  commentRoom(id: string) {
    if (!this.shell) return;
    const room = this.current(id);
    if (!room || !this.valid(id)) throw Error('请返回发起讨论室处理该请求。');
    return room;
  }
  roomRemoved?: (address: RoomAddress) => boolean;
  acceptsWake(id: string, event: WorkstreamWakeEvent) {
    const route = this.routes.get(id);
    const roomId = this.owner(id, event);
    // A handover is a snapshot of ids, never a subscription to future reports.
    // Without a room coordinator the workbench also retains its native queue.
    if (route?.artifact) return route.roomId === roomId;
    if (!roomId || event.id && route?.workbenchWakes?.includes(event.id)) return true;
    return !!this.roomRemoved?.({ workstreamId: id, roomId });
  }
  private pendingForOwner(id: string) {
    return this.service.wakeQueue.pending(id).some(event => this.acceptsWake(id, event));
  }
  receives({ workstreamId: id, roomId }: RoomAddress, agent?: string) {
    const r = this.routes.get(id);
    return agent ? this.agentRoom(id, agent) === roomId : r?.roomId === roomId;
  }
  mayClaim(id: string, roomId: string) {
    const r = this.routes.get(id);
    if (this.foreground?.endpoint.roomId !== roomId || this.foreground.id !== id || !r) return false;
    if (r.roomId === roomId) return true;
    // A different recipient must never steal the previous coordinator's outstanding work.
    if (this.pendingForOwner(id)) return false;
    if (this.sessions.has(id) || this.handovers.has(id) || this.service.wakeQueue.isInFlight(id)) return false;
    return !this.service.store.listAgents(id).some(a => a.role !== 'orchestrator' && !a.archived &&
        (a.pendingMessageCount || a.status === 'running' || a.status === 'pending')) &&
      !this.service.askUser?.listPending(id).length &&
      !r.approval?.tasks.some(t => {
        if (!t.taskId || t.closed) return false;
        const task = this.service.tasks.readTask(id, t.taskId);
        return task && !task.deletedAt && !['done', 'canceled'].includes(task.status);
      });
  }
  asked(id: string, session: string | null, task: string | null, ask: string) {
    const r = this.routes.get(id);
    if (!r) return;
    const owner = session && this.sessions.get(id) === session ? r.roomId : task && r.taskRooms?.[task];
    if (owner) { (r.askRooms ??= {})[ask] = owner; void this.save(); }
  }
  // The MCP endpoint can outlive its visible tab. Filter reads by the authenticated
  // room coordinator or task, never by whichever view is currently visible.
  canReadTask(id: string, session: string | null, taskId?: string | null, ownTask?: string | null) {
    const r = this.routes.get(id);
    const owner = session && this.sessions.get(id) === session ? r?.roomId : ownTask && r?.taskRooms?.[ownTask];
    return !owner || !!taskId && r?.taskRooms?.[taskId] === owner;
  }
  canReadAsk(id: string, session: string | null, task: string | null, ask: string) {
    const r = this.routes.get(id);
    const owner = session && this.sessions.get(id) === session ? r?.roomId : task && r?.taskRooms?.[task];
    return !owner || r?.askRooms?.[ask] === owner;
  }
  private callerRoom(id: string, caller: WorkstreamCaller) {
    const r = this.routes.get(id);
    if (caller.role === 'user') return this.shell ? this.current(id) ?? null : undefined;
    if (caller.sessionId && this.sessions.get(id) === caller.sessionId) return r?.roomId ?? null;
    if (!r || caller.role === 'orchestrator') return;
    return caller.taskId ? r.taskRooms?.[caller.taskId] ?? null : null;
  }
  // A system overflow is an automatic copy of a message or wake. The queue
  // holds its recipient stable through persistence. Capture it before I/O.
  overflowRecorder(id: string, caller?: WorkstreamCaller) {
    const r = this.routes.get(id);
    const room = caller ? this.callerRoom(id, caller) : r?.roomId;
    if (!r || !room) return;
    return (path: string) => {
      (r.overflowRooms ??= {})[path] = room;
      void this.save();
    };
  }
  canReadDocument(id: string, path: string, caller?: WorkstreamCaller) {
    if (!path.toLowerCase().startsWith('system/overflow/')) return true;
    const room = caller ? this.callerRoom(id, caller) : this.shell ? this.current(id) ?? null : undefined;
    return room === undefined || !!room && this.routes.get(id)?.overflowRooms?.[path] === room;
  }
  boardScope() {
    if (!this.shell) return;
    const id = this.foreground?.id, room = id && this.current(id);
    const route = id && room ? this.routes.get(id) : undefined;
    const owned = (map?: Record<string, string>) => new Set(Object.entries(map ?? {})
      .filter(([, owner]) => owner === room).map(([key]) => key));
    return { workstreamId: route ? id : undefined, tasks: owned(route?.taskRooms), asks: owned(route?.askRooms) };
  }
  searchScope() {
    const verify = this.readScope(), scope = this.boardScope();
    const id = scope?.workstreamId;
    const turns = new Map<string, string>();
    if (id) {
      const room = this.current(id);
      for (const [key, t] of Object.entries(this.routes.get(id)?.turns ?? {}))
        if (this.turnRoom(id, t.agent, key) === room) turns.set(key, t.agent);
    }
    const overflow = new Set<string>();
    if (id) for (const [path, owner] of Object.entries(this.routes.get(id)?.overflowRooms ?? {}))
      if (this.current(id) === owner) overflow.add(path);
    return { verify, filter: scope && { ...scope, turns, overflow } };
  }
  private current(id: string) {
    const active = this.foreground;
    if (active?.id === id && this.service.store.getActiveWorkstreamId() === id) return active.endpoint.roomId;
  }
  // All user-facing workstream entry points share the same check, including
  // board links, nested teams and late submissions from an unmounted card.
  allowed(id: string, input: { agentId?: string; taskId?: string; askId?: string; swarmId?: string; approvalId?: string; requestId?: string }) {
    if (!this.shell) return true;
    const room = this.current(id), r = this.routes.get(id);
    if (!room || !r) return false;
    if (input.agentId) {
      const agent = this.service.store.getAgent(id, input.agentId);
      if (!agent || this.agentRoom(id, input.agentId) !== room || (!agent.swarmMemberId && !this.mayResume(agent))) return false;
    }
    if (input.agentId && input.requestId) {
      if (input.requestId.startsWith('perm_')) {
        const key = this.service.runner.pendingTurn(id, input.agentId, input.requestId);
        const live = this.service.store.getAgent(id, input.agentId);
        const turn = key && r.turns?.[key];
        if (!turn || !live || turn.session !== live.providerSessionId || turn.task !== live.taskId ||
            this.turnRoom(id, input.agentId, key) !== room) return false;
      } else {
        const a = this.service.store.getAgent(id, input.agentId);
        if (!a?.swarmMemberId || !this.swarm.store.getMember(a.swarmMemberId)?.grantRequests?.some(g => g.id === input.requestId))
          return false;
      }
    }
    if (input.taskId && r.taskRooms?.[input.taskId] !== room) return false;
    if (input.askId) {
      if (r.askRooms?.[input.askId] !== room) return false;
      const task = this.service.askUser.get(id, input.askId)?.taskId;
      if (task && r.taskRooms?.[task] !== room) return false;
    }
    if (input.swarmId && this.teamRoom(id, input.swarmId) !== room) return false;
    if (input.approvalId && !input.swarmId) {
      const approvals = this.service.gitDeliverySnapshot(id).approvals as GitApproval[];
      const found = approvals?.find(a => a.id === input.approvalId);
      if (!found || !this.gitRoom(id, found, room)) return false;
    }
    return true;
  }
  scopedSnapshot(s: WorkstreamSnapshotView) {
    if (!this.shell) return s;
    const id = s.activeWorkstreamId;
    const summaries = Object.fromEntries(Object.entries(s.summaries).map(([key, summary]) =>
      [key, { readOnly: summary.readOnly, pendingAsks: 0, waitingOnYou: 0, inProgress: 0, inReview: 0 }]));
    if (!id) return { ...s, summaries };
    const roomId = this.current(id);
    const agents = s.agents.flatMap((a): Record<string, unknown>[] => {
      const agentId = String(a.id);
      if (!roomId) return [];
      const current = this.service.store.getAgent(id, agentId);
      if (current && current.taskId === a.taskId && current.providerSessionId === a.providerSessionId &&
          this.allowed(id, { agentId })) {
        const pending = (a.pendingPermissions ?? []) as { id: string }[];
        return [{ ...a, pendingPermissions: pending.filter(p => this.allowed(id, { agentId, requestId: p.id })) }];
      }
      const old = this.previous(id, agentId, roomId);
      if (!old) return [];
      // Only stable identity and the historical assignment. Never expose the new turn's state.
      return [{ id: agentId, workstreamId: id, role: a.role, handle: a.handle, title: a.handle,
        taskId: old.task, cliId: a.cliId, status: 'idle', waitingOn: null, readOnly: true, historyOnly: true,
        cwd: this.routes.get(id)!.root, model: null, repoId: null, worktreePath: null, workspaceMode: 'none',
        branch: null, swarmSessionId: null, swarmMemberId: null, lastOutcomeUnknown: false,
        hasOutcomeInspection: false, lastError: null, lastTurnText: null, createdAt: a.createdAt,
        pendingPermissions: [], pendingMessageCount: 0, turnCount: 0, updatedAt: a.createdAt }];
    });
    const tasks = s.tasks.filter(t => this.allowed(id, { taskId: t.id }));
    const scope = this.boardScope();
    const asks = this.service.askUser.listPending(id).filter(a => scope?.workstreamId === id &&
      scope.asks.has(a.id) && (!a.taskId || scope.tasks.has(a.taskId)));
    const askUserQueue = asks.slice(0, 50);
    const permissionRequests = s.permissionRequests.filter(a => this.allowed(id, { agentId: a.agentId, requestId: a.id }));
    const swarms = Object.fromEntries(Object.entries(s.swarms).filter(([swarmId]) => this.allowed(id, { swarmId })));
    return { ...s, roomId, agents, tasks, askUserQueue, permissionRequests, swarms, unreadableTasks: [],
      docs: s.docs.filter(d => this.canReadDocument(id, d.path)),
      docComments: s.docComments.filter(c => this.canReadDocument(id, c.docPath)),
      orchestratorSessionId: null,
      workstreams: s.workstreams.map(w => ({ ...w, swarmSessionIds: w.id === id ? Object.keys(swarms) : [] })),
      summaries: { ...summaries, [id]: { ...s.summaries[id], pendingAsks: asks.length,
        inProgress: tasks.filter(t => t.status === 'in_progress').length, inReview: tasks.filter(t => t.status === 'in_review').length,
        waitingOnYou: permissionRequests.length + agents.filter(a => a.lastOutcomeUnknown).length } },
    };
  }
  private gitRoom(id: string, approval: GitApproval, room?: string) {
    if (!room || !approval.actorId || this.agentRoom(id, approval.actorId) !== room) return false;
    return approval.swarmId ? this.teamRoom(id, approval.swarmId) === room :
      !!approval.sourceTask && this.routes.get(id)?.taskRooms?.[approval.sourceTask] === room;
  }
  scopedGit(id: string, git: Record<string, unknown>) {
    if (!this.shell) return git;
    const approvals = git.approvals as GitApproval[];
    return { ...git, roomId: this.current(id), approvals: approvals?.filter(a => this.gitRoom(id, a, this.current(id))) ?? [] };
  }
  owns(id: string) { return !!this.routes.get(id)?.artifact; }
  private available(id: string) {
    const e = this.rooms.get(id), r = this.routes.get(id);
    return !!e && !!r && this.valid(id) && r.state === 'ready' && e.root === r.root && e.writable();
  }
  paused(id: string) {
    const r = this.routes.get(id);
    return !!r && (!this.valid(id) || r.state !== 'ready' || r.unknown ||
      (this.rooms.has(id) && !this.available(id)));
  }
  canTakeOver(id: string) {
    const r = this.routes.get(id);
    return !!r?.roomId && r.roomId === this.current(id) && this.owns(id);
  }
  canControl(id: string) {
    if (this.shell) return !!this.current(id) && this.valid(id) && !!this.foreground?.endpoint.writable();
    return !this.routes.has(id) || (this.valid(id) && (!this.rooms.has(id) || this.available(id)));
  }
  writerBlocked(root: string) {
    // Unrelated workstreams can include missing or archived directories.
    let key: string;
    try { key = writeScopeKey(root); } catch { return true; }
    const overlaps = (path: string) => {
      if (path === root) return true;
      try {
        const other = writeScopeKey(path);
        return key === other || key.startsWith(other + '/') || other.startsWith(key + '/');
      } catch { return false; }
    };
    for (const w of this.service.store.listWorkstreams()) {
      if (!w.repos.some(repo => overlaps(repo.rootPath))) continue;
      if (this.routes.get(w.id)?.unknown || this.service.store.listAgents(w.id).some(a =>
        a.role !== 'orchestrator' && !a.readOnly && overlaps(a.cwd) &&
        (a.lastOutcomeUnknown || this.service.runner.fenced(a.id)))) {
        this.heldRoots.add(root);
        return true;
      }
    }
    return false;
  }
  teamBlocked(id: string, teamId: string, root: string, memberId?: string) {
    const r = this.routes.get(id);
    if (!r) return false;
    if (r.root !== root || r.isolated.includes(teamId)) return true;
    if (!memberId) return false;
    const member = this.service.store.getAgent(id, memberId);
    return member?.swarmSessionId !== teamId || member.swarmMemberId !== memberId ||
      !!this.workerIssue(id, memberId);
  }
  swarmPaused(id: string) {
    const r = this.routes.get(id);
    return this.paused(id) || (!!r && this.writerBlocked(r.root));
  }
  unknown(id: string, value: boolean) {
    const r = this.routes.get(id);
    if (!r) return;
    if (value) this.invalidate(id);
    r.unknown = value;
    void this.save();
    if (!value) {
      const ws = this.service.store.getWorkstream(id);
      if (ws && this.service.store.getAgent(id, ws.orchestratorAgentId)?.lastOutcomeUnknown)
        this.service.acknowledgeUnknownOutcomeByPerson(id, ws.orchestratorAgentId);
      this.resume(id);
    }
  }
  private resume(id: string) {
    if (this.paused(id)) return;
    this.service.resumeWorkspacePreparation?.(id);
    this.service.runner.resumePendingMessages();
    for (const s of this.swarm.store.sessionsOwnedBy(id)) {
      for (const m of this.swarm.store.listMembers(s.id)) if (m.pendingWakeSeqs.length) this.swarm.pump(m.id);
    }
    this.idle(id);
  }
  idle(id: string) { this.service.wakeQueue.notifySessionIdle(id); }
  busy(id: string) {
    if (this.handovers.has(id)) return true;
    if (!this.owns(id)) return false;
    const e = this.rooms.get(id);
    const r = this.routes.get(id)!;
    return !e || (e.roomId && this.foreground?.endpoint !== e) || !this.available(id) ||
      e.busy() || r.roomId !== e.roomId || e.artifact() !== r.artifact;
  }
  async retirePlan(id: string) {
    const r = this.routes.get(id);
    if (!r?.approval) return;
    this.dispatch.delete(id);
    delete r.approval;
    await this.save();
  }
  wake(id: string, prompt: string, events: readonly WorkstreamWakeEvent[] = []): Promise<TurnDelivery> {
    if (this.busy(id) || !this.owns(id)) return Promise.resolve({ status: 'not_accepted', reason: '等待原讨论室恢复' });
    const roomId = this.routes.get(id)?.roomId;
    if (roomId && (!events.length || events.some(e => this.owner(id, e) !== roomId)))
      return Promise.resolve({ status: 'not_accepted', reason: '等待原讨论室或工作台接管' });
    const plan = this.routes.get(id)?.approval;
    this.dispatch.delete(id);
    if (plan && events.some(event => plan.tasks.some(t => {
      if (t.closed || !t.taskId || !event.dedupeKey) return false;
      const record = this.service.tasks.readTask(id, t.taskId);
      if (!record || record.deletedAt || ['done', 'canceled'].includes(record.status)) return false;
      return event.dedupeKey.startsWith('task:' + t.taskId + ':') ||
        !!record.swarmSessionId && event.dedupeKey.startsWith('swarm:' + record.swarmSessionId + ':');
    }))) {
      this.dispatch.set(id, { generation: plan.id, initial: false });
    }
    return this.rooms.get(id)!.wake(prompt);
  }
  async claim(id: string, grant?: RoomPlan, roomId?: string) {
    if (roomId) {
      if (this.handovers.has(id) || this.service.wakeQueue.isInFlight(id) || !this.mayClaim(id, roomId)) throw Error('请先在发起室处理尚未完成的任务或汇报。');
      const next = this.foreground!.endpoint;
      if (!next.writable() || !this.valid(id)) throw Error('讨论室已切换。');
      this.rooms.set(id, next);
      if (this.routes.get(id)?.state === 'paused') {
        this.routes.get(id)!.state = 'ready';
        this.invalidate(id);
      }
    }
    if (!this.available(id) || this.handovers.has(id) || this.service.wakeQueue.isInFlight(id))
      throw Error('协调者正忙或房间已只读，请等待回合结束。');
    const r = this.routes.get(id)!;
    const e = this.rooms.get(id)!;
    // A workstream has one wake queue. Do not retarget receipts to a different
    // artifact while the previous room has outstanding dispatches or reports.
    if (r.artifact && (r.roomId !== e.roomId || r.artifact !== e.artifact()) && (this.pendingForOwner(id) ||
        this.service.store.listAgents(id).some(a => a.role !== 'orchestrator' && !a.archived &&
          (a.pendingMessageCount || a.status === 'running' || a.status === 'pending'))))
      throw Error('此项目还有原产物的子任务或汇报，请先返回原产物处理。');
    this.handovers.add(id);
    try {
      const old = this.oldSession(id);
      if (!r.artifact && old) await this.agents.suspendCoordinator(old);
      if (!this.available(id) || this.rooms.get(id) !== e || roomId && this.foreground?.endpoint !== e) throw Error('讨论室授权已变化。');
      this.revoke(id);
      if (r.roomId !== e.roomId || r.artifact !== e.artifact()) delete r.approval;
      delete r.workbenchWakes;
      r.roomId = e.roomId;
      r.artifact = e.artifact();
      if (grant) {
        r.approval = { id: grant.id, tasks: grant.tasks.map(t => ({ ...t })) };
        this.dispatch.set(id, { generation: grant.id, initial: true });
      }
      await this.save();
    } finally { this.handovers.delete(id); }
  }
  promoted(id: string, roomId?: string) {
    const r = this.routes.get(id), e = this.rooms.get(id);
    if (r?.artifact === JSON.stringify(['room-centered', 'room']) && e && e.roomId === r.roomId && e.roomId === roomId) { r.artifact = e.artifact(); void this.save(); }
  }
  async workbench(id: string, interactive: boolean) {
    if (this.handovers.has(id) || !this.valid(id)) throw Error('项目目录失效或正在交接，请稍后重试。');
    if (!this.owns(id)) return;
    if (this.routes.get(id)?.unknown) throw Error('请先在讨论室核查上一次写入结果。');
    const busy = () => this.rooms.get(id)?.busy() || this.service.wakeQueue.isInFlight(id);
    if (!interactive || busy()) throw Error('林夏正在协调此项目，请等待空闲后在工作台确认接管。');
    this.handovers.add(id);
    try {
      if (!await this.confirm('由开发工作台接管协调与待处理的任务汇报？不会转发讨论室对话。'))
        throw Error('已取消接管，林夏保留协调权。');
      if (busy() || !this.valid(id)) throw Error('协调状态已变化，请稍后重试。');
      this.revoke(id);
      const r = this.routes.get(id)!;
      r.workbenchWakes = this.service.wakeQueue.pending(id).flatMap(event => event.id ? [event.id] : []);
      r.artifact = null;
      delete r.roomId;
      delete r.approval;
      await this.save();
      this.rooms.get(id)?.changed();
    } finally { this.handovers.delete(id); }
  }
  rebindTeams(id: string, session: string) {
    for (const teamId of this.service.store.getWorkstream(id)?.swarmSessionIds ?? []) {
      const team = this.swarm.store.getSession(teamId);
      if (team && team.phase !== 'completed' && team.coordinatorSessionId !== session)
        this.swarm.bindCoordinatorSession(teamId, session);
    }
    this.service.restoreOrchestratorSession(id, session);
  }
  bind(id: string, session: string) {
    if (this.agents.roomCoordinator(session)) {
      if (!this.owns(id) || !this.available(id) || this.rooms.get(id)?.artifact() !== this.routes.get(id)?.artifact ||
          this.rooms.get(id)?.roomId !== this.routes.get(id)?.roomId)
        throw Error('讨论室编排授权失效');
      const next = this.dispatch.get(id);
      this.revoke(id);
      if (next && !next.session && this.agents.roomCoordinator(session) === 'dispatch')
        this.dispatch.set(id, { ...next, session });
      this.sessions.set(id, session);
      this.rebindTeams(id, session);
    } else if (this.owns(id) || this.handovers.has(id)) throw Error('请先确认接管讨论室协调权');
  }
  finish(id: string, session: string) {
    if (session === this.sessions.get(id)) this.revoke(id);
  }
  async confirmFinalize(id: string, session: string | null, args: Record<string, unknown>) {
    const ws = this.service.store.getWorkstream(id);
    const record = ws?.gitIntegration;
    const branch = shortBranchName(record?.targetRef ?? null);
    const root = record?.repoRootPath;
    const head = record?.headOid;
    const base = record?.targetOid;
    const proof = root && identity(root);
    if (!record || !branch || !root || !proof || !head || !base || !FULL_GIT_OID.test(head) ||
        head !== args.verifiedOid || (args.expectedTargetOid !== undefined && args.expectedTargetOid !== base) ||
        head === base || this.confirmingMerge.has(id))
      throw new WorkstreamError('operation_rejected', '请先核对待合入的整合提交和目标分支。');
    const allowed = () => {
      const live = this.service.store.getWorkstream(id);
      const git = live?.gitIntegration;
      const policy = live?.gitDeliveryConfig;
      return !!session && this.owns(id) && this.sessions.get(id) === session && this.agents.roomCoordinator(session) === 'dispatch' &&
        this.check(id, session, 'GitMerge', args) && !this.service.store.isWorkstreamReadOnly(id) &&
        !this.service.isDeleting(id) && !this.writerBlocked(root) && live?.status !== 'archived' &&
        this.routes.get(id)?.root === root && identity(root) === proof &&
        live?.repos.length === 1 && live.repos[0].rootPath === root && live.repos[0].gitState === 'ready' &&
        live.gitDeliveryGoal === 'deliver-target' && policy?.ceiling === 'deliver-target' &&
        policy.allowedTargetBranches.includes(branch) && !policy.protectedBranches.includes(branch) &&
        git?.id === record.id && !git.paused && !git.takenOverByPerson && git.repoRootPath === root &&
        git.headOid === head && git.targetOid === base && shortBranchName(git.targetRef) === branch;
    };
    if (!allowed() || record.pendingAction)
      throw new WorkstreamError('permission_denied', '仅可合入明确授权且未受保护的本地交付目标，请检查交付设置与整合状态。');
    this.confirmingMerge.add(id);
    try {
      if (!await this.confirm('确认本次本地快进合入？\n项目目录 ' + root + '\n目标分支 ' + branch +
          '\n当前提交 ' + base + '\n待合入提交 ' + head + '\n仅更新本地工作区，不推送。'))
        throw new WorkstreamError('operation_rejected', '已取消本次合入，主目录未修改。');
      if (!allowed() || this.service.store.getWorkstream(id)?.gitIntegration?.pendingAction)
        throw new WorkstreamError('permission_denied', '合入目标或权限已变化，请重新核对。');
      let used = false;
      const consume: LocalCheckoutConsent = (path, target, oid, expected) => {
        if (used) return false;
        used = true;
        return path === root && branch === target && head === oid && base === expected && allowed();
      };
      return { root, consume };
    } finally { this.confirmingMerge.delete(id); }
  }
  private slot(plan: NonNullable<Route['approval']>, args: Record<string, unknown>) {
    const title = String(args.title ?? '').trim();
    const fields = args.fields as Record<string, unknown> | undefined;
    const raw = args.blockedBy ?? fields?.blockedBy ?? [];
    const deps = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/).filter(Boolean);
    const matches = plan.tasks.filter(t => !t.taskId && !t.closed &&
      (t.title === title || '交付 ' + t.title === title) &&
      t.dependsOn.length === deps.length && t.dependsOn.every(n => {
        const ref = plan.tasks[n - 1]?.taskId;
        return ref && deps.includes(ref);
      }));
    return matches.length === 1 ? matches[0] : undefined;
  }
  created(id: string, session: string | null, args: Record<string, unknown>, taskId: string) {
    const grant = this.dispatch.get(id), plan = this.routes.get(id)?.approval;
    if (!plan || !grant?.initial || grant.session !== session || grant.generation !== plan.id) return;
    const item = this.slot(plan, args);
    if (item) {
      item.taskId = taskId;
      const r = this.routes.get(id)!;
      if (r.roomId && r.artifact) {
        (r.taskRooms ??= {})[taskId] = r.roomId;
        (r.taskArtifacts ??= {})[taskId] = r.artifact;
        const version = this.rooms.get(id)?.version?.();
        if (version) (r.taskVersions ??= {})[taskId] = version;
      }
      void this.save();
    }
  }
  closed(id: string, taskId: string) {
    const item = this.routes.get(id)?.approval?.tasks.find(t => t.taskId === taskId);
    if (item) { item.closed = true; void this.save(); }
  }
  check(id: string, session: string | null, tool: string, args: Record<string, unknown>) {
    if (this.handovers.has(id) || !this.valid(id)) return false;
    if (!this.owns(id)) return !session || !this.agents.roomCoordinator(session);
    if (!session || this.sessions.get(id) !== session || !this.available(id)) return false;
    const route = this.routes.get(id);
    if (route?.roomId) {
      if (this.rooms.get(id)?.roomId !== route.roomId || this.rooms.get(id)?.artifact() !== route.artifact) return false;
      if (tool === 'AskUser' && args.replacePending && this.service.askUser.listPending(id)
        .some(a => route.askRooms?.[a.id] !== route.roomId)) return false;
      if (args.taskId && route.taskRooms?.[String(args.taskId)] !== route.roomId) return false;
      if (args.swarmId && this.teamRoom(id, String(args.swarmId)) !== route.roomId) return false;
      for (const ids of [args.askIds, args.supersedes]) {
        if (Array.isArray(ids) && ids.some(key => route.askRooms?.[String(key)] !== route.roomId)) return false;
      }
    }
    if (tool==='OfficeEdit')return this.offersOffice({id,session});
    if (isWorkstreamReadCall(tool, args)) return true;
    if (!this.agents.activeTurnOrigin(session)) return false;
    if (['AskUser', 'WithdrawAskUser', 'RequestAttention'].includes(tool)) return true;
    const r = this.routes.get(id), grant = this.dispatch.get(id), plan = r?.approval;
    if (!plan || !grant || grant.generation !== plan.id || grant.session !== session ||
        r.artifact !== this.rooms.get(id)?.artifact() || this.agents.roomCoordinator(session) !== 'dispatch') return false;
    if (tool === 'CreateTask') return grant.initial && !!this.slot(plan, args) &&
      (args.status === undefined || args.status === 'todo');
    const read = (ref?: string) => ref ? this.service.tasks.readTask(id, ref) : null;
    const live = plan.tasks.flatMap(item => {
      const record = read(item.taskId);
      if (!record || item.closed || record.deletedAt || ['done', 'canceled'].includes(record.status)) return [];
      const deps = taskBlockerIds(record);
      if (deps.length !== item.dependsOn.length || item.dependsOn.some(n => {
        const ref = plan.tasks[n - 1]?.taskId;
        return !ref || !deps.includes(ref) || read(ref)?.status !== 'done';
      })) return [];
      return [{ item, record }];
    });
    const target = live.find(t => t.record.id === args.taskId);
    if (tool === 'SpawnAgent' || tool === 'StartTaskSwarm')
      return !!target && !target.record.assigneeAgentId && !target.record.swarmSessionId &&
        (target.item.writes || (tool === 'SpawnAgent' && args.readOnly === true && !args.integration));
    if (tool === 'UpdateTask') return !!target && !Object.keys(args).some(k =>
      !['taskId','status','notes','appendNotes','stage','addLinks'].includes(k));
    if (tool === 'swarm' || tool === 'post_message')
      return !!args.swarmId && live.some(t => t.item.writes && t.record.swarmSessionId === args.swarmId);
    if (tool === 'GitMerge' && typeof args.action === 'string' && args.action.trim() === 'merge') {
      if (this.paused(id) || typeof args.expectedSourceOid !== 'string' || !FULL_GIT_OID.test(args.expectedSourceOid)) return false;
      try {
        const source = this.service.resolveAgent(id, args.source);
        return live.some(({ item, record }) => item.writes && record.id === source.taskId &&
          (args.taskId === undefined || args.taskId === record.id) && this.ownsWritingTree(id, r, record, source, session));
      } catch { return false; }
    }
    if (tool === 'GitMerge' || tool === 'GitPush' || tool === 'SpaceDoc')
      return live.some(t => t.item.writes);
    if (!['SendMessage','HandoffAgent','InterruptAgent','ArchiveAgent','InspectAgentOutcome','RenameAgent'].includes(tool)) return false;
    try {
      const ref = args.sessionId ?? (tool === 'SendMessage' ? args.to : args.agentId);
      const agent = this.service.resolveAgent(id, ref);
      return live.some(t => t.record.assigneeAgentId === agent.id && agent.taskId === t.record.id &&
        (args.taskId === undefined || args.taskId === t.record.id) && (t.item.writes || agent.readOnly));
    } catch { return false; }
  }
}
