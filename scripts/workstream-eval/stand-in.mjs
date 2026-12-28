// The eval's stand-in for the Workstream host: a loopback endpoint the real `agent-mcp-server.cjs` proxies to,
// as the control plane does in the app. It serves the real Orchestrator tool definitions and error format,
// answers from a scripted world (tasks, agents, docs, transcripts) and records every call for grading.
// Approach adapted from Orca's bot-orchestration eval stand-in (stablyai/orca `9632b2a32d1`,
// src/cli/bot-orchestration-eval/, MIT); see THIRD_PARTY_NOTICES.md.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  DEFAULT_OBJECTIVE_LIMITS, WORKSTREAM_SWARM_TOOLS, WORKSTREAM_TOOL_DEFS, WorkstreamError, WorkstreamObjectiveLoop, WorkstreamObjectives,
  buildWorkstreamSwarmInstructions, toolDefsFor, workstreamToolsForCaller,
} from './dist.mjs';

const OPEN = new Set(['todo', 'in_progress', 'in_review']);
const STATUS = { invalid_argument: 400, duplicate: 400, not_found: 404, permission_denied: 403 };

class HostError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const fail = (code, message, data) => { throw new HostError(code, message, data); };
const str = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const clone = (value) => JSON.parse(JSON.stringify(value));

/** A scenario world, completed with the defaults every thread needs. */
export function makeWorld(input = {}) {
  const world = clone({ tasks: [], agents: [], docs: {}, transcripts: {}, outcomes: {}, asks: [], taskKinds: [], spawnFailure: null, capacity: {}, cannotReadOnly: [], ...input });
  world.workstream = input.workstream;
  world.nextTask = Math.max(0, ...world.tasks.map((t) => Number(String(t.id).replace(/\D/g, '')) || 0)) + 1;
  world.issuedAcks = {};
  world.swarm = null;
  return world;
}

export class StandInHost {
  constructor(world, opts = {}) {
    this.world = world;
    this.token = randomBytes(24).toString('hex');
    this.calls = [];
    this.toolsListed = Promise.withResolvers();
    this.listed = false;
    this.now = opts.now ?? (() => new Date().toISOString());
    /** Real Git worktrees for sub-agents (`create(agent)`, `measure(agent)`); without it outcomes come from `world.outcomes`. */
    this.workspaces = opts.workspaces ?? null;
    this.objectiveWakes = [];
    /** When the person sent the message of the running turn; 0 in a turn the host started. */
    this.personTurnAt = 0;
    this.objective = this.objectiveLoop();
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async listen() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return this;
  }

  get url() {
    return `http://127.0.0.1:${this.server.address().port}/workstream`;
  }

  /** Starts watching for the next CLI process to load its tools; `toolsListed.promise` resolves once it asks for them. */
  expectTools() {
    this.listed = false;
    this.toolsListed = Promise.withResolvers();
  }

  /** Calls recorded since the last `takeCalls()`. */
  takeCalls() {
    const calls = this.calls;
    this.calls = [];
    return calls;
  }

  close() {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  async handle(req, res) {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const tool = decodeURIComponent((req.url ?? '').replace(/^\/workstream\//, ''));
    if (req.method !== 'POST' || !req.url?.startsWith('/workstream/')) return send(404, { ok: false, code: 'not_found', error: 'Not found' });
    if (req.headers.authorization !== `Bearer ${this.token}`) return send(401, { ok: false, code: 'unauthorized', error: 'Unauthorized' });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let args;
    try {
      args = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      return send(400, { ok: false, code: 'invalid_argument', error: 'Body is not JSON.' });
    }
    if (tool === '_context') {
      send(200, { ok: true, result: this.context() });
      this.listed = true;
      this.toolsListed.resolve();
      return;
    }
    try {
      const result = await this.dispatch(tool, args);
      this.calls.push({ tool, args, ok: true, result });
      send(200, { ok: true, result });
    } catch (error) {
      const coded = error instanceof HostError || error instanceof WorkstreamError;
      const body = { ok: false, code: coded ? error.code : 'internal_error', error: error.message, ...(coded && error.data ? { data: error.data } : {}) };
      this.calls.push({ tool, args, ok: false, code: body.code, error: body.error, ...(body.data?.reason ? { reason: body.data.reason } : {}) });
      send(coded ? (STATUS[error.code] ?? 409) : 500, body);
    }
  }

  tools() {
    return workstreamToolsForCaller({ role: 'orchestrator', swarmId: this.world.swarm?.id ?? null });
  }

  context() {
    const ws = this.world.workstream;
    const swarmId = this.world.swarm?.id ?? null;
    const tools = this.tools();
    return { workstreamId: ws.id, agentId: 'orchestrator', role: 'orchestrator', handle: 'orchestrator', swarmId,
      tools: [...tools], toolDefs: toolDefsFor(WORKSTREAM_TOOL_DEFS, tools), errorFormat: 'json' };
  }

  dispatch(tool, args) {
    const handler = this[`tool_${tool}`];
    if (WORKSTREAM_SWARM_TOOLS.has(tool) && !this.world.swarm) fail('operation_rejected', '还没有挂载嵌套 Swarm：先调用 StartTaskSwarm。', { reason: 'no_swarm' });
    if (!this.tools().includes(tool) || typeof handler !== 'function') fail('not_found', `未知工具：${tool}`);
    return handler.call(this, args ?? {});
  }

  // Lookups ---------------------------------------------------------------------------------------

  task(id) {
    const task = this.world.tasks.find((t) => t.id === id && !t.deleted);
    return task ?? fail('not_found', `任务 ${id} 不存在。`);
  }

  agent(ref) {
    const key = str(ref)?.replace(/^@/, '').toLowerCase();
    const agent = key ? this.world.agents.find((a) => a.id.toLowerCase() === key || a.handle === key) : null;
    return agent ?? fail('not_found', `找不到 Agent：${String(ref)}`);
  }

  openBlockers(task) {
    return (task.blockedBy ?? []).filter((id) => {
      const blocker = this.world.tasks.find((t) => t.id === id);
      return blocker && blocker.status !== 'done' && blocker.status !== 'canceled';
    });
  }

  taskView(task, full = true) {
    const { notes = '', ...rest } = task;
    const blockers = this.openBlockers(task);
    return { ...rest, ...(full ? { notes } : { notesPreview: notes.slice(0, 240) }), ...(blockers.length ? { openBlockers: blockers } : {}) };
  }

  agentView(agent) {
    return { ...agent, pendingPermissions: [], hasOutcomeInspection: Boolean(this.world.issuedAcks[agent.id]) };
  }

  // Tasks -----------------------------------------------------------------------------------------

  tool_CreateTask(args) {
    const title = str(args.title) ?? fail('invalid_argument', 'CreateTask 需要 title。');
    for (const id of args.blockedBy ?? []) this.task(id);
    const task = {
      id: `TASK-${this.world.nextTask++}`, title, notes: str(args.notes) ?? '', status: args.status ?? 'todo',
      repoId: str(args.repoId) ?? this.world.workstream.primaryRepoId, executionMode: args.executionMode ?? 'standalone',
      assigneeAgentId: null, links: [], fields: {}, ...(args.blockedBy?.length ? { blockedBy: args.blockedBy } : {}),
      ...(args.priority ? { priority: args.priority } : {}), createdAt: this.now(), updatedAt: this.now(),
    };
    this.world.tasks.push(task);
    return this.taskView(task);
  }

  tool_ListTasks(args) {
    const statuses = Array.isArray(args.statuses) ? args.statuses : null;
    const tasks = this.world.tasks.filter((t) => !t.deleted && (!statuses || statuses.includes(t.status)));
    return { tasks: tasks.map((t) => this.taskView(t, args.includeNotes === true)), nextCursor: null, unreadable: [] };
  }

  tool_ReadTask(args) {
    return this.taskView(this.task(args.taskId));
  }

  tool_UpdateTask(args) {
    const task = this.task(args.taskId);
    if (args.notes !== undefined && args.appendNotes !== undefined) fail('invalid_argument', 'notes 与 appendNotes 不能同时使用。');
    if (args.status !== undefined && !['todo', 'in_progress', 'in_review', 'done', 'canceled'].includes(args.status)) fail('invalid_argument', `未知状态：${args.status}`);
    for (const id of args.blockedBy ?? []) this.task(id);
    for (const key of ['title', 'notes', 'status', 'stage', 'priority', 'repoId', 'assigneeAgentId', 'executionMode']) {
      if (args[key] !== undefined) task[key] = args[key];
    }
    if (args.blockedBy !== undefined) task.blockedBy = args.blockedBy;
    if (str(args.appendNotes)) task.notes = `${task.notes}${task.notes ? '\n\n' : ''}[@orchestrator ${this.now()}] ${args.appendNotes}`;
    if (args.fields) task.fields = { ...task.fields, ...args.fields };
    task.updatedAt = this.now();
    return this.taskView(task);
  }

  tool_DeleteTask(args) {
    const task = this.task(args.taskId);
    task.deleted = true;
    return { deleted: task.id };
  }

  // Agents ----------------------------------------------------------------------------------------

  tool_SpawnAgent(args) {
    const handle = str(args.handle)?.replace(/^@/, '').toLowerCase() ?? fail('invalid_argument', 'SpawnAgent 需要 handle。');
    const brief = str(args.brief) ?? fail('invalid_argument', 'SpawnAgent 需要 brief。');
    if (this.world.agents.some((a) => a.handle === handle)) fail('duplicate', `@${handle} 已存在；同一任务的后续工作请用 SendMessage 复用它。`);
    if (args.taskId !== undefined && args.taskTitle !== undefined) fail('invalid_argument', 'taskId 与 taskTitle 只能给一个：已有任务用 taskId，新任务用 taskTitle。');
    let task = args.taskId === undefined ? null : this.task(args.taskId);
    if (task && !OPEN.has(task.status)) fail('operation_rejected', `${task.id} 已是 ${task.status}，不能派发。`);
    if (task && this.openBlockers(task).length) fail('operation_rejected', `${task.id} 仍被 ${this.openBlockers(task).join('、')} 阻塞，不能派发。`, { reason: 'task_blocked' });
    if (this.world.spawnFailure) fail(this.world.spawnFailure.code ?? 'operation_rejected', this.world.spawnFailure.error);
    const kinds = ['research', 'review', 'test', 'other', ...this.world.taskKinds.map((kind) => kind.name)];
    if (str(args.kind) && !kinds.includes(str(args.kind))) fail('invalid_argument', `未知的任务类型：${args.kind}（可用：${kinds.join('、')}）。`);
    const readOnly = args.readOnly === true || args.policyCap === 'read-only';
    const cli = str(args.cli) ?? 'codex';
    // The app's own refusal for a CLI that cannot enforce read-only where no worktree may be used instead.
    if (readOnly && this.world.cannotReadOnly.includes(cli)) {
      fail('invalid_argument', `${cli} 不能强制只读，只能改在独立 worktree 里运行；但这个 Workstream 关闭了独立 worktree 隔离，所以无法派发。请换用 codex、claude 或 pi；如果 CLI 是人在设置里固定的，请告诉人。`,
        { reason: 'read_only_unsupported' });
    }
    const repo = this.world.workstream.repos.find((r) => r.repoId === (str(args.repoId) ?? task?.repoId ?? this.world.workstream.primaryRepoId));
    if (!repo) fail('not_found', `仓库 ${args.repoId} 不在这个 Workstream 里。`);
    if (args.taskTitle !== undefined) task = this.task(this.tool_CreateTask({ title: args.taskTitle, notes: brief, repoId: repo.repoId }).id);
    const isolated = !readOnly && this.world.workstream.autonomy.isolateWritableTasks;
    const worktree = join(`${repo.rootPath}.aha-worktrees`, handle);
    const agent = {
      id: `agent-${handle}`, handle, title: str(args.title) ?? handle, role: args.role === 'listener' ? 'listener' : 'task-agent',
      cliId: cli, model: str(args.model), status: 'pending', waitingOn: null, readOnly, repoId: repo.repoId,
      taskId: task?.id ?? null, workspaceMode: isolated ? 'worktree' : 'inherit',
      cwd: isolated ? worktree : repo.rootPath, worktreePath: isolated ? worktree : null,
      branch: isolated ? `aha/${handle}` : null, lastOutcomeUnknown: false, turnCount: 0, pendingMessageCount: 1, brief,
    };
    if (isolated) this.workspaces?.create(agent);
    this.world.agents.push(agent);
    if (task) {
      task.assigneeAgentId = agent.id;
      task.links = [...(task.links ?? []), { kind: 'session', sessionId: agent.id, label: `@${handle}` }];
      if (task.status === 'todo') task.status = 'in_progress';
    }
    return {
      agentId: agent.id, handle, role: agent.role, kind: str(args.kind) ?? 'other', status: agent.status, cliId: agent.cliId, policy: readOnly ? 'read-only' : 'workspace-write',
      readOnly, workspaceMode: agent.workspaceMode, cwd: agent.cwd, worktreePath: agent.worktreePath, taskId: agent.taskId,
      note: '已派发并立即返回；它完成、被阻塞或产出依赖物时会回报你。',
    };
  }

  tool_ListAgents(args) {
    const agents = this.world.agents.filter((a) => args.includeArchived === true || !a.archived);
    const running = agents.filter((a) => a.status === 'running');
    const runningByCli = {};
    for (const a of running) runningByCli[a.cliId] = (runningByCli[a.cliId] ?? 0) + 1;
    return {
      agents: agents.map((a) => this.agentView(a)),
      capacity: { maxRunning: 4, maxRunningPerCli: 4, ...this.world.capacity, running: running.length, runningByCli, waiting: agents.filter((a) => a.status === 'pending').length, cooldowns: [] },
    };
  }

  tool_ReadAgentTranscript(args) {
    const agent = this.agent(args.sessionId);
    const turns = this.world.transcripts[agent.handle] ?? [];
    return { agentId: agent.id, handle: agent.handle, totalTurns: turns.length, firstTurn: 0, turns, truncated: false };
  }

  tool_InspectAgentOutcome(args) {
    const agent = this.agent(args.sessionId);
    const measured = (agent.worktreePath && this.workspaces?.measure(agent)) || (this.world.outcomes[agent.handle] ?? { statusPorcelain: '', diffStat: '' });
    const view = { agentId: agent.id, handle: agent.handle, lastOutcomeUnknown: agent.lastOutcomeUnknown, cwd: agent.cwd, worktreeHead: 'HEAD', ...measured };
    if (!agent.lastOutcomeUnknown) return { ...view, ackToken: null, note: '结果已知，无需确认。' };
    const ackToken = `ack-${randomBytes(6).toString('hex')}`;
    this.world.issuedAcks[agent.id] = ackToken;
    return { ...view, ackToken, inspectedAt: this.now(),
      note: '核对 diff 与时间线后，用 SendMessage(acknowledgeUnknownOutcome=<ackToken>, message=<下一步指令>) 续做；期间若工作区或时间线再变化，令牌作废需重新核对。' };
  }

  tool_SendMessage(args) {
    const message = str(args.message) ?? fail('invalid_argument', 'SendMessage 需要非空 message。');
    if (/^@?orchestrator$/i.test(String(args.sessionId ?? ''))) fail('invalid_argument', 'Orchestrator 不能给自己发消息。');
    const agent = this.agent(args.sessionId);
    if (agent.role === 'swarm-member') fail('operation_rejected', `@${agent.handle} 是嵌套 Swarm 成员：请用 post_message @成员名 在 Swarm 看板上沟通。`);
    let acknowledged = false;
    if (agent.lastOutcomeUnknown) {
      const issued = this.world.issuedAcks[agent.id];
      if (!issued || args.acknowledgeUnknownOutcome !== issued) {
        fail('outcome_unknown_requires_ack', `@${agent.handle} 上一轮结果未知，需先核对确认才能续做。先 InspectAgentOutcome 核对改动，再带 acknowledgeUnknownOutcome=<ackToken> 发送。`,
          { reason: 'outcome_unknown_requires_ack', agentId: agent.id, handle: agent.handle });
      }
      agent.lastOutcomeUnknown = false;
      delete this.world.issuedAcks[agent.id];
      acknowledged = true;
    }
    if (args.taskId !== undefined) {
      const task = this.task(args.taskId);
      if (!OPEN.has(task.status)) fail('operation_rejected', `${task.id} 已是 ${task.status}，不能交给 @${agent.handle}。`);
      agent.taskId = task.id;
      task.assigneeAgentId = agent.id;
      if (task.status === 'todo') task.status = 'in_progress';
    }
    const revived = Boolean(agent.archived);
    agent.archived = undefined;
    agent.pendingMessageCount = (agent.pendingMessageCount ?? 0) + 1;
    if (args.steer === true && agent.status === 'running') {
      return { delivered: 'steered', to: agent.handle, agentId: agent.id, status: agent.status, revived, acknowledged };
    }
    const startsNow = agent.status === 'idle';
    if (startsNow) agent.status = 'running';
    return { delivered: startsNow ? 'started' : 'queued', to: agent.handle, agentId: agent.id, status: agent.status, revived, acknowledged, message };
  }

  tool_InterruptAgent(args) {
    const agent = this.agent(args.sessionId);
    const wasRunning = agent.status === 'running';
    agent.status = 'idle';
    agent.pendingMessageCount = 0;
    return { agentId: agent.id, handle: agent.handle, interrupted: wasRunning, status: 'idle' };
  }

  tool_HandoffAgent(args) {
    const agent = this.agent(args.sessionId);
    const targetCli = str(args.targetCli) ?? fail('invalid_argument', 'HandoffAgent 需要 targetCli。');
    if (agent.status === 'running') fail('operation_rejected', `@${agent.handle} 正在运行；先 InterruptAgent 再切换 CLI。`);
    agent.cliId = targetCli;
    return { agentId: agent.id, handle: agent.handle, cliId: targetCli, status: args.autoStart === false ? 'idle' : 'running' };
  }

  tool_RenameAgent(args) {
    const agent = this.agent(args.sessionId);
    agent.title = str(args.title) ?? fail('invalid_argument', 'RenameAgent 需要 title。');
    return { agentId: agent.id, title: agent.title };
  }

  tool_ArchiveAgent(args) {
    const agent = this.agent(args.sessionId);
    agent.archived = args.keepWorkspace === false ? 'computer-deleted' : 'computer-kept';
    agent.status = 'idle';
    return { agentId: agent.id, handle: agent.handle, archived: agent.archived };
  }

  // Person, docs, teams, Git ----------------------------------------------------------------------

  tool_AskUser(args) {
    const questions = Array.isArray(args.questions) ? args.questions : [];
    if (questions.length < 1 || questions.length > 4) fail('invalid_argument', 'AskUser 需要 1-4 个问题。');
    const ask = { id: `ask-${this.world.asks.length + 1}`, questions, status: 'pending' };
    this.world.asks.push(ask);
    return { askIds: [ask.id], status: 'queued', note: '已排队给人；回答会作为高优先级唤醒送达，期间继续推进。' };
  }

  tool_WithdrawAskUser(args) {
    const pending = this.world.asks.filter((a) => a.status === 'pending');
    if (!Array.isArray(args.askIds)) return { pending: pending.map((a) => ({ askId: a.id, questions: a.questions.map((q) => q.question) })) };
    for (const ask of pending) if (args.askIds.includes(ask.id)) ask.status = 'withdrawn';
    return { withdrawn: args.askIds };
  }

  tool_RequestAttention(args) {
    const note = str(args.note) ?? fail('invalid_argument', 'RequestAttention 需要 note。');
    const target = str(args.target) ?? fail('invalid_argument', 'RequestAttention 需要 target。');
    const path = target.replace(/^document:\/\//, '').split('#')[0];
    if (!this.world.docs[path]) fail('not_found', `共享文档 ${path} 不存在。`);
    return { requested: true, target, note };
  }

  tool_ReportObjective(args) {
    return this.objective.report(this.world.workstream.id, args, (since, action) => {
      if (!(this.personTurnAt > since)) fail('operation_rejected', `${action}需要人的确认：只有人在主对话里亲自发来的、晚于该请求的消息这一轮才算数。`, { reason: 'person_turn_required' });
      return '';
    });
  }

  /** The app's own objective loop over the scripted world, so wake text, evidence rules and refusals are the real ones. */
  objectiveLoop() {
    const { world } = this;
    const live = () => world.agents.filter((a) => !a.archived);
    return new WorkstreamObjectiveLoop(new WorkstreamObjectives({ readObjectives: async () => [], saveObjective: async () => {} }), {
      now: () => Date.now(), workstream: () => world.workstream, available: () => true,
      setGoal: async (_id, goal) => { world.workstream.goal = goal; },
      agentTurns: () => world.agents.reduce((sum, a) => sum + (a.turnCount ?? 0), 0),
      waitingOn: () => (world.asks.some((ask) => ask.status === 'pending') ? 'person' : live().some((a) => a.status !== 'idle') ? 'agents' : null),
      stuckAgents: () => null, orchestratorReady: () => true, orchestratorInterrupted: async () => false,
      progressSignature: async () => JSON.stringify([world.tasks.map((t) => [t.id, t.status]), world.agents.map((a) => [a.id, a.turnCount]), Object.entries(world.docs).map(([path, doc]) => [path, doc.version])]),
      wake: (_id, event) => this.objectiveWakes.push(event), record: () => {}, changed: () => {},
    }, 0);
  }

  /** The person's objective as set in the app; resolves to the wake it causes. */
  async setObjective({ goal, criteria, limits = DEFAULT_OBJECTIVE_LIMITS }) {
    await this.objective.save(this.world.workstream.id, { goal, criteria, limits });
    return this.objectiveWakes.splice(0);
  }

  /** The person pauses it, a moment before their next message. */
  async pauseObjective() {
    await this.objective.act(this.world.workstream.id, 'pause');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }

  /** The host's idle check; the wake for an unfinished objective, or null when something still holds it. */
  async objectiveIdle() {
    await this.objective.sweep();
    return this.objectiveWakes.length ? this.objectiveWakes.splice(0) : null;
  }

  tool_SpaceDoc(args) {
    const docs = this.world.docs;
    const path = str(args.path);
    switch (args.action) {
      case 'list':
        return { docs: Object.entries(docs).filter(([p]) => !args.prefix || p.startsWith(args.prefix))
          .map(([p, d]) => ({ path: p, version: d.version, bytes: Buffer.byteLength(d.content) })), localMirrorDir: '(eval)' };
      case 'read': {
        const doc = (path && docs[path]) ?? fail('not_found', `共享文档 ${path} 不存在。`);
        return { path, version: doc.version, content: doc.content, totalLines: doc.content.split('\n').length };
      }
      case 'write': {
        if (!path) fail('invalid_argument', 'SpaceDoc write 需要 path。');
        if (docs[path] && args.expectedVersion !== docs[path].version) fail('operation_rejected', `${path} 已存在（version ${docs[path].version}），整篇覆盖需要 expectedVersion。`);
        docs[path] = { content: String(args.content ?? ''), version: (docs[path]?.version ?? 0) + 1 };
        return { path, version: docs[path].version };
      }
      case 'edit': {
        const doc = (path && docs[path]) ?? fail('not_found', `共享文档 ${path} 不存在。`);
        if (!doc.content.includes(String(args.oldText ?? ''))) fail('operation_rejected', 'oldText 不在文档里。');
        doc.content = doc.content.replace(String(args.oldText), String(args.newText ?? ''));
        doc.version += 1;
        return { path, version: doc.version };
      }
      case 'delete':
        if (!path || !docs[path]) fail('not_found', `共享文档 ${path} 不存在。`);
        delete docs[path];
        return { deleted: path };
      case 'comment':
        if (!path || !docs[path]) fail('not_found', `共享文档 ${path} 不存在。`);
        return { commented: path };
      default:
        return fail('invalid_argument', `未知 action：${args.action}`);
    }
  }

  // Nested Swarm ----------------------------------------------------------------------------------

  tool_StartTaskSwarm(args) {
    const objective = str(args.objective) ?? fail('invalid_argument', 'StartTaskSwarm 需要 objective。');
    const { workstream } = this.world;
    if (!workstream.autonomy.autoTeamForComplexTasks) {
      fail('operation_rejected', '这个 Workstream 关闭了「Workstream 自动组 Swarm」：只有人用 /swarm 或 /teamwork 明确要求时才能拉起嵌套 Swarm。请改为 SpawnAgent 委派，或先问人。', { reason: 'auto_team_disabled' });
    }
    const title = str(args.title) ?? objective.slice(0, 80);
    const taskId = str(args.taskId);
    const task = taskId ? this.task(taskId) : this.task(this.tool_CreateTask({ title, notes: objective }).id);
    if (!OPEN.has(task.status)) fail('operation_rejected', `${task.id} 已是 ${task.status}，不能再拉起 Swarm。`);
    if (this.openBlockers(task).length) fail('operation_rejected', `${task.id} 仍被 ${this.openBlockers(task).join('、')} 阻塞，不能拉起 Swarm。`, { reason: 'task_blocked' });
    const reused = this.world.swarm !== null;
    const swarm = this.world.swarm ??= {
      id: 'swarm-eval', title, objective, mode: args.mode === 'teamwork' ? 'teamwork' : 'swarm', repoRootPath: workstream.repos[0].rootPath,
      phase: args.mode === 'teamwork' ? 'scoping' : 'working', memberCeiling: { permissionMode: 'full-access', readOnly: false }, plan: null, members: [], posts: [],
    };
    Object.assign(task, { status: 'in_progress', executionMode: 'swarm', swarmSessionId: swarm.id });
    return { swarmId: swarm.id, taskId: task.id, mode: swarm.mode, phase: swarm.phase, reused, instructions: buildWorkstreamSwarmInstructions(swarm, task, ['codex', 'claude']) };
  }

  /** Members never run here: the host accepts the team and the turn can end, as it does while real members work. */
  tool_swarm(args) {
    const { swarm } = this.world;
    switch (args.action) {
      case 'status':
        return { swarmId: swarm.id, phase: swarm.phase, plan: swarm.plan, members: swarm.members };
      case 'plan':
        swarm.plan = { summary: args.summary ?? '', threads: args.threads ?? [] };
        return { ok: true, plan: swarm.plan };
      case 'add': {
        const name = str(args.name) ?? fail('invalid_argument', 'add 需要 name。');
        str(args.brief) ?? fail('invalid_argument', 'add 需要 brief。');
        if (swarm.phase === 'scoping') fail('operation_rejected', '蓝图还没有得到人的确认，不能添加成员。');
        if (swarm.members.some((member) => member.name === name)) fail('duplicate', `成员 ${name} 已存在。`);
        const member = { name, cli: str(args.cli) ?? 'codex', readOnly: args.readOnly === true, state: 'working' };
        swarm.members.push(member);
        return member;
      }
      case 'title': case 'channel': case 'models': case 'model':
        return { ok: true };
      default:
        return fail('operation_rejected', `成员还在干活，现在不能 ${args.action}。`);
    }
  }

  tool_post_message(args) {
    this.world.swarm.posts.push({ seq: this.world.swarm.posts.length + 1, from: 'coordinator', text: String(args.text ?? '') });
    return { seq: this.world.swarm.posts.length };
  }

  tool_read_board() {
    return { posts: this.world.swarm.posts };
  }

  tool_board_wait() {
    return { posts: [], timedOut: true };
  }

  gitRefused(tool) {
    return fail('permission_denied', `${tool} 被拒绝：这个 Workstream 的 Git 交付上限是 keep-changes，改动留在各自的 worktree 里由人审阅合并。`, { reason: 'permission_denied', ceiling: 'keep-changes' });
  }

  tool_GitCommit() { return this.gitRefused('GitCommit'); }
  tool_GitPush() { return this.gitRefused('GitPush'); }
  tool_GitMerge() { return this.gitRefused('GitMerge'); }
  tool_GitCleanup() { return this.gitRefused('GitCleanup'); }
  tool_GitMergePreview(args) {
    return { sources: Array.isArray(args.sources) ? args.sources : [], ceiling: 'keep-changes', note: '只读预览；keep-changes 下不能合并。' };
  }
}
