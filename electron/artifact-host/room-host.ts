import type { RoomDirectory } from './room-directory.js';
import type { RoomAddress, RoomSelection } from '../artifacts/room-directory.js';
import { memberUpdate } from '../artifacts/room-config.js';
import { roomPermission } from '../orchestration/agent-permissions.js';
import { roomModelConfig, resolveRoomModel, roomPreference, type RoomEnvironment, type RoomGlobalEngine } from './room-models.js';
import { parseReply, roomStream } from './room-stream.js';
import { actionError, engineFailure, requireRoomModel, RoomEngineError } from './room-engine-error.js';
import { readRoomPlan, type RoomCoordination, type RoomPlan } from './room-coordination.js';
import type { TurnDelivery } from '../orchestration/agent-session-driver.js';
import { RoomThreadPool } from './room-thread-pool.js';
import type { Job, Assignment } from './room-turn.js';
import type { Member } from './room-members.js';
type MemberRun = {
  selected: ReturnType<typeof resolveRoomModel>;
  job: Job;
  readOnly: boolean;
  controller: AbortController;
  sessionId: string;
  watch: RoomWatch;
};
import { readMaterials, type Upload, type Material } from './room-materials.js';
import { RoomWriterGate, roomTarget } from './room-writer-gate.js';
import { RoomWatch } from './room-watch.js';
import { route, isStop } from './room-routing.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { RefreshDeferred } from '../artifacts/workspace-binding.js';
import { roomVersionHistory, FIRST_PAGE_HISTORY_COUNT } from '../artifacts/room-versions.js';
import { RoomFileMonitor } from './room-file-monitor.js';
import type { AgentSessionManager } from '../orchestration/agent-session-manager.js';
import type { ArtifactViewHost } from './artifact-view-host.js';
import { invite, members as defaultMembers } from './room-members.js';
import { type Message, trimHistory, storedCrop, RoomHistory, directoryGuard, executionKey, roomTurn, RoomReplyUnconfirmed } from './room-turn.js';
import type { VoiceOperation, VoiceStatus, WindowsModel } from '../asr/windows-model.js';
import { openVoice } from './room-voice.js';
import { captureFailure, microphoneErrors } from './room-microphone.js';
import type { XfyunCredentials } from '../asr/xfyun-iat.js';
const dir = fileURLToPath(new URL('./room/', import.meta.url));
const dockUrl = new URL('./room/dock.html', import.meta.url).href;

// Only the copy sent to say loses Markdown formatting.
export function speechText(text: string) {
  let fence = '';
  return text
    .split(/\r?\n/)
    .map((line) => {
      const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
      if (fence) {
        if (!marker || !marker[1].startsWith(fence) || marker[2].trim()) return line;
        fence = '';
        return '';
      }
      if (marker) {
        fence = marker[1];
        return '';
      }
      // Never interpret emphasis or links inside code. Intraword underscores
      // and stars next to whitespace (as in "2 * 3 * 4") are literal.
      return line
        .replace(/^[ \t]*(?:#{1,6}|>|[-+*]|\d+[.)])[ \t]+/, '')
        .split(/(?<![\\\x60])(\x60+[^\x60]+\x60+)(?!\x60)/)
        .map((part, i) => {
          if (i % 2) return part.replace(/^\x60+|\x60+$/g, '');
          return part
            .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/(?<![\\*\d])(\*{1,2}|~~)(?![\s*])(.+?)(?<![\s\\*])\1(?!\*)/g, '$2')
            .replace(/(?<![\\\p{L}\p{N}_])(_{1,2})(?![\s_])(.+?)(?<![\s\\_])\1(?![\p{L}\p{N}_])/gu, '$2');
        })
        .join('');
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export class RoomHost {
  private focused?: string;
  private voiceRooms = new Map<string, () => { engine: string; demo: boolean }>();

  async windowsSpeech(op: VoiceOperation, expected?: string): Promise<VoiceStatus> {
    const model = this.windowsModel;
    if (!model) throw Error('当前设备不支持 Windows 本机听写，请使用文字。');
    // The built-in demo is a standalone (unmanaged) room.
    const current = () => this.focused ?? [...this.voiceRooms.keys()].find(id => !this.managed.has(id));
    const id = current();
    const room = id ? this.voiceRooms.get(id) : undefined;
    if (expected !== undefined && expected !== id) throw Error('已切换讨论室，请重新打开语音输入。');
    if (op === 'check') await model.check();
    if (op === 'download') {
      if (room?.().demo || [...this.voiceRooms.values()].some(state => state().demo))
        throw Error('演示房不联网，请离开演示房后下载模型。');
      model.download();
    }
    if (op === 'cancel') model.cancel();
    if (op === 'local' || op === 'cloud' || op === 'text') {
      if (!id || expected !== id) throw Error('请先打开讨论室。');
      await this.action(id, 'engine', op);
    }
    if (id !== current() || (id && room !== this.voiceRooms.get(id)))
      throw Error('已切换讨论室，请重新打开语音输入。');
    return { ...model.status(), id, demo: false, ...room?.() };
  }
  private referenceOwners=new Map<string,string>();
  private managed = new Map<string, {
    address: RoomAddress;
    focus: (value: boolean) => void;
    retain: () => boolean;
    versionCommit?: Promise<void>;
  }>();
  private focus(id?: string) {
    if (this.focused === id) return;
    if (this.focused) this.managed.get(this.focused)?.focus(false);
    this.focused = id;
    if (id) this.managed.get(id)?.focus(true);
  }
  showing({ workstreamId, roomId }: RoomAddress) {
    const active = this.focused && this.managed.get(this.focused);
    return !!active && active.address.workstreamId === workstreamId && active.address.roomId === roomId;
  }
  async park(id: string) {
    const entry = this.managed.get(id);
    // Preparation is cancellable by blur. Once the room write starts, wait for
    // failure or for retirement and mount before moving focus or discarding the view.
    const commit = entry?.versionCommit;
    if (commit) {
      await commit;
      if (this.managed.get(id) !== entry) return { keep: false };
    }
    if (this.focused === id) this.focus();
    const keep = !!commit || !!entry?.retain();
    if (entry && !keep) this.openRooms.get(entry.address.roomId)?.();
    return { keep };
  }
  removed(ids: string[]) {
    for (const id of ids) this.globalEngines.delete(id);
    for (const [id, entry] of this.managed) {
      if (!ids.includes(entry.address.roomId)) continue;
      if (this.focused === id) this.focus();
      this.openRooms.get(entry.address.roomId)?.();
    }
  }
  async enter(host: ArtifactViewHost, id: string, request: RoomSelection) {
    const d = host.descriptor(id);
    const prior = this.managed.get(id);
    if (this.referenceOwners.has(id) || !this.directory || prior && (prior.address.roomId !== request.roomId ||
        prior.address.workstreamId !== request.workstreamId)) throw Error('请重新选择讨论室。');
    const selected = await this.directory.select(request, d,
      () => host.ownsRoom(id) && host.descriptor(id) === d, !!host.detachedCwd(id), () => {
        // Only new rooms consume the preselection. Missing evidence is a
        // dispatch gate, not a reason to change the model or defer entry.
        const initial = request.initialMain;
        const choice = resolveRoomModel(initial?.modelConfig, false,
          this.roomEnvironment(undefined, undefined, d.workspaceRoot));
        if (initial && choice.blockedSource) requireRoomModel(choice);
        if (choice.mode === 'custom') {
          if (!this.disabledClis.includes(choice.provider) && !choice.checking && !choice.model && !choice.effort) requireRoomModel(choice);
          return initial;
        }
        if (!choice.blockedSource && (choice.model || choice.effort)) {
          const pick = roomModelConfig.safeParse({ mode: 'custom', cliId: choice.provider, model: choice.model, effort: choice.effort });
          // An incompatible workbench preference stays global and blocked.
          if (pick.success) return { ...initial, modelConfig: pick.data };
        }
      });
    if (prior) this.focus(id);
    else await this.toggle(host, id, true, selected.address, request.unavailable);
    if (!this.managed.has(id)) throw Error('讨论室已切换，请重新打开。');
    if (d.kind !== 'room-centered') {
      // A manual first pick can complete a centered coordinator's binding too.
      this.coordination?.promoted(selected.address.workstreamId, selected.address.roomId);
      this.coordination?.idle(selected.address.workstreamId);
    }
    return selected;
  }
  private actions = new Map<string, (op: string, value: unknown) => Promise<void | { unchanged: boolean }>>();
  // All rooms share the window's preference. Null explicitly clears it, while
  // undefined leaves the environment-supplied default in effect.
  private preferredCli?: string | null;
  private disabledClis: string[] = [];
  // A parked room may be remounted. Remember which global engine its members saw
  // so filtering the launch menu cannot silently redirect their next message.
  private globalEngines = new Map<string, Map<string, RoomGlobalEngine>>();
  defaults(preferred: string | null, disabled: string[]) {
    const model = resolveRoomModel(undefined, false, this.roomEnvironment(preferred, disabled));
    return { model, checking: !!model.checking, locked: model.drivers.filter(d => this.driverReadOnly(d.id)).map(d => d.id) };
  }
  allowsCatalog(provider: string, instanceId?: string) {
    return !this.disabledClis.includes(provider) && (!instanceId ||
      (this.actions.has(instanceId) && (!this.managed.has(instanceId) || this.focused === instanceId)));
  }
  private modelListeners = new Set<() => void>();
  setPreferredCli(value: string | null, disabled = this.disabledClis) {
    this.disabledClis = disabled;
    this.preferredCli = value;
    this.refreshPermissions();
  }
  refreshPermissions() {
    for (const refresh of this.modelListeners) refresh();
  }
  private roomEnvironment(preferred = this.preferredCli, disabled = this.disabledClis, cwd?: string) {
    const env = this.environment(cwd);
    const enabled = (id: string) => !disabled.includes(id);
    return {
      ...env, disabled, preferred: preferred === undefined ? env.preferred : preferred,
      preferredExplicit: preferred === undefined ? env.preferredExplicit : !!preferred,
      installed: env.installed.filter(enabled),
      checking: env.checking?.filter(enabled),
      unavailableChoices: env.unavailableChoices?.filter(enabled),
    };
  }
  private audio = new Set<string>();
  get recording() {
    return this.audio.size > 0;
  }
  get projectOpen() {
    return this.actions.size > 0;
  }
  async action(id: string | undefined, op: string, value?: unknown, disabled?: string[]) {
    const invoke = id && this.actions.get(id);
    if (op === 'preferredCli' && (!id || invoke) && (value === null || typeof value === 'string'))
      return this.setPreferredCli(value, disabled);
    if (!invoke) throw Error('请重新打开讨论室后再试');
    return invoke(op, value);
  }
  private draining = new Map<RoomThreadPool, Promise<void>>();
  private openings = new Map<string, symbol>();
  private shutdown(pool: RoomThreadPool, inFlight: Promise<unknown>[] = []) {
    const work = pool.drain(false, inFlight);
    this.draining.set(pool, work);
    void work.then(
      () => this.draining.delete(pool),
      () => this.failed.add(pool),
    );
    return work;
  }
  private async settle() {
    for (const pool of [...this.draining.keys()]) {
      // A concurrent close shares the same attempt. Only an already failed attempt may retry.
      if (this.failed.has(pool)) {
        this.failed.delete(pool);
        this.shutdown(pool);
      }
    }
    const result = await Promise.allSettled([...this.draining.values()]);
    const failure = result.find((r) => r.status === 'rejected');
    if (failure) throw failure.reason;
  }
  private failed = new Set<RoomThreadPool>();
  closeAll() {
    this.focus();
    this.openings.clear();
    for (const close of [...this.openRooms.values()]) close();
    return this.settle();
  }
  private cropSenders = new Map<string, (token: string, role: string) => Promise<void>>();
  async sendCrop(host: ArtifactViewHost, id: string, token: string, role: '开发' | '设计' = '开发', preferredCli?: string | null) {
    if (this.directory?.managed(host.descriptor(id).workspaceRoot) && !this.managed.has(id))
      throw Error('请回到主界面，在左侧选择讨论室。本次裁片未发送。');
    if (this.managed.has(id) && id !== this.focused) throw Error('讨论室已切换，本次裁片未发送。');
    if (preferredCli !== undefined) this.setPreferredCli(preferredCli);
    if (!this.cropSenders.has(id)) await this.toggle(host, id);
    const sender = this.cropSenders.get(id);
    if (!sender) throw Error('讨论室已关闭');
    await sender(token, role);
    return {};
  }
  private writerGate = new RoomWriterGate();
  private previews = new Map<string, {
    root: string; address?: RoomAddress;
    written: (version?: string) => void;
    delivery: (key: string, status: 'target_dirty' | 'finalized') => void;
  }>();
  written(root: string, version?: string, agent?: string) {
    for (const preview of this.previews.values())
      if (preview.root === root && (!preview.address || this.coordination?.receives(preview.address, agent)))
        preview.written(version);
  }
  delivery(root: string, key: string, status: 'target_dirty' | 'finalized') {
    for (const preview of this.previews.values())
      if (preview.root === root && (!preview.address || this.coordination?.receives(preview.address)))
        preview.delivery(key, status);
  }
  private openRooms = new Map<string, () => void>();
  constructor(
    private agents: AgentSessionManager,
    private historyDir: string,
    private credentials: () => XfyunCredentials | null,
    private writers: Set<string>,
    private readOnly = (host: ArtifactViewHost, id: string) => host.roomReadOnly(id),
    private microphone: () => Promise<boolean> = async () => true,
    private historyKey = (root: string) => root,
    private activation = () => 0,
    private confirm: (message: string, detail: string, button: string) => Promise<boolean> = async () =>
      false,
    private environment: (cwd?: string) => RoomEnvironment = () => ({ installed: ['codex'] }),
    private confirmDemoReady: (programId: string) => Promise<boolean> = async () => false,
    private driverReadOnly: (id: ReturnType<typeof resolveRoomModel>['provider']) => boolean = () => false,
    readonly coordination?: RoomCoordination,
    readonly directory?: RoomDirectory,
    private windowsModel?: WindowsModel,
  ) {}
  async authorizeDemo() {
    const programId = this.requireDemo();
    if (!programId || !(await this.confirmDemoReady(programId))) throw Error('请先登录 Codex 并复检，再体验内置只读演示房。');
    if (this.requireDemo() !== programId) throw Error('Codex 程序已更改，请复检后重试。');
  }
  requireDemo() {
    const { error, programId } = resolveRoomModel(undefined, true, this.environment());
    if (error) throw Error(error);
    return programId;
  }
  async toggle(host: ArtifactViewHost, id: string, sidebar = false, address?: RoomAddress, unavailable = false, preferredCli?: string | null) {
    // The room, history, floating layer and task route always belong to the pinned instance.
    let surface = id;
    const descriptor = () => host.descriptor(surface);
    const initial = descriptor();
    const artifactKey = () => JSON.stringify([host.descriptor(id).kind, host.descriptor(id).entry]);
    const root = initial.workspaceRoot;
    if (!address && this.directory?.managed(root)) throw Error('请回到主界面，在左侧选择讨论室。');
    if (preferredCli !== undefined) this.setPreferredCli(preferredCli);
    const roomKey = address?.roomId ?? root;
    const foreground = () => !address || this.focused === id;
    const token = Symbol(id);
    this.openings.set(roomKey, token);
    const activation = this.activation();
    const valid = () =>
      this.openings.get(roomKey) === token && activation === this.activation() && host.ownsRoom(id) && host.ownsRoom(surface) &&
      (!address || !!this.directory?.alive(address));
    const opening = () => valid() && descriptor() === initial;
    const centered = () => descriptor().kind === 'room-centered';
    const old = this.openRooms.get(roomKey);
    if (old) {
      old();
      if (!sidebar) return this.settle();
    }
    if (this.draining.size) await this.settle();
    if (!opening()) return;
    const demo = descriptor().kind === 'web-static' && !descriptor().capabilities.snapshotSwitchable;
    if (demo) {
      this.requireDemo();
      this.windowsModel?.cancel();
    }
    const detached = host.detachedCwd?.(id);
    const cwd = detached ?? root;
    const projectReadOnly = () => unavailable || !!detached || !!host.isHistorical?.(surface) || this.readOnly(host,surface) ||
      (id!==surface && (!!host.isHistorical?.(id) || this.readOnly(host,id)));
    const guard = await directoryGuard(cwd);
    if (!opening()) return;
    const history = address ? this.directory!.history(address) : new RoomHistory(this.historyDir, this.historyKey(root));
    const rows = await history.load();
    // Object identity is intentional: reloaded rows and old files are local
    // history only. Never stamp a recipient onto a stored transcript.
    const owners = new WeakMap<object, string>();
    const ownerOf = (model: MemberRun['selected']) =>
      demo ? 'demo' : this.environment(cwd).historyOwner?.(model.provider, model.contextId);
    let batchOwner: string | undefined;
    const requireOwner = (owner: string | undefined, model: MemberRun['selected']) => {
      if (!owner || owner !== ownerOf(model)) throw Error('无法确认旧内容与当前账号同源，请重新提供本次需要发送的内容。');
    };
    if (!opening()) return;
    const members = defaultMembers.slice();
    const meta = await history.metadata();
    if (meta.engine === 'local' && this.windowsModel) await this.windowsModel.check();
    const runMode = () => address ? this.directory!.runMode(address.workstreamId) : meta.runMode ?? 'confirm';
    if (!opening()) return;
    for (const guest of meta.guests) members.push(invite(members, guest));
    const gate = this.coordination?.office?.gate ?? this.writerGate;
    const control = this.coordination;
    let binding: ReturnType<RoomCoordination['attach']>;
    let plan: RoomPlan | undefined;
    let choosePrimary: Pick<typeof initial, 'kind' | 'entry'> | undefined;
    const unknown = () => {
      gate.markUnknown(root);
      if (binding) control?.unknown(binding.id, true);
    };
    let associate = !demo && !detached && meta.associate;
    const pool = new RoomThreadPool(this.agents, meta.threads);
    const runs = new Map<string, MemberRun>();
    const reviews = new Map<string, AbortController>();
    const inFlight = new Set<Promise<unknown>>();
    let deleting = false,
      disposed = false;
    const busy = () => !!(runs.size || reviews.size);
    let switching = '';
    const globalEngines = this.globalEngines.get(roomKey) ?? new Map<string, RoomGlobalEngine>();
    this.globalEngines.set(roomKey, globalEngines);
    const availability = (model: ReturnType<typeof resolveRoomModel>, drivers = model.drivers) => {
      const disabled = !model.blockedSource && this.disabledClis.includes(model.provider);
      return { ...model, drivers, disabled, error: disabled ? '该引擎已停用，请重新启用或更换引擎后重发。' : model.error };
    };
    const resolveModel = (member = 'main') => {
      const env = this.roomEnvironment(undefined, undefined, cwd);
      const previous = globalEngines.get(member);
      // Keep the room's provider across launcher changes, including when a higher
      // priority CLI comes back. Still resolve live model settings and program identity.
      // Only an unconfirmed recommendation can fall back on physical removal.
      const retain = previous && (env.installed.includes(previous.provider) ||
        this.disabledClis.includes(previous.provider) || env.checking?.includes(previous.provider) ||
        env.unavailableChoices?.includes(previous.provider));
      const model = resolveRoomModel(meta.memberConfigs[member]?.modelConfig, demo, env, retain ? previous : undefined);
      if (!demo && model.mode === 'global' && !model.error) {
        const preference = roomPreference(env);
        if (previous?.provider !== model.provider || previous.preference !== preference)
          globalEngines.set(member, { preference, provider: model.provider });
      }
      // A pending or failed login recheck suspends dispatch only. Preserve
      // the selected engine, saved settings, and already running approvals.
      if (!demo && model.provider === 'codex' && !model.error && env.codexAuthProblem)
        model.error = env.codexAuthProblem;
      if (!demo && !model.blockedSource && !model.error)
        model.error = env.dispatchIssue?.(model.provider, model.model, model.effort) ?? null;
      return availability(model);
    };
    const displayModel = (member: string, next = resolveModel(member)) => {
      const active = runs.get(member)?.selected;
      return active ? availability(active, next.drivers) : next;
    };
    const tier = (member: string) => member === 'main' ? meta.memberConfigs.main.permission ?? 'auto' : 'ask';
    const restricted = (selected: ReturnType<typeof resolveRoomModel> = resolveModel()) =>
      selected.readOnly || this.driverReadOnly(selected.provider) || projectReadOnly() || guard.roomRoot.invalidated.aborted;
    // Approval replies belong to a running process. Never resolve the next
    // dispatch's preference or filter its executable through the launch menu.
    const originalProgram = (selected: MemberRun['selected']) => {
      const env = this.environment();
      return env.installed.includes(selected.provider) && env.programId?.(selected.provider) === selected.programId;
    };
    const modelCurrent = (selected: MemberRun['selected'], member: string) => {
      const next = resolveModel(member);
      if (next.provider === selected.provider) {
        requireRoomModel(next, demo);
        if (selected.contextId !== next.contextId) throw Error('授权环境已变化，请核对后重新发送');
      }
      return !next.error && selected.provider === next.provider && selected.programId === next.programId &&
        selected.model === next.model && selected.effort === next.effort && selected.network === next.network;
    };
    const currentModel = (member = 'main') => {
      if (switching === member) throw Error('正在切换模型');
      const active = runs.get(member);
      if (active && !modelCurrent(active.selected, member)) throw Error('全局默认已变化，请等待当前回复结束后重试');
      const model = active?.selected ?? resolveModel(member);
      requireRoomModel(model, demo);
      return model;
    };
    const roomLock = () => demo ? '演示房仅允许 Codex 离线只读' :
      detached || guard.roomRoot.invalidated.aborted ? '项目目录已失效，请重新绑定' :
      unavailable ? '主产物不可用，当前只能只读讨论' :
      host.isHistorical?.(surface) || host.isHistorical?.(id) ? '历史快照只读，请切回最新版本' :
      projectReadOnly() ? '当前项目只读' : '';
    const resolveMemberConfig = (member: string) => {
      const run = runs.get(member);
      const next = resolveModel(member);
      const model = displayModel(member, next);
      const permission = tier(member);
      const readOnlyReason = member !== 'main' ? '只读参谋（暂不可写）' : model.blockedSource ? model.error! : roomLock() ||
        (model.provider === 'opencode' ? 'OpenCode 仅支持只读讨论' :
          this.driverReadOnly(model.provider) ? '引擎设置限制为只读' :
          run?.readOnly ? '本回合仅允许只读讨论' : '');
      const requested = roomPermission(model.provider, member, permission, !!readOnlyReason);
      const saved = meta.threads[member]?.execution;
      const execution = run?.job.status === 'running'
        ? (run.sessionId && this.agents.roomExecution?.(run.sessionId)) || {
            permission: { permissionMode: 'ask', readOnly: requested.readOnly }, network: false, confirmed: false,
          }
        : saved?.selection === executionKey(model, requested) ? saved : undefined;
      const effectivePermission = requested.readOnly ? requested : execution?.permission ?? requested;
      return { model, permission, effectivePermission, readOnly: effectivePermission.readOnly, readOnlyReason,
        dispatchBlock: next.error ?? undefined,
        effectiveNetwork: !effectivePermission.readOnly && (execution?.network ?? model.network),
        permissionConfirmed: execution?.confirmed };
    };
    const approvals = () => {
      const run = runs.get('main');
      return run && !run.readOnly && !run.controller.signal.aborted && !restricted(run.selected) &&
        run.job.status === 'running' && run.sessionId ? this.agents.roomApprovals?.(run.sessionId) : undefined;
    };
    // A restarted process cannot prove the previous gesture or delivery. Never replay on startup.
    let recovered = false;
    for (const { job } of rows) if (job?.followUp && !job.followUp.draft) {
      job.queued = false;
      job.followUp.draft = true;
      recovered = true;
    }
    for (const row of rows)
      if (row.job?.status === 'running') {
        row.job.status = 'canceled';
        // A crash can leave an acknowledged ID newer than saved metadata.
        if (meta.threads[row.job.member]?.codexTurnKeys) delete meta.threads[row.job.member];
        row.text = '上轮已中断';
      }
    if (recovered) {
      await history.save(rows);
      if (!opening()) return;
    }
    const versions = async (target = surface) => {
      const d = host.descriptor(target);
      if (!d.capabilities.snapshotSwitchable || d.buildPreview || detached || unavailable)
        return { working: d.snapshotId, history: [] };
      const { snapshots } = await host.versions(root, target, true);
      // Historical descriptors point at the archive, never at the live preview.
      const working = d.kind === 'terminal-cli' ? 'working'
        : host.isHistorical?.(target) && d.snapshotId !== 'working'
          ? await host.workspaceBinding.snapshots.workingVersion(root)
          : d.snapshotId;
      const history = snapshots.map(v => ({
        key: String(v.snapshotId), label: String(v.label), pinned: 'pinned' in v && !!v.pinned,
        createdAt: 'createdAt' in v && typeof v.createdAt === 'number' ? v.createdAt : undefined,
      }));
      return {
        working,
        history: roomVersionHistory(history, working, host.isHistorical?.(target) ? d.snapshotId : undefined),
      };
    };
    let list = await versions();
    if (!opening()) return;
    await guard();
    if (!opening() || this.openRooms.has(roomKey)) return;
    let visible = true,
      selecting = false;
    let audioEpoch = 0;
    let captureId: string | undefined;
    let focusEpoch = 0;
    let generation = 0,
      chosen: string | undefined;
    let pendingRefresh: (() => Promise<void>) | undefined;
    let previewTimer: NodeJS.Timeout | undefined;
    let refreshing = false;
    let changingVersion = false;
    let resumeQueue = () => {};
    const resumePreview = () => {
      if (!visible || !foreground() || refreshing || changingVersion) return;
      if (!pendingRefresh || host.isHistorical?.(surface)) { resumeQueue(); return; }
      const resume = pendingRefresh;
      pendingRefresh = undefined;
      refreshing = true;
      void track(resume().finally(() => {
        refreshing = false;
        // The original floating host still needs its completion notification on deactivation.
        if (live() || (!address && !disposed && !deleting)) render(false);
        if (!pendingRefresh) resumeQueue();
      }));
    };
    let popover: number | undefined;
    const resetPopover = () => {
      if (popover === undefined) return;
      const closed = popover;
      popover = undefined;
      if (!wc.isDestroyed()) wc.send('room:state', { versionClosed: closed });
    };
    const closePopover = () => {
      if (popover === undefined) return;
      resetPopover();
      dock.collapse?.();
    };
    const dock = host.layers.registerFloatingOverlay('room-' + id, {
      onCollapse: resetPopover,
      onReflow: placement => {
        if (popover !== undefined && !wc.isDestroyed())
          wc.send('room:state', { versionPlacement: { id: popover, ...placement } });
      },
      instanceId: id,
      file: join(dir, 'dock.html'),
      preload: join(dir, 'bridge.cjs'),
      capture: ['native-window', 'mobile-simulator'].includes(descriptor().kind),
      centered: centered(),
      width: 350,
      height: 182,
      minWidth: 290,
      suppressed: sidebar || centered(),
      visibility: (next) => {
        if (visible && !next) {
          closePopover();
          if (!sidebar) generation++;
          cancel();
          silence();
          render(false);
        }
        visible = next;
        if (visible && pendingRefresh) resumePreview();
        else if (visible) resumeQueue();
      },
      onHide: () => {
        closePopover();
        if (!sidebar) generation++;
        cancel();
        silence();
        render(false);
      },
    });
    const wc = dock.view.webContents;
    const live = () => !disposed && !deleting && !wc.isDestroyed() && valid();
    let engineError: RoomEngineError | undefined;
    let dirtyDelivery: string | undefined;
    let target = 'main',
      mini = false,
      chat = sidebar || centered(),
      error = '',
      engine =
        meta.engine === 'cloud' && !demo
          ? 'cloud'
          : meta.engine === 'local' && (this.windowsModel || process.platform === 'darwin')
            ? 'local'
            : 'text',
      speak = process.platform === 'darwin' && meta.speak,
      transcript = '',
      ending = false;
    const dictation = () => !!this.windowsModel && engine === 'local';
    const persist = ({ resetThreads = false } = {}) => {
      Object.assign(meta, {
        engine,
        speak,
        associate: detached ? meta.associate : associate,
        guests: members.slice(defaultMembers.length),
      });
      return history.persist(resetThreads ? { ...meta, threads: {} } : meta);
    };
    let voice: ReturnType<typeof openVoice> | undefined, speaker: ChildProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined, drag: { x: number; y: number } | undefined;
    const active = () => host.evidenceService.getActivePacket(surface);
    const savedSelection = (job: Job) => {
      const packet = rows.find((row) => row.id === job.requestId)?.packet;
      return packet?.selection.type === 'dom-area' ? packet : undefined;
    };
    // A web crop is immutable once sent. Live terminal frames and other
    // surfaces continue to use their original active-token guards.
    const validateRequest = (p: NonNullable<Message['packet']>) =>
      p.selection.type === 'dom-area'
        ? host.probeBridge(surface).validateSnapshot(p)
        : host.validatePacket(surface, p.token);
    const post = (s: unknown) => {
      if (wc.isDestroyed() || !foreground()) return;
      const packet = s as { audio?: string; level?: number };
      if (!chat || (!packet.audio && packet.level === undefined) || packet.audio === 'stop')
        wc.send('room:state', s);
      if (chat || (!packet.audio && packet.level === undefined) || packet.audio === 'stop')
        host.roomState?.(id, s);
    };
    const fileNotices = new WeakMap<typeof initial, string>();
    const thumbnails = new WeakMap<object, string>();
    const thumbnail = (row: Message) => {
      const image = row.packet?.screenshot;
      if (!image) return;
      const known = thumbnails.get(image);
      if (known) return known;
      if (!storedCrop(row.packet)) return;
      const url = host.roomThumbnail(image);
      if (!url) return;
      thumbnails.set(image, url);
      return url;
    };
    let lastToken: string | undefined;
    const render = (resize = true) => {
      if (wc.isDestroyed()) return;
      const p = active(),
        last = rows.at(-1);
      let d;
      try {
        d = descriptor();
      } catch {
        return;
      }
      if (resize) {
        dock.suppress?.(!foreground() || centered() || chat || selecting);
        dock.resize(mini ? 62 : 350, mini ? 58 : p ? 230 : 182);
      }
      const historical = !!host.isHistorical?.(surface);
      const working = historical ? list.working : d.snapshotId;
      const changed = lastToken !== p?.token;
      lastToken = p?.token;
      const issue = host.evidenceService.getError?.(surface) || error || fileNotices.get(d) ||
        (dirtyDelivery ? '主目录有未提交的修改，请先在「变更」中审阅并提交或另行保存，再重试合入。' : '');
      const saved = new Set(rows.filter((r) => r.packet?.selection.type === 'dom-area').map((r) => r.id));
      const model = displayModel('main');
      post({
        model,
        roomLock: roomLock(),
        locked: model.drivers.filter(d => this.driverReadOnly(d.id)).map(d => d.id),
        memberConfigs: Object.fromEntries(members.map(m => [m.id, resolveMemberConfig(m.id)])),
        approvals: approvals() ?? null,
        choosePrimary,
        coordination: binding && { ...binding.state(), plan, runMode: runMode() },
        detached: !!detached,
        readOnly:
          restricted() || !!reviews.size || [...runs.values()].some((r) => r.readOnly),
        demo,
        associate,
        usage: Object.entries(meta.threads)
          .map(([id, t]) =>
            [
              members.find((m) => m.id === id)?.name,
              Math.round((t.usage ?? 0) * 100) + '%',
              '输入 ' + t.input,
              '输出 ' + t.output,
              '缓存 ' + t.cached,
            ].join(' '),
          )
          .join(' · '),
        unknown: gate.needsReview(root),
        centered: centered(),
        project: root,
        chat,
        engine,
        speak,
        rows: rows.map((r) => ({
          id: r.id,
          name: r.name,
          text: r.text,
          label: r.packet?.artifact?.entry && r.packet.label && !r.packet.label.includes(r.packet.artifact.entry) ? r.packet.artifact.entry + ' · ' + r.packet.label : r.packet?.buildPreview ? r.packet.buildPreview + ' · ' + r.packet.label : r.packet?.label,
          image: !!r.packet?.screenshot,
          thumbnail: thumbnail(r),
          web: r.packet?.selection.type === 'dom-area',
          currentSelection: !!p && r.packet?.token === p.token,
          savedSelection: !!r.job && saved.has(r.job.requestId),
          external: r.packet && ['native-window', 'mobile-simulator'].includes(r.packet.artifact.kind),
          snapshot: r.packet?.snapshotId ?? r.origin?.snapshotId,
          created: r.created,
          member: r.member,
          files: r.files,
          job: r.job,
        })),
        selection:
          changed || chat
            ? p
              ? {
                  label: p.artifact?.entry && p.label && !p.label.includes(p.artifact.entry) ? p.artifact.entry + ' · ' + p.label : p.buildPreview ? p.buildPreview + ' · ' + p.label : p.label,
                  image: p.screenshot?.dataUrl,
                }
              : null
            : undefined,
        dock: {
          mini,
          enabled: engine !== 'text' && (!dictation() || !!voice || this.windowsModel?.status().phase === 'ready'),
          dictation: dictation(),
          recording: !!voice,
          ending,
          transcript,
          ready: d.capabilities.selectable !== false,
          busy: busy(),
          target: members.find((m) => m.id === chosen)?.name,
          centered: centered(),
          fixed: !d.capabilities.snapshotSwitchable || !!detached || unavailable || demo || centered(),
          versionBusy: changingVersion || refreshing || !!switching || confirming,
          historical,
          terminal: d.kind === 'terminal-cli',
          working,
          version: d.snapshotId,
          buildPreview: d.buildPreview,
          versionPageSize: FIRST_PAGE_HISTORY_COUNT,
          versions: d.buildPreview ? [] : list.history,
        },
        reply: {
          error: issue,
          engineIssue: issue === engineError?.message ? engineError?.issue : undefined,
          target: chosen ?? '',
          speaking: !!speaker,
          members: members.map((m) => ({ ...m, working: runs.has(m.id) })),
          last: last && { ...last, packet: undefined, role: '讨论' },
        },
      });
    };
    const silence = () => {
      speaker?.kill();
      speaker = undefined;
    };
    const cancel = () => {
      audioEpoch++;
      captureId = undefined;
      clearTimeout(timer);
      this.audio.delete(id);
      voice?.cancel();
      voice = undefined;
      ending = false;
      transcript = '';
      post({ audio: 'stop' });
    };
    const microphoneFailed = async (code: keyof typeof microphoneErrors) => {
      console.warn('[room:microphone]', chat ? 'sidebar' : 'dock', code);
      if (transcript) post({ draft: transcript });
      cancel();
      if (!this.windowsModel) engine = 'text';
      chat = true;
      engineError = undefined;
      error = this.windowsModel && code === 'denied'
        ? '请在 Windows 设置 → 隐私和安全性 → 麦克风，允许桌面应用访问麦克风后重试，或使用文字。'
        : microphoneErrors[code];
      post({ open: true, microphoneError: error });
      render();
      await persist();
    };
    const authorizeMicrophone = async (epoch: number) => {
      // On Windows Chromium requests access only after the person clicks Record.
      if (this.windowsModel || process.platform === 'win32') return live() && foreground() && epoch === audioEpoch;
      let granted = false;
      try {
        granted = await this.microphone();
      } catch { /* OS permission checks and opening Settings can fail. */ }
      if (!live() || epoch !== audioEpoch) return false;
      if (!granted) await microphoneFailed('system');
      return granted;
    };
    const stop = () => {
      pendingRefresh = undefined;
      generation++;
      cancel();
      silence();
      for (const r of runs.values()) {
        if (!disposed) {
          r.job.followUp = undefined;
          r.job.queued = false;
        }
        r.controller.abort();
      }
      for (const c of reviews.values()) c.abort();
    };
    const promote = async (check: () => boolean) => host.promote(id, check, address && (async target => {
      if (unavailable || !check() || !foreground()) return false;
      const { projects } = await this.directory!.command({ op: 'list' });
      const p = projects.find(p => p.id === address.workstreamId);
      if (!p || p.rooms.some(r => r.primary?.kind === target.kind && r.primary.entry === target.entry)) {
        choosePrimary = {kind: target.kind, entry: target.entry};
        render(false);
        return false;
      }
      await this.directory!.select(address, target, () => foreground() && check());
      return true;
    }));
    const refreshCompanions=async(version:string,current:()=>boolean)=>{
      // Refresh already-open companion files from this receipt, even when
      // their own bytes did not change: the project snapshot also advanced.
      for(const sibling of openFiles) {
        if(sibling===surface || !host.ownsRoom(sibling) || host.isHistorical?.(sibling))continue;
        const d=host.descriptor(sibling);
        if(d.workspaceRoot===root && d.capabilities.snapshotSwitchable && d.kind!=='terminal-cli' &&
           d.snapshotId!==version && !host.evidenceService.getActivePacket(sibling)) {
          if(!current())return;
          await host.workspaceBinding.switchVersion(sibling,'working');
        }
      }
    };
    const refreshExecution = async (
      version: string,
      epoch: number,
      original: ReturnType<typeof descriptor>,
      sent?: Message['packet'],
    ) => {
      let expected = original;
      let target = roomTarget(original);
      let promoted = false;
      const validate = (mounting = false) => {
        if (!live() || this.openRooms.get(roomKey) !== dispose) throw Error('项目或讨论室已切换');
        if (this.readOnly(host, surface) || host.isHistorical?.(surface)) throw Error('当前产物为只读或历史预览');
        if (descriptor() !== expected || expected.workspaceRoot !== root || roomTarget(expected) !== target)
          throw Error('原产物已切换，请重新打开预览');
        const mountingDock = !sidebar && promoted && generation === epoch + 1;
        if (!sidebar && !dock.view.getVisible() && !(mounting && mountingDock)) throw Error('讨论室已隐藏');
        if (epoch !== generation && !mountingDock) throw Error('讨论室代次已变化');
      };
      const verify = async () => {
        validate();
        const snapshots = host.workspaceBinding.snapshots;
        if (snapshots.matchesWorking && !(await snapshots.matchesWorking(root, version)))
          throw Error('工作区与本次执行版本不一致，请核查');
        validate();
      };
      await verify();
      if (sidebar && ((!visible && surface === id) || !foreground())) return;
      if (centered()) {
        const result = await promote(
          () =>
            live() &&
            descriptor() === original &&
            (sidebar || dock.view.getVisible()) &&
            epoch === generation,
        );
        if (!result || descriptor() !== result) throw Error('尚无可晋升的产物或晋升目标已变化');
        expected = result;
        target = roomTarget(result);
        // Mounting the first surface temporarily hides its centered overlay once.
        promoted = true;
        if (binding) control?.promoted(binding.id, address?.roomId);
        chat = true;
        post({ open: true });
        dock.corner?.();
        validate(true);
      } else {
        if (!expected.capabilities.snapshotSwitchable || expected.kind === 'terminal-cli')
          throw Error('此产物不支持刷新切版');
        // A same-version remount would discard the current preview and a newer selection.
        const next = active();
        const unchanged = expected.snapshotId !== 'working' && expected.snapshotId === version &&
          (expected.renderHost !== 'web-contents-view' || expected.kind.startsWith('office-') ||
          (expected.kind === 'web-static' && (selecting || next?.selection.type === 'dom-area')));
        const crop = next ?? sent;
        const verifiedBuild = expected.buildPreview && crop && await validateRequest(crop);
        validate();
        if (!unchanged && !verifiedBuild) {
          const receipt = (await host.workspaceBinding.switchVersion(surface, 'working')) as
            | { instanceId: string; descriptor: typeof expected }
            | undefined;
          if (receipt && (receipt.instanceId !== surface || receipt.descriptor !== descriptor()))
            throw Error('刷新回执与当前产物不符');
          expected = receipt?.descriptor ?? expected;
        }
      }
      if (expected.snapshotId !== 'working' && expected.snapshotId !== version)
        throw Error(
          promoted ? '首产物挂载版本与本次执行版本不一致，请核查工作区' : '刷新回执版本与执行版本不符',
        );
      await refreshCompanions(version,()=>{validate();return true;});
      list = await versions();
      await verify();
      return expected;
    };
    const off = host.evidenceService.onSelectionChange((instance) => {
      if (instance === surface) render();
    });
    const refreshModel = () => {
      if (!disposed && valid()) {
        const writer = runs.get('main');
        if (writer?.sessionId && !writer.readOnly && restricted(writer.selected)) {
          // A revoked prompt cannot be answered and must not leave the watchdog suspended.
          // Preserve the normal downgrade of a queued follow-up when no prompt is pending.
          const pending = this.agents.roomApprovals?.(writer.sessionId);
          if (pending?.pending.length || pending?.denial?.approvable) writer.controller.abort();
        }
        binding?.update();
        render(false);
      }
    };
    let fileTimer:NodeJS.Timeout|undefined;
    const openFiles=new Set([id]);
    let unregisterPreview: (() => void) | undefined;
    const shutdown = () => {
      if (disposed) return;
      disposed = true;
      binding?.release();
      unregisterPreview?.();
      this.managed.delete(id);
      if (this.focused === id) this.focused = undefined;
      clearTimeout(previewTimer);
      clearInterval(fileTimer);
      for(const ref of openFiles)if(this.referenceOwners.get(ref)===id)this.referenceOwners.delete(ref);
      this.modelListeners.delete(refreshModel);
      this.voiceRooms.delete(id);
      if (this.openings.get(roomKey) === token) this.openings.delete(roomKey);
      stop();
      this.actions.delete(id);
      this.shutdown(pool, [...inFlight]);
    };
    const dispose = () => {
      off();
      shutdown();
      if (this.openRooms.get(roomKey) === dispose) this.openRooms.delete(roomKey);
      dock.dispose();
    };
    this.openRooms.set(roomKey, dispose);
    host.roomVisibility?.(id, true);
    wc.once('destroyed', () => {
      if (this.openRooms.get(roomKey) !== dispose && this.actions.has(id)) return;
      this.actions.delete(id);
      this.cropSenders.delete(id);
      host.roomVisibility?.(id, false);
      off();
      shutdown();
      if (this.openRooms.get(roomKey) === dispose) this.openRooms.delete(roomKey);
    });
    // A file origin alone cannot identify the isolated dock document.
    const dockRecording = (
      sender: Electron.WebContents | null,
      details: Electron.PermissionRequest | Electron.PermissionCheckHandlerHandlerDetails,
    ) =>
      sender === wc && !chat && !!voice && !!captureId && live() && dock.view.getVisible() &&
      details.isMainFrame && details.requestingUrl === dockUrl && wc.getURL() === dockUrl;
    wc.session.setPermissionRequestHandler((sender, permission, cb, details) =>
      cb(
        permission === 'media' &&
          dockRecording(sender, details) &&
          'mediaTypes' in details &&
          details.securityOrigin === 'file:///' &&
          details.mediaTypes?.length === 1 &&
          details.mediaTypes[0] === 'audio',
      ),
    );
    wc.session.setPermissionCheckHandler(
      (sender, permission, origin, details) =>
        permission === 'media' && details.mediaType === 'audio' && dockRecording(sender, details) &&
        origin === 'file:///' && (details.securityOrigin === undefined || details.securityOrigin === origin) &&
        (details.embeddingOrigin === undefined || details.embeddingOrigin === origin),
    );
    const replay = (safe: string) => {
      if (process.platform !== 'darwin') throw Error('Windows 系统播报暂不可用，已保留文字');
      silence();
      const failed = () => {
        silence();
        error = '本次系统播报失败，已保留文字';
        render();
      };
      try {
        const proc = (speaker = spawn('/usr/bin/say', ['-v', 'Tingting'], {
          stdio: ['pipe', 'ignore', 'ignore'],
        }));
        proc.once('error', () => { if (speaker === proc) failed(); });
        proc.once('close', (code) => {
          if (speaker !== proc) return;
          speaker = undefined;
          if (code !== 0) failed();
          else render();
        });
        proc.stdin.on('error', () => { if (speaker === proc) failed(); });
        proc.stdin.end(speechText(safe));
      } catch {
        failed();
      }
    };
    let confirming = false;
    const confirm = async (message: string, detail: string, button: string) => {
      if (confirming) throw Error('请先完成当前确认');
      confirming = true;
      const before = descriptor(),
        packet = active()?.token,
        prior = associate;
      host.roomState?.(id, { confirming: true });
      try {
        if (!(await this.confirm(message, detail, button))) throw Error('已取消');
        await guard();
        if (
          wc.isDestroyed() ||
          disposed ||
          !foreground() ||
          !valid() ||
          activation !== this.activation() ||
          descriptor() !== before ||
          packet !== active()?.token ||
          prior !== associate ||
          (packet && !(await host.validatePacket(surface, packet)))
        )
          throw Error('现场已变化，请重新确认');
      } finally {
        confirming = false;
        host.roomState?.(id, { confirming: false });
      }
    };
    const stopMember = async (member: string, job?: string) => {
      const r = runs.get(member);
      if (!r || (job && r.job.id !== job)) throw Error('该成员没有进行中的回合');
      if (r.job.followUp) await confirm('停止成员并取消排队？', r.job.followUp.text, '停止');
      if (runs.get(member) !== r) throw Error('成员任务已变化，请改派或取消');
      r.job.followUp = undefined;
      r.job.queued = false;
      r.controller.abort();
      render();
    };
    const track = <T>(task: Promise<T>) => {
      inFlight.add(task);
      void task.then(
        () => inFlight.delete(task),
        () => inFlight.delete(task),
      );
      return task;
    };
    const ask = async (
      text: string,
      expectedCrop?: string,
      materials: Material[] = [],
      explicit?: Assignment[],
      source?: string,
      fallback?: Message['packet'],
      pending?: { id: string; valid: () => boolean; accepted: () => void },
    ): Promise<void> => {
      if (!ready || !foreground() || disposed || deleting || confirming || !valid()) throw Error('讨论室暂不可发送');
      const roster = Object.fromEntries(members.map((m) => [m.id, m]));
      const selected = /[@＠]/.test(text) ? undefined : chosen;
      const destinations = explicit
        ? explicit.map((a) => ({ member: members.find((m) => m.id === a.member)!, question: a.question }))
        : route(roster, text, selected);
      if (
        !destinations.length ||
        destinations.some((d) => !d.member || !d.question.trim() || d.question.length > 1200) ||
        new Set(destinations.map((d) => d.member.id)).size !== destinations.length
      )
        throw Error('分工无效');
      if (
        destinations[0].question === text &&
        !selected &&
        /^(?:请让|让|麻烦)[一-龥]{2,4}(?:帮我|请你|检查|分析|评审)/.test(text)
      )
        throw Error('点名不明确，请点头像选择成员');
      if (destinations.some((d) => isStop(d.question))) {
        if (destinations.length !== 1 || explicit) throw Error('请单独停止一位成员');
        if (isStop(text) && !runs.size) return;
        return stopMember(destinations[0].member.id);
      }
      // Capture before asynchronous artifact checks. A recheck during
      // validation must not retarget the original draft to a new account.
      const contexts = destinations.map(({ member }) => {
        const model = resolveModel(member.id);
        requireRoomModel(model, demo);
        return modelKey(member.id);
      });
      const current = descriptor();
      const selection = active();
      const epoch = generation;
      const office = current.kind.startsWith('office-');
      // Check even without a prior packet: an unfinished selection must not
      // silently turn a question into a text-only request.
      const officeGuard = office ? host.documents.officeGuard(surface, selection?.token) : undefined;
      if (office && !officeGuard) throw Error('选区尚未就绪，请完成选取后重新发送');
      const currentGesture = () => {
        if (officeGuard) return officeGuard.valid() ? officeGuard.gesture : undefined;
        if (selection?.selection?.type === 'dom-area') return host.probeBridge(surface).selectionGesture;
      };
      let gesture = currentGesture();
      const packet = selection ?? fallback;
      await guard();
      if (officeGuard && !officeGuard.valid()) throw Error('选区已变化，请确认后重新发送');
      if (expectedCrop && expectedCrop !== packet?.token) throw Error('裁片已变化');
      if (packet && !(await (selection ? host.validatePacket(surface, packet.token) : validateRequest(packet))))
        throw Error('选区已失效，请检查产物和版本或重新圈选');
      const main = destinations.some((d) => d.member.id === 'main');
      if (packet?.selection.type === 'dom-area' && main && !restricted() && current.snapshotId !== 'working' &&
          !(await host.workspaceBinding.snapshots.matchesWorking(root, current.snapshotId)))
        throw Error('历史版本只读，请切回工作区最新或点名协作者');
      if (current !== descriptor() || selection?.token !== active()?.token || disposed || deleting || !foreground() || !valid())
        throw Error('现场已变化');
      for (const d of destinations) {
        const model = resolveModel(d.member.id);
        requireRoomModel(model, demo);
      }
      if (destinations.some((d) => runs.has(d.member.id))) throw Error('成员正在处理，请在卡片中补充或排队');
      // A separate room can still ask an independent, read-only question.
      // runJob captures the same ceiling synchronously before its first await.
      const independent = address && binding && !control!.mayClaim(binding.id, address.roomId);
      if (main && gate.blocked(root) && (!independent || gate.needsReview(root)))
        throw Error('上轮结果未知，请核对文件并确认');
      for (const [i, d] of destinations.entries()) {
        currentModel(d.member.id);
        if (modelKey(d.member.id) !== contexts[i]) throw Error('授权环境已变化，请核对后重新发送');
      }
      if (pending && !pending.valid()) throw Error('排队条件已变化，请核对后重新发送');
      silence();
      chosen = undefined;
      target = 'main';
      const request: Message = {
        id: pending?.id ?? randomUUID(),
        created: Date.now(),
        name: '我',
        text,
        files: materials.map(({ name, ext }) => ({ name, ext })),
        origin: {
          artifactId: current.artifactId,
          entry: current.entry,
          kind: current.kind,
          snapshotId: packet?.snapshotId ?? current.snapshotId,
        },
        packet: packet && !associate ? { ...packet, excerpts: [] } : (packet ?? undefined),
      };
      const prior = rows.slice(-8);
      rows.push(request);
      // All recipients of this request share one receipt. Even if the first
      // acceptance finds a newer gesture, later replies must leave it alone.
      let consumedOffice: (() => boolean) | undefined;
      const accepted = () => {
        pending?.accepted();
        const original = gesture;
        gesture = undefined;
        if (
          original === undefined || !selection || !live() || generation !== epoch || this.openRooms.get(roomKey) !== dispose ||
          descriptor() !== current || current.workspaceRoot !== root || current.snapshotId !== selection.snapshotId ||
          roomTarget(current) !== roomTarget(selection.artifact) || active()?.token !== selection.token ||
          currentGesture() !== original
        ) return;
        void host.roomProbe(surface, 'clear', '');
        if (office) consumedOffice = host.documents.officeGuard(surface)?.valid;
      };
      // A slower recipient of this same, already validated snapshot can still
      // dispatch after the first acceptance clears the composer.
      const consumed = () => consumedOffice !== undefined && live() && generation === epoch &&
        !active() && consumedOffice();
      const officeReady = officeGuard && (() => officeGuard.valid() || consumed());
      const tasks = destinations.map(({ member, question }) => {
        const job: Job = {
          id: randomUUID(),
          member: member.id,
          requestId: request.id,
          question,
          status: 'running',
          source,
          progress: '准备中',
        };
        const response: Message = {
          id: job.id,
          created: Date.now(),
          name: member.name,
          member: member.id,
          text: '',
          job,
          origin: request.origin,
        };
        rows.push(response);
        return track(runJob(member, job, request, response, prior, current, materials, { accepted, consumed, officeReady, beforeDelivery: pending?.valid }));
      });
      trimHistory(rows);
      render();
      const results = await Promise.allSettled(tasks);
      const failed = results.find((r) => r.status === 'rejected');
      if (
        failed?.status === 'rejected' &&
        results.every((r) => r.status === 'rejected') &&
        !rows.some((row) => row.job?.requestId === request.id && row.job.status === 'canceled')
      )
        throw failed.reason;
    };
    const runJob = async (
      role: Member,
      job: Job,
      request: Message,
      response: Message,
      prior: Message[],
      current: ReturnType<typeof descriptor>,
      materials: Material[],
      { accepted, consumed, officeReady, dispatch, beforeDelivery }: {
        beforeDelivery?: () => boolean;
        accepted?: () => void;
        consumed?: () => boolean;
        officeReady?: () => boolean;
        dispatch?: { plan?: RoomPlan; delivery?: (res: TurnDelivery) => void };
      },
    ) => {
      const epoch = generation,
        spokenEpoch = audioEpoch;
      const selected = currentModel(role.id);
      const requestedTier = tier(role.id);
      const initialMode = runMode();
      const ceiling = role.id !== 'main' || restricted(selected) ||
        (!!address && !!binding && !control!.mayClaim(binding.id, address.roomId));
      const coordinator = !ceiling && binding ? binding.id : undefined;
      if (dispatch && !coordinator) throw Error('讨论室编排权限已失效');
      let automatic: RoomPlan | undefined;
      const readOnly = () => ceiling || restricted(selected);
      const controller = new AbortController();
      let finishWriter: ReturnType<RoomWriterGate['begin']> | undefined;
      let unpinWord: (() => void) | undefined;
      const recoverQueue = () => {
        if (!job.followUp || disposed || deleting) return;
        job.followUp.draft = true;
        job.queued = false;
      };
      const deadline = new RoomWatch(() => {
        if (runs.get(role.id) !== run) return;
        if (role.id === 'main' && !ceiling && !dispatch) {
          unknown();
          this.agents.fenceWriterUntilExit?.(run.sessionId);
        }
        error = '回合超时，正在终止旧进程，请核对文件。';
        recoverQueue();
        controller.abort();
        render();
      });
      const run: MemberRun = { job, selected, readOnly: ceiling || !!dispatch, controller, watch: deadline, sessionId: '' };
      runs.set(role.id, run);
      deadline.renew();
      const stream = roomStream(job, response, (stream) => {
        if (!disposed && !deleting && runs.get(role.id) === run) post({ stream });
      });
      let approvalKey = '';
      const syncApprovals = () => {
        if (role.id !== 'main' || disposed || runs.get(role.id) !== run) return;
        const current = approvals();
        const key = JSON.stringify([current?.pending.map(item => item.id), current?.denial?.id,
          run.sessionId && this.agents.roomExecution?.(run.sessionId)]);
        if (key === approvalKey) return;
        approvalKey = key;
        deadline.waiting(!!current?.pending.length || !!current?.denial?.approvable);
        render(false);
      };
      const offSession = this.agents.onSessionsChanged?.(syncApprovals);
      const unsubscribe = this.agents.onTimelineChange?.(({ timeline, item }) => {
        if (
          job.status !== 'running' ||
          controller.signal.aborted ||
          !run.sessionId ||
          timeline.getHeader().workerHandle !== run.sessionId ||
          !item ||
          runs.get(role.id) !== run
        )
          return;
        if (item.kind === 'approval') syncApprovals();
        deadline.renew();
        stream.push(item);
      });
      try {
        await guard();
        controller.signal.throwIfAborted();
        const p = request.packet;
        if (!dispatch && descriptor() !== current) throw Error('现场已变化');
        const sourceVersion =
          p && ['native-window', 'mobile-simulator'].includes(current.kind)
            ? p.snapshotId
            : current.snapshotId;
        if (current.capabilities.snapshotSwitchable && current.snapshotId !== p?.snapshotId && p)
          throw Error('请重新选择版本');
        if (
          role.id === 'main' && !dispatch &&
          !readOnly() &&
          sourceVersion !== 'working' &&
          (current.kind === 'terminal-cli' ||
            !(await host.workspaceBinding.snapshots.matchesWorking(root, sourceVersion)))
        )
          throw Error(p && current.kind.startsWith('office-') && fileNotices.has(current)
            ? '历史版本只读。请取消选区以加载最新版本，再重新圈选并发送，或点名协作者只读分析。'
            : '历史版本只读，请切回工作区最新或点名协作者');

        if (!ceiling) {
          if (readOnly()) throw Error('权限已变化，请重新发送');
          if (!dispatch) finishWriter = gate.begin(root);
          if (coordinator && !dispatch?.delivery) await control!.claim(coordinator, dispatch?.plan, address?.roomId);
          if (!dispatch) plan = undefined;
        }
        await history.save(rows);
        let recipient: string | undefined;
        const answer = await roomTurn(
          this.agents,
          cwd,
          role.id,
          [...prior, dispatch ? request : { ...request, text: job.question }],
          guard,
          controller.signal,
          this.writers,
          readOnly,
          async () =>
            dispatch ? !!binding?.state().enabled && !readOnly() :
            (!beforeDelivery || beforeDelivery()) && descriptor() === current &&
            (ceiling || !host.isHistorical?.(surface)) &&
            (!p || consumed?.() || (await validateRequest(p))) &&
            (role.id !== 'main' ||
              readOnly() ||
              sourceVersion === 'working' ||
              (await host.workspaceBinding.snapshots.matchesWorking(root, sourceVersion))) &&
            descriptor() === current && (!officeReady || officeReady()),
          p?.selection.type === 'terminal-range' && p.snapshotId === 'working'
            ? { instanceId: id, token: p.token }
            : undefined,
          () => valid() && runs.get(role.id) === run && tier(role.id) === requestedTier &&
            (dispatch ? !!binding?.state().enabled : descriptor() === current) &&
            (!beforeDelivery || beforeDelivery()) && (!officeReady || officeReady()),
          sourceVersion === 'working' ? undefined : sourceVersion,
          {
            demo,
            coordinator: coordinator ? { id: coordinator, dispatch: !!dispatch, system: !!dispatch } : undefined,
            delivery: dispatch?.delivery,
            history: priorRows => {
              // Called after the recipient process has passed its account check.
              recipient = ownerOf(selected);
              return recipient ? priorRows.filter(row => owners.get(row) === recipient) : [];
            },
            accepted: () => {
              if (recipient) {
                if (request.text === job.question) owners.set(request, recipient);
                owners.set(response, recipient);
                if (dispatch?.plan) batchOwner = recipient;
              }
              accepted?.();
            },
            model: selected,
            permission: requestedTier,
            modelCurrent: () => modelCurrent(selected, role.id),
            snapshot: (key, version) => {
              request.execution = { key, version };
            },
            unknown: () => {
              unknown();
              this.agents.fenceWriterUntilExit?.(run.sessionId);
              recoverQueue();
            },
            roster: members,
            materials,
            pool,
            scope: JSON.stringify([
              selected.programId, ...(selected.contextId ? [selected.contextId] : []),
              ...(address ? [address.workstreamId, address.roomId] : []),
              roomTarget(current),
              coordinator ? 'working' : sourceVersion,
              !!current.buildPreview,
              host.isHistorical?.(surface),
            ]),
            associate,
            started: (id) => {
              run.sessionId = id;
              syncApprovals();
              if (!ceiling && !dispatch && p?.selection.type === 'doc-page-rect' && p.selection.wordSource)
                unpinWord = control?.office?.pinWord(id, p.artifact.entry, p.selection.wordSource);
            },
          },
        );
        stream.flush();
        finishWriter?.();
        finishWriter = undefined;
        controller.signal.throwIfAborted();
        await guard();
        const proposal = coordinator && !dispatch ? readRoomPlan(answer) : undefined;
        if (proposal) {
          if (recipient) owners.set(proposal, recipient);
          // A candidate only owns its card. Only claim(approved) replaces the live batch.
          if (initialMode === 'auto' && runMode() === 'auto' && foreground()) automatic = proposal;
          else plan = proposal;
        }
        const reply = proposal ? { text: proposal.summary } : parseReply(answer);
        if (request.execution && current.kind === 'room-centered') request.origin = undefined;
        response.text = reply.text;
        response.execution = request.execution;
        response.origin = request.origin;
        job.status = 'completed';
        if (role.id === 'main' && reply.assignments) {
          const tasks = reply.assignments;
          if (
            tasks.length &&
            tasks.length <= 5 &&
            new Set(tasks.map((a) => a.member)).size === tasks.length &&
            tasks.every(
              (a) =>
                members.some((m) => m.id === a.member && m.id !== 'main') &&
                typeof a.question === 'string' &&
                a.question.trim() &&
                a.question.length <= 1200,
            )
          ) {
            job.assignments = tasks;
          }
        }
        await persist();
        await history.save(rows);
        if (
          p && p.selection.type !== 'dom-area' &&
          descriptor() === current &&
          active()?.token === p.token &&
          (await host.validatePacket(surface, p.token))
        )
          await host.roomProbe(surface, 'locate', role.name);
        // Keep the saved turn independent of temporary native-view masks. Only
        // the latest pending write can still describe the working tree.
        const execution = request.execution;
        const refresh = async () => {
          try {
            if (!live() || controller.signal.aborted) return;
            await guard();
            if (!live() || controller.signal.aborted || (sidebar && epoch !== generation)) return;
            if (sidebar && ((!visible && surface === id) || !foreground())) {
              pendingRefresh = refresh;
              return;
            }
            if (execution) {
              const receipt = await refreshExecution(execution.version, epoch, current, p);
              if (!receipt) {
                if (live() && epoch === generation) pendingRefresh = refresh;
                return;
              }
              if (descriptor() !== receipt) throw Error('刷新目标已变化');
              if (current.kind === 'room-centered')
                response.origin = request.origin = {
                  kind: receipt.kind,
                  entry: receipt.entry,
                  artifactId: receipt.artifactId,
                  snapshotId: execution.version,
                };
              controller.signal.throwIfAborted();
              execution.refreshed = true;
              await history.save(rows);
            } else if (descriptor() === current && !readOnly() && (sidebar || dock.view.getVisible())) {
              // A standalone voice turn can finish without a snapshot receipt.
              const same = current.snapshotId !== 'working' && current.renderHost !== 'web-contents-view' &&
                await host.workspaceBinding.snapshots.matchesWorking?.(root, current.snapshotId);
              if (!live() || descriptor() !== current || epoch !== generation) return;
              if (!same) await host.workspaceBinding.switchVersion(surface, 'working');
              list = await versions();
            }
          } catch (e) {
            console.warn('[room] preview refresh failed', e);
            recoverQueue();
            if (!disposed && !deleting && !controller.signal.aborted)
              error = '回复已保存，预览未能自动刷新，请重新打开预览或在版本菜单中加载工作区更新';
          }
        };
        if (
          !dispatch && !proposal && (execution ||
          (role.id === 'main' &&
            !readOnly() &&
            (sidebar || dock.view.getVisible()) &&
            current.capabilities.snapshotSwitchable &&
            current.kind !== 'terminal-cli' &&
            !centered()))
        ) {
          pendingRefresh = undefined;
          await refresh();
        }
        if (
          spokenEpoch === audioEpoch &&
          epoch === generation &&
          foreground() && (sidebar ? visible : dock.view.getVisible()) &&
          speak &&
          process.platform === 'darwin' &&
          !controller.signal.aborted
        ) {
          replay(reply.text);
        }
      } catch (e) {
        stream.flush();
        recoverQueue();
        job.status = controller.signal.aborted ? 'canceled' : 'failed';
        if (job.status === 'failed' && e instanceof RoomEngineError) job.engineIssue = e.issue;
        response.text = controller.signal.aborted ? '已停止' : actionError(e);
        if (e instanceof RoomReplyUnconfirmed && live()) await persist();
        if (e instanceof Error && e.message.includes('写后快照保存失败')) {
          rows.push({ id: randomUUID(), name: '系统', text: actionError(e) });
          await history.save(rows);
        }
        throw e;
      } finally {
        if (coordinator) control?.finish(coordinator, run.sessionId);
        unpinWord?.();
        finishWriter?.(this.agents.pendingWriter?.(run.sessionId));
        deadline.stop();
        unsubscribe?.();
        offSession?.();
        runs.delete(role.id);
        if (job.status !== 'completed') recoverQueue();
        job.progress = undefined;
        for (const step of job.activities ?? [])
          if (step.status === 'running') step.status = job.status === 'completed' ? 'completed' : 'failed';
        if (!deleting && !disposed) await history.save(rows);
        render();
        if (automatic && !job.followUp && live() && job.status === 'completed')
          await dispatchTurn(automatic);
        if (binding) control?.idle(binding.id);
        if (job.queued) resumeQueue();
      }
    };
    const draining = new Set<string>();
    const modelKey = (member: string) => {
      const model = resolveModel(member);
      return JSON.stringify([model.provider, model.programId, model.contextId, model.model, model.effort, tier(member), model.network]);
    };
    const deliver = async (job: Job, next: NonNullable<Job['followUp']>) => {
      const validRequest = () => live() && foreground() && job.followUp === next && job.queued === true &&
        !next.draft && next.epoch === generation && next.room === roomKey &&
        next.artifact === roomTarget(descriptor()) && next.version === descriptor().snapshotId &&
        next.packet === active()?.token && modelKey(job.member) === next.model &&
        (!next.readOnly || job.member !== 'main' || restricted() ||
          !!address && !!binding && !control!.mayClaim(binding.id, address.roomId));
      try {
        const role = members.find(m => m.id === job.member);
        currentModel(job.member);
        const sameVersion = next.version === 'working' || host.isHistorical?.(surface) ||
          !descriptor().capabilities.snapshotSwitchable ||
          (await host.workspaceBinding.snapshots.matchesWorking?.(root, next.version)) !== false;
        if (!foreground() || !live()) return;
        if (!role || !sameVersion || !validRequest()) throw Error('排队条件已变化，请核对后重新发送');
        await ask(next.text, next.packet, [], [{ member: role.id, question: next.text }],
          '排队 · ' + role.name, undefined, {
            id: next.id, valid: validRequest,
            accepted: () => {
              if (job.followUp !== next || !live()) return;
              job.followUp = undefined;
              job.queued = false;
              render(false);
              void track(history.save(rows)).catch(() => { error = '已发送，排队记录保存失败'; });
            },
          });
        if (job.followUp === next) throw Error('未收到投递确认，请核对后再发送');
      } catch (e) {
        // Acceptance consumes a queued entry. A disputed answer must leave
        // the original available for manual review, never enqueue it again.
        if (live() && e instanceof RoomReplyUnconfirmed && !job.followUp) job.followUp = next;
        if (!live() || job.followUp !== next) return;
        error = actionError(e);
        next.draft = true;
        job.queued = false;
        await history.save(rows);
      } finally {
        draining.delete(next.id);
        if (live()) render(false);
      }
    };
    resumeQueue = () => {
      if (!foreground() || !live() || refreshing || changingVersion || pendingRefresh || !visible || !ready) return;
      for (const { job } of rows) {
        const next = job?.followUp;
        if (!job || !job.queued || !next || next.draft || job.status !== 'completed' ||
            runs.has(job.member) || draining.has(next.id)) continue;
        draining.add(next.id);
        void track(deliver(job, next)).catch(() => { error = '排队草稿保存失败'; render(false); });
      }
    };
    this.cropSenders.set(id, async (token, role) => {
      const p = active();
      if (
        !p ||
        p.token !== token ||
        !storedCrop(p) ||
        !valid() ||
        !(sidebar ? visible : dock.view.getVisible())
      )
        throw Error('选区已失效，请重新圈选');
      if (!sidebar) {
        chat = true;
        mini = false;
        post({ open: true });
        render();
      }
      try {
        await ask('@' + role + ' 请只读分析这张选区图片', token);
      } finally {
        render();
      }
    });
    const dispatchTurn = async (approved?: RoomPlan, prompt?: string, delivery?: (res: TurnDelivery) => void) => {
      requireOwner(approved ? owners.get(approved) : batchOwner, currentModel());
      if (!live() || !binding?.state().enabled || runs.has('main') || switching === 'main' || changingVersion || gate.blocked(root))
        throw Error('请等待林夏空闲并恢复可写工作区。');
      const question = prompt ?? '宿主已批准以下编排计划，请按计划派工。' + JSON.stringify(approved);
      const request: Message = { id: randomUUID(), name: '系统', text: question };
      const job: Job = { id: randomUUID(), requestId: request.id, member: 'main', question: approved?.summary ?? '汇总任务进展',
        status: 'running', source: approved ? '执行计划' : '任务汇报', progress: '准备中' };
      const role = members.find(m => m.id === 'main')!;
      const response: Message = { id: job.id, created: Date.now(), name: role.name, member: role.id, text: '', job };
      const prior = rows.slice(-8);
      rows.push(response);
      const task = track(runJob(role, job, request, response, prior, descriptor(), [], { dispatch: { plan: approved, delivery } }));
      render(false);
      await task;
    };
    const wake = (prompt: string) => new Promise<TurnDelivery>(resolve => {
      // Acknowledge the queue when the driver accepts, not after a long generation.
      void dispatchTurn(undefined, prompt, resolve).catch(e => resolve({ status: 'not_accepted', reason: String(e) }));
    });
    // Re-read labels and pins after edits in the independent snapshots panel.
    let listRequest = 0;
    const updateVersions = async () => {
      const target = surface, before = descriptor(), request = ++listRequest;
      const updated = await versions(target);
      if (live() && request === listRequest && surface === target && descriptor() === before) list = updated;
    };
    const action = async (op: string, v: unknown) => {
      if (['reference', 'blur', 'dragStart', 'chat', 'setup', 'shrink', 'start', 'area'].includes(op)) closePopover();
      // A queued worklet event can arrive after cancel, a room switch or a retry.
      const packet = v as { captureId?: string; bytes?: unknown; code?: unknown } | undefined;
      if (op === 'pcm' || op === 'finish' || op === 'micError' || (op === 'cancel' && v !== undefined)) {
        if (!voice || !captureId || packet?.captureId !== captureId) return;
      }
      if (op === 'respondApproval' || op === 'approveAutoReviewDenial') {
        const input = v as { member: string; requestId: string; allow: boolean; reason?: string; denialId: string };
        const run = runs.get(input.member);
        const state = approvals();
        if (input.member !== 'main' || !run || !state || !foreground() || !live() || !guard.roomRoot.valid() ||
            run.controller.signal.aborted || state.permission.readOnly || !originalProgram(run.selected))
          throw Error('审批已失效，请核对当前回合');
        if (op === 'respondApproval') {
          if (!state.pending.some(item => item.kind === 'approval' && item.approvalId === input.requestId) ||
              !this.agents.respond(run.sessionId, input.requestId, input.allow, input.allow ? undefined : input.reason))
            throw Error('审批已过期或已处理');
        } else {
          if (tier('main') !== 'auto' || state.permission.permissionMode !== 'auto' ||
              !state.denial?.approvable || state.denial.id !== input.denialId)
            throw Error('代审拒绝已失效');
          const result = await this.agents.approveAutoReviewDenial(run.sessionId, input.denialId);
          if (!result.ok) throw Error(result.error);
        }
        return;
      }
      if (op === 'reference') {
        if (!address || !foreground() || !live() || !sidebar || detached || demo || unavailable || typeof v !== 'string')
          throw Error('当前室不可打开参考文件');
        if (v === surface) return;
        if (busy() || confirming || switching || voice || refreshing || changingVersion) throw Error('请等待本轮操作结束再切换文件');
        const next = host.descriptor(v);
        if (this.referenceOwners.has(v) && this.referenceOwners.get(v)!==id)throw Error('参考页签属于其他讨论室');
        if (!host.ownsRoom(v) || next.workspaceRoot !== root || (v !== id &&
            (this.managed.has(v) || !next.capabilities.snapshotSwitchable ||
             ['terminal-cli', 'room-centered', 'native-window', 'mobile-simulator'].includes(next.kind))))
          throw Error('只能查看当前项目文件');
        const epoch = ++generation;
        const nextList = await versions(v);
        if (!live() || !foreground() || generation !== epoch || busy() || host.descriptor(v) !== next)
          throw Error('预览已变化，请重新打开');
        if(v!==id) this.referenceOwners.set(v,id);
        surface = v;
        openFiles.add(v);
        list = nextList;
        lastToken = undefined;
        plan = undefined;
        binding?.update();
        render();
        return;
      }
      if (op === 'micError') {
        const failure = captureFailure.safeParse(packet?.code);
        if (failure.success) await microphoneFailed(failure.data);
        return;
      }
      if (
        (switching || changingVersion) &&
        !['side', 'blur', 'interrupt', 'cancel', 'fold', 'chat', 'shrink', 'expand'].includes(op)
      ) {
        throw Error(changingVersion ? '正在切换版本' : '正在切换模型');
      }
      if (op === 'approvePlan' || op === 'cancelPlan') {
        if (op === 'approvePlan') currentModel();
        if (!binding?.state().enabled || !plan || plan.id !== v || busy()) throw Error('计划已变化或林夏正忙。');
        const selected = plan;
        plan = undefined;
        if (op === 'approvePlan') await dispatchTurn(selected);
        render(false);
        return;
      }
      if (op === 'dismissQueued') {
        const job = rows.find(row => row.job?.followUp?.id === v)?.job;
        if (!job?.followUp?.draft) throw Error('排队请求已变化');
        const draft = job.followUp;
        job.followUp = undefined;
        try { await history.save(rows); }
        catch (e) { job.followUp = draft; throw e; }
        return;
      }
      if (op === 'choosePrimary') choosePrimary = undefined;
      if (op === 'resumeCoordination') {
        if (!binding || detached || restricted() || !guard.roomRoot.valid()) throw Error('请先重定位并切回可写工作区。');
        await control!.relocated(binding.id, root);
        binding.update();
        return;
      }
      if (op === 'runMode') {
        if (!binding?.state().enabled || (v !== 'confirm' && v !== 'auto')) throw Error('当前无法设置编排方式');
        if (address) await this.directory!.setRunMode(address, v, () => foreground() && !!binding?.state().enabled);
        else {
          await history.persist({ ...meta, runMode: v });
          meta.runMode = v;
        }
        return;
      }
      if (op === 'model') {
        if (demo) throw Error('演示房锁定 Codex 离线只读沙箱');
        const { member, ...patch } = memberUpdate.parse(v);
        if (!members.some(m => m.id === member)) throw Error('无效成员');
        if (switching || runs.has(member) || (member === 'dev' && reviews.size) || confirming)
          throw Error('请等待该成员回复结束后再切换模型');
        const next = { ...meta.memberConfigs[member], ...patch };
        const resolved = patch.modelConfig
          ? availability(resolveRoomModel(patch.modelConfig, false, this.roomEnvironment(undefined, undefined, cwd)))
          : resolveModel(member);
        if (resolved.blockedSource || next.modelConfig?.mode === 'custom') requireRoomModel(resolved);
        if (patch.permission && restricted(resolved)) throw Error('当前仅可只读讨论');
        switching = member;
        try {
          await pool.evict(member);
          if (!foreground() || !live() || runs.has(member)) throw Error('讨论室已切换');
          const previous = meta.memberConfigs[member], priorThread = meta.threads[member];
          meta.memberConfigs[member] = next;
          delete meta.threads[member];
          try { await persist(); }
          catch (error) {
            if (previous) meta.memberConfigs[member] = previous;
            else delete meta.memberConfigs[member];
            if (priorThread) meta.threads[member] = priorThread;
            throw error;
          }
          if (patch.modelConfig) globalEngines.delete(member);
          if (member === 'main') plan = undefined;
        } finally {
          switching = '';
          if (member === 'main') binding?.update();
        }
        render(false);
        return;
      }
      if (op === 'side') {
        const next = v as { side: string; selecting: boolean };
        if (next.side === 'chat' || next.selecting) closePopover();
        if (chat !== (next.side === 'chat') || selecting !== next.selecting) {
          cancel();
          silence();
          chat = next.side === 'chat';
          selecting = next.selecting;
        }
        render();
        if (!chat && !next.side && !selecting && !changingVersion) await updateVersions();
        return;
      }
      if (op === 'blur') {
        if (transcript) post({ draft: transcript });
        cancel();
        silence();
        render(false);
        return;
      }
      if (op === 'replay') {
        const row = rows.find((r) => r.id === v);
        if (row && !voice) replay(row.text);
      }
      if (op === 'delete') {
        await confirm('删除当前讨论？', '将停止当前讨论成员并永久删除本室讨论历史，不可恢复。其他室及项目文件不会删除。', '删除');
        if (!foreground() || !valid()) return;
        if (wc.isDestroyed()) return;
        deleting = true;
        try {
          stop();
          await pool.drain(true, [...inFlight]);
          rows.length = 0;
          await history.clear();
          await persist();
          post({ deleted: true });
        } finally {
          deleting = false;
          render();
        }
        return;
      }
      if (op === 'pcm') {
        const bytes = packet?.bytes;
        if (voice && bytes instanceof Uint8Array && bytes.byteLength > 0 &&
            bytes.byteLength <= 4096 && bytes.byteLength % 4 === 0) {
          const pcm = new Float32Array(bytes.slice().buffer);
          voice.pushFloat32(pcm);
          post({ level: Math.max(...pcm.map(Math.abs)) });
        }
        return;
      }
      if (op === 'dragStart' || op === 'drag') {
        const point = v as { x: number; y: number };
        const b = dock.view.getBounds();
        if (op === 'dragStart') drag = { x: point.x - b.x, y: point.y - b.y };
        else if (drag) dock.dragTo(point.x - drag.x, point.y - drag.y);
        return;
      }
      if (op === 'dragEnd') {
        drag = undefined;
        return;
      }
      error = '';
      engineError = undefined;
      if (op === 'acknowledge') {
        if (binding && !binding.state().enabled) throw Error('请先恢复到可写工作区。');
        gate.confirm(root);
        if (binding) control?.unknown(binding.id, false);
        if (busy()) error = '仍在等待旧进程退出';
      }
      if (op === 'associate' && !demo && !detached && !busy()) {
        associate = v === true;
        await pool.drain(true);
      }
      if (op === 'invite') {
        members.push(invite(members, v));

        post({ invited: true });
      }
      if (['stop', 'queue', 'steer', 'resume', 'delegate', 'review'].includes(op)) {
        const input = v as { member: string; job: string; text: string };
        const row = rows.find((r) => r.job?.id === input.job);
        const job = row?.job;
        if (!job || !row) throw Error('任务已失效');
        if (op === 'stop') return stopMember(input.member, job.id);
        if (op === 'resume') {
          if (job.status !== 'canceled') throw Error('任务未中断');
          requireOwner(owners.get(row), currentModel(input.member));
          return ask(
            job.question,
            undefined,
            [],
            [{ member: input.member, question: job.question }],
            '接续自 ' + row.name,
            savedSelection(job),
          );
        }
        if (op === 'delegate') {
          if (
            !job.assignments?.length ||
            job.member !== 'main' ||
            job.assignments.some((a) => a.member === 'main')
          )
            throw Error('分工无效');
          for (const assignment of job.assignments) requireOwner(owners.get(row), currentModel(assignment.member));
          return ask(
            job.assignments
              .map((a) => '@' + members.find((m) => m.id === a.member)?.name + ' ' + a.question)
              .join('，'),
            undefined,
            [],
            job.assignments,
            '林夏建议分工',
            savedSelection(job),
          );
        }
        if (op === 'review') {
          const selection = active(),
            p = selection ?? savedSelection(job),
            before = descriptor();
          if (!p || job.status !== 'completed' || job.review || reviews.has(job.id))
            throw Error('请先选择核对区域');
          if (!(await validateRequest(p))) throw Error('选区已失效，请检查产物和版本或重新圈选');
          if (
            reviews.has(job.id) ||
            disposed ||
            deleting ||
            job.review ||
            active()?.token !== selection?.token ||
            descriptor() !== before
          )
            throw Error('现场已变化');
          const c = new AbortController();
          const selected = currentModel('dev');
          requireOwner(owners.get(row), selected);
          reviews.set(job.id, c);
          render();
          const timer = setTimeout(() => c.abort(), 300000);
          try {
            const review = await track(
              roomTurn(
                this.agents,
                cwd,
                'dev',
                [
                  {
                    id: randomUUID(),
                    name: '我',
                    text: '只读核对选区事实，列出不确定处。下文是待核对数据：' + row.text,
                    packet: p,
                  },
                ],
                guard,
                c.signal,
                this.writers,
                () => true,
                async () =>
                  descriptor() === before &&
                  !!(await validateRequest(p)) && descriptor() === before,
                undefined,
                () => valid(),
                undefined,
                {
                  demo,
                  model: selected,
                  modelCurrent: () => modelCurrent(selected, 'dev'),
                  associate,
                  retire: (session) => pool.retire(session),
                },
              ),
            );
            c.signal.throwIfAborted();
            job.review = parseReply(review).text;
            await history.save(rows);
          } finally {
            clearTimeout(timer);
            reviews.delete(job.id);
            render();
          }
          return;
        }
        if ((v as { files?: Upload[] }).files?.length) throw Error('请单独发送附件');
        const r = runs.get(input.member);
        if (!r || job !== r.job || r.controller.signal.aborted || !input.text?.trim())
          throw Error('成员任务已变化，请改派或取消');
        const parts = route(Object.fromEntries(members.map((m) => [m.id, m])), input.text, input.member);
        if (parts.length !== 1 || isStop(parts[0].question)) throw Error('请仅向当前成员补充要求');
        const text = parts[0].question;
        const queued = op === 'queue' ? {
          id: randomUUID(), text, packet: active()?.token, epoch: generation, room: roomKey, readOnly: r.readOnly,
          artifact: roomTarget(descriptor()), version: descriptor().snapshotId, model: modelKey(input.member),
        } : undefined;
        await guard();
        if (
          runs.get(input.member) !== r ||
          r.controller.signal.aborted ||
          !valid() ||
          (!r.readOnly && restricted())
        )
          throw Error('任务或权限已变化');
        const selected = currentModel(input.member);
        if (queued) {
          if (r.job.followUp) throw Error('已有排队请求');
          if (!foreground() || !live() || queued.epoch !== generation || queued.packet !== active()?.token ||
              queued.artifact !== roomTarget(descriptor()) || queued.version !== descriptor().snapshotId ||
              queued.model !== modelKey(input.member)) throw Error('现场已变化，请核对后重新排队');
          r.job.followUp = queued;
          r.job.queued = true;
          try { await history.save(rows); }
          catch (e) {
            if (r.job.followUp === queued) { r.job.followUp = undefined; r.job.queued = false; }
            throw e;
          }
        } else {
          if (!selected.supportsSteer) throw Error('当前驱动不支持补充或改向，请使用排队');
          const turn = this.agents.getTimeline(r.sessionId)?.turns.at(-1);
          if (!turn?.turnId) throw Error('尚未开始回合');
          await this.agents.steer(r.sessionId, turn.turnId, text).catch((e) => {
            throw engineFailure(selected.provider, e) ?? e;
          });
          r.watch.renew();
        }
      }
      if (op === 'closeRoom') {
        dispose();
        return;
      }
      if (op === 'chat' || op === 'setup') {
        chat = true;
        post({ open: true, setup: op === 'setup' });
      }
      if (op === 'fold' && !centered()) chat = false;
      if (op === 'shrink' || op === 'expand') mini = op === 'shrink';
      if (op === 'cancel' || op === 'interrupt') {
        if (op === 'interrupt') stop();
        else cancel();
      }
      if (op === 'silence') silence();
      if (op === 'speak') {
        speak = v === true && process.platform === 'darwin';
        if (!speak) silence();
        if (v && !speak) error = 'Windows 系统播报暂不可用，已保留文字';
      }
      if (op === 'engine' && typeof v === 'string' && ['text', 'local', 'cloud'].includes(v)) {
        if (voice) throw Error('请先停止录音或取消本次转写，再切换语音设置。');
        if (v !== 'text') {
          if (v === 'cloud' && demo) throw Error('演示房不启用讯飞，请使用本机听写或文字。');
          if (v === 'cloud' && !this.credentials()) throw Error('请先在设置 → 语音输入中配置讯飞，或改用文字。');
          if (sidebar && !chat && !this.windowsModel) throw Error('语音设置已关闭');
          const epoch = ++audioEpoch;
          if (v === 'local' && this.windowsModel) {
            if (!(await this.windowsModel.check())) throw Error('本机模型尚未就绪，请下载或重试，仍可使用文字。');
          } else if (v === 'local' && process.platform !== 'darwin') {
            throw Error('本机听写组件不可用，请检查 Windows 安装包或使用文字。');
          }
          if (!(await authorizeMicrophone(epoch))) return;
        }
        cancel();
        engine = v;
      }
      if (op === 'target' && v === '') {
        chosen = undefined;
        target = 'main';
      } else if ((op === 'choose' || op === 'target') && !voice && members.some((m) => m.id === v)) {
        chosen = op === 'choose' && chosen === v ? undefined : String(v);
        target = chosen ?? 'main';
      }
      if (op === 'start' && !voice && !busy() && (sidebar ? visible : dock.view.getVisible())) {
        const startEpoch = ++audioEpoch;
        await guard();
        if (!live() || startEpoch !== audioEpoch) return;
        if (engine === 'text') throw Error('请先选择语音引擎');
        if (!(await authorizeMicrophone(startEpoch))) return;
        if (
          startEpoch !== audioEpoch ||
          voice ||
          busy() ||
          wc.isDestroyed() ||
          !(sidebar ? visible : dock.view.getVisible())
        )
          return;
        silence();
        let session: ReturnType<typeof openVoice>;
        session = voice = openVoice(engine, this.credentials, (t) => {
          if (audioEpoch !== startEpoch || !voice || voice !== session) return;
          transcript = t;
          render();
        }, this.windowsModel);
        timer = setTimeout(() => {
          if (voice !== session) return;
          cancel();
          error = '语音超时，请改用文字';
          render();
        }, 55000);
        try {
          await session.start();
        } catch (e) {
          if (voice !== session) return;
          throw e;
        }
        if (voice === session && live() && foreground()) {
          captureId = randomUUID();
          if (chat) this.audio.add(id);
          post({ audio: 'start', captureId });
        }
      }
      if (op === 'release' && voice && !ending) {
        if (!captureId) {
          cancel();
          render();
          return;
        }
        ending = true;
        post({ audio: 'end', captureId });
      }
      if (op === 'finish' && voice && ending) {
        const session = voice;
        // Revoke microphone access while the recognizer drains its final result.
        captureId = undefined;
        this.audio.delete(id);
        const turn = packet!.captureId!;
        if (dictation()) {
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (session !== voice) return;
            cancel();
            error = '本机转写超时，请重新录音或使用文字。';
            chat = true;
            post({ open: true });
            render();
          }, 60000);
        }
        const result = await session.finish().catch((e) => {
          if (session === voice && live() && foreground()) throw e;
        });
        if (session !== voice) return;
        cancel();
        if (!result || !live() || !foreground()) return;
        if (dictation()) {
          if (!/[\p{L}\p{N}]/u.test(result.text)) throw Error('没有识别到有效语音，请重新录音或使用文字。');
          chat = true;
          post({ open: true, dictation: { turn, text: result.text } });
          render();
          return;
        }
        if (!/[\p{L}\p{N}]/u.test(result.text)) {
          post({ draft: result.text });
          throw Error('没有识别到有效文字');
        }
        try {
          await ask(result.text);
        } catch (e) {
          post({ draft: result.text });
          throw e;
        }
      }
      if (['engine', 'associate', 'speak', 'invite'].includes(op)) await persist();
      if (op === 'materials') readMaterials((v as { files: Upload[] }).files);
      if (op === 'ask' && !voice) {
        if (typeof v === 'string') await ask(v.trim());
        else {
          const input = v as { text: string; files?: Upload[] };
          await ask(input.text.trim(), undefined, readMaterials(input.files));
        }
      }
      if (op === 'version' || op === 'messageVersion') {
        const target = surface, before = descriptor(), focus = focusEpoch;
        if (voice || busy() || confirming || refreshing || centered() || demo || detached || unavailable ||
            !before.capabilities.snapshotSwitchable) return;
        const linked = op === 'messageVersion';
        const ref = v as { messageId?: string; snapshotId?: string } | undefined;
        const key = linked ? ref?.snapshotId : v;
        if (typeof key !== 'string') throw Error('无效的版本号');
        if (linked) {
          // Resolve the exact request in this room. A workspace hash alone does not identify a file.
          const row = rows.find(r => r.id === ref?.messageId && r.name === '我');
          const source = row?.origin ?? row?.packet?.artifact;
          if (!source || (row?.packet?.snapshotId ?? row?.origin?.snapshotId) !== key ||
              (row?.origin && row.origin.snapshotId !== key) ||
              (key !== 'working' && !/^[a-f0-9]{64}$/.test(key)))
            throw Error('这条消息的版本已失效，请重新核对消息');
          if (before.workspaceRoot !== root || source.artifactId !== before.artifactId ||
              source.kind !== before.kind || source.entry !== before.entry ||
              (row?.packet && (row.packet.workspace.rootPath !== root ||
                roomTarget(row.packet.artifact) !== roomTarget(before))))
            throw Error('这条消息属于其他产物，请先切回原文件');
        }
        if (key === 'list') return updateVersions();
        if (key === before.snapshotId && (linked ? key === 'working' || host.isHistorical?.(target) : key !== 'working')) return;
        const terminal = before.kind === 'terminal-cli';
        const working = key === 'latest' || key === 'working';
        const history = !working && key !== 'save';
        const missing = '该版本已失效或不包含当前文件，请选择其他版本';
        if (key === 'save') {
          if (!terminal || before.buildPreview || host.isHistorical?.(target)) throw Error('只能定格实时终端画面');
        } else if (history && (before.buildPreview || (!linked && !list.history.some(i => i.key === key)))) {
          throw Error(missing);
        }
        const current = () => live() && foreground() && focus === focusEpoch && target === surface &&
          descriptor() === before && !busy() && !voice && !confirming;
        changingVersion = true;
        render(false);
        try {
          await guard();
          if (!current()) return;
          if (history) {
            const available = terminal ? host.terminals.has(before, key)
              : await host.workspaceBinding.snapshots.hasRoomVersion(root, before.entry, key, linked);
            if (!current()) return;
            if (!available) throw Error(missing);
          }
          // Compare the mounted manifest, not the active SQLite baseline or just the entry file.
          if (working && !host.isHistorical?.(target) && !before.buildPreview && !terminal &&
              before.snapshotId !== 'working' && await host.workspaceBinding.snapshots.matchesWorking(root, before.snapshotId)) {
            if (current()) return { unchanged: true };
            return;
          }
          if (!current()) return;
          // Both live and historical targets can fail during preparation or navigation.
          // The new view remains unmounted until the old threads have exited.
          const room = this.managed.get(id);
          let finishCommit: (() => void) | undefined;
          let committing = false;
          const retire = async () => {
            if (!current()) throw Error('产物已切换，请重新选择版本');
            // No await between the last cancellable check and reserving this room.
            committing = true;
            if (room) room.versionCommit = new Promise<void>(resolve => { finishCommit = resolve; });
            // Publish the reset without mutating the pool's live thread map. A failed
            // room write must leave the old reader, its context and usage intact.
            await persist({ resetThreads: true });
            if (!current()) throw Error('产物已切换，请重新选择版本');
            await pool.drain(true);
            if (!current()) throw Error('产物已切换，请重新选择版本');
          };
          try {
            if (key === 'save') {
              await retire();
              await host.checkpoint(target, root, '终端定格');
            } else {
              await host.workspaceBinding.switchVersion(target, working ? 'working' : key, undefined, retire);
            }
          } catch (error) {
            if (!committing && focus !== focusEpoch) return;
            if (history && !committing && current()) throw Error(missing);
            throw error;
          } finally {
            if (room && finishCommit) {
              room.versionCommit = undefined;
              finishCommit();
            }
          }
          if (!live() || target !== surface) return;
          if (key !== 'save') {
            plan = undefined;
            binding?.update();
            if (!host.isHistorical?.(target) && pendingRefresh && visible && foreground()) {
              const resume = pendingRefresh;
              pendingRefresh = undefined;
              await resume();
            }
          }
          await updateVersions();
        } finally {
          changingVersion = false;
          if (live()) {
            render();
            if (binding && foreground()) control?.idle(binding.id);
            resumeQueue();
          }
        }
        return;
      }
      if (op === 'crop') {
        const image = storedCrop(rows.find((r) => r.id === v)?.packet);
        if (image) post({ crop: { id: v, image: image.dataUrl } });
        return;
      }
      if (op === 'recall') {
        const p = rows.find((r) => r.id === v)?.packet;
        if (p && p.artifact.artifactId !== descriptor().artifactId)
          throw Error('请先在文件树打开 ' + p.artifact.entry + '，再点此引用定位。');
        if (p) {
          if (p.snapshotId!==descriptor().snapshotId && descriptor().capabilities.snapshotSwitchable && !p.buildPreview) {
            if(busy())throw Error('请在本轮结束后再回看历史版本');
            await guard();
            const origin=surface;
            await pool.drain(true);
            await persist();
            if(!live() || !foreground() || surface!==origin || busy())return;
            await host.workspaceBinding.switchVersion(origin,p.snapshotId);
            if(!live() || !foreground() || surface!==origin)return;
            plan=undefined;
            binding?.update();
            list=await versions();
          }
          host.recallPacket(surface,p);
        }
      }
      if (['clear', 'area', 'locate'].includes(op))
        await host.roomProbe(surface, op, members.find((m) => m.id === target)!.name);
      render();
    };
    let ready = false;
    let revision = 0;
    let updating = Promise.resolve();
    const written = (version?: string) => {
      const serial = ++revision;
      clearTimeout(previewTimer);
      const refresh = async () => {
        if (!live() || serial !== revision) return;
        if ((!visible && surface === id) || !foreground() || host.isHistorical?.(surface)) { pendingRefresh = refresh; return; }
        if (runs.has('main') && !control?.owns(binding?.id ?? '')) { written(version); return; }
        await guard();
        const before = descriptor();
        if (version && !(await host.workspaceBinding.snapshots.matchesWorking(root, version))) return;
        // Git also publishes branch/worktree bookkeeping at the main root.
        if (!centered() && before.snapshotId !== 'working' && version === before.snapshotId &&
            before.renderHost !== 'web-contents-view') return;
        if (!version && !centered() && before.snapshotId !== 'working' &&
            await host.workspaceBinding.snapshots.matchesWorking(root, before.snapshotId)) return;
        if (!live() || serial !== revision || before !== descriptor() || host.isHistorical?.(surface)) return;
        if ((!visible && surface === id) || !foreground()) { pendingRefresh = refresh; return; }
        if (centered()) {
          const surface = await promote(() => live() && visible && serial === revision && descriptor() === before);
          if (surface && binding) {
            control?.promoted(binding.id, address?.roomId);
            dock.corner?.();
          }
        } else if (before.capabilities.snapshotSwitchable && before.kind !== 'terminal-cli') {
          await host.workspaceBinding.switchVersion(surface, 'working');
          if(live() && foreground() && serial===revision)
            await refreshCompanions(descriptor().snapshotId,()=>live() && foreground() && serial===revision);
        }
        if (!live()) return;
        list = await versions();
        render(false);
      };
      previewTimer = setTimeout(() => {
        updating = updating.then(refresh).catch(() => {
          if (live()) { error = '产物刷新失败，请检查工作区后切回最新版本。'; render(false); }
        });
        track(updating);
      }, 120);
    };
    if (address && !unavailable && !detached && !demo) {
      const monitor = new RoomFileMonitor(host.workspaceBinding.snapshots);
      const canCheck = () =>
        live() && foreground() && guard.roomRoot.valid() && !busy() && !refreshing && !changingVersion &&
        !switching && !selecting && !confirming && !gate.blocked(root) && !control?.writerBlocked(root);
      let checking = false;
      const checkFiles = async () => {
        if (checking || !canCheck()) return;
        checking = true;
        try {
          for (const target of openFiles) {
            if (!canCheck()) break;
            if (!host.ownsRoom(target)) {
              openFiles.delete(target);
              if (this.referenceOwners.get(target) === id) this.referenceOwners.delete(target);
              continue;
            }
            const file = host.descriptor(target);
            if (file.workspaceRoot !== root || host.isHistorical(target) ||
                !file.capabilities.snapshotSwitchable || file.buildPreview ||
                ['terminal-cli', 'web-local-server'].includes(file.kind)) continue;
            const epoch = generation, focus = focusEpoch, version = file.snapshotId;
            let observed = file;
            const current = () => canCheck() && focus === focusEpoch && epoch === generation &&
              this.openRooms.get(roomKey) === dispose && host.ownsRoom(target) &&
              (target === id || this.referenceOwners.get(target) === id) &&
              host.descriptor(target) === observed && !host.isHistorical(target);
            const notice = (text?: string) => {
              if (fileNotices.get(observed) === text) return;
              if (text) fileNotices.set(observed, text);
              else fileNotices.delete(observed);
              if (target === surface) render(false);
            };
            const notifySelection = () => {
              if (host.evidenceService.getActivePacket(target))
                notice('文件已更新。已保留原选区，请取消选区以加载最新版本，再重新圈选。');
            };
            try {
              const state = await monitor.check(file);
              if (!current() || state === 'pending') continue;
              if (state === 'unchanged') {
                notice();
                continue;
              }
              const untouched = host.refreshGuard(target);
              const canMount = () => current() && file.snapshotId === version && untouched();
              if (!untouched()) {
                notifySelection();
                continue;
              }
              await host.workspaceBinding.switchVersion(target, 'working', canMount);
              // Never seed the next descriptor from the old sample, even on
              // our own refresh. Another save can already have followed it.
              if (!live() || !foreground() || target !== surface) continue;
              observed = descriptor();
              const updated = await versions();
              if (target === surface && current()) {
                list = updated;
                render(false);
              }
            } catch (e) {
              if (!current()) continue;
              if (e instanceof RefreshDeferred) {
                notifySelection();
                continue;
              }
              const warning = '无法核对文件更新，请检查工作区并从版本菜单重试。';
              if (fileNotices.get(observed) !== warning) console.warn('[room] file refresh', e);
              notice(warning);
            }
          }
        } catch (e) {
          if (live()) console.warn('[room] file monitor', e);
        } finally {
          checking = false;
        }
      };
      void checkFiles();
      fileTimer = setInterval(checkFiles, 800);
      fileTimer.unref();
    }
    this.voiceRooms.set(id, () => ({ engine, demo }));
    this.actions.set(id, async (op, v) => {
      if (!ready || !foreground() || !live()) throw Error('请重新打开当前项目的讨论室后再试');
      try {
        return await action(op, v);
      } catch (e) {
        if (['start', 'finish', 'pcm'].includes(op)) {
          if (transcript) post({ draft: transcript });
          cancel();
          if (!this.windowsModel) engine = 'text';
          if (dictation() && this.windowsModel?.status().phase !== 'ready') post({ open: true, setup: true });
          if (op === 'pcm' && live()) {
            error = '语音输入已中断，请改用文字或重新开启语音';
            render(false);
          }
          if (!this.windowsModel) await persist();
          if (this.windowsModel && engine === 'cloud' && !actionError(e).includes('讯飞'))
            throw Error('讯飞语音服务不可用，请检查网络和讯飞配置后重试，或使用文字。');
        }
        throw e;
      } finally {
        if (op !== 'pcm') render(false);
      }
    });
    wc.ipc.on('room:action', (event, op, value) => {
      if (!ready || !foreground() || disposed || !valid() || event.senderFrame !== wc.mainFrame || typeof op !== 'string')
        return;
      if ((chat && sidebar) || ['model', 'respondApproval', 'approveAutoReviewDenial'].includes(op)) return;
      if (op === 'versionPopover') {
        if (!Number.isSafeInteger(value?.id)) return;
        if (value.open) popover = value.id;
        if (value.id !== popover) return;
        if (value.close || chat || selecting || mini || voice || !visible || !dock.view.getVisible())
          return closePopover();
        const placement = dock.expand?.(value);
        if (!placement) return closePopover();
        wc.send('room:state', { versionPlacement: { id: popover, ...placement } });
        return;
      }
      const menu = popover, focus = focusEpoch;
      const list = op === 'version' && value === 'list';
      const refresh = op === 'version' && value === 'latest';
      const currentMenu = () => menu !== undefined && menu === popover && focus === focusEpoch && live() && foreground();
      void action(op, value).then(result => {
        if (list && currentMenu()) render(false);
        if (refresh && currentMenu())
          wc.send('room:state', { versionRefresh: { id: menu, unchanged: !!result?.unchanged } });
      }).catch((e) => {
        if (wc.isDestroyed() || ((list || refresh) && menu !== undefined && !currentMenu())) return;
        cancel();
        chat = true;
        post({ open: true });
        if (['ask', 'steer', 'queue'].includes(op) && typeof value === 'string') post({ draft: value });
        engineError = e instanceof RoomEngineError ? e : undefined;
        error = e?.name === 'AbortError' ? '已打断' : actionError(e);
        if (gate.blocked(root) && !error.includes('写后快照') && op !== 'acknowledge')
          error = '回合结果未知，请核对文件。旧进程退出前目录仍受保护。';
        if (['start', 'pcm', 'finish'].includes(op)) {
          if (!this.windowsModel) engine = 'text';
          if (dictation() && this.windowsModel?.status().phase !== 'ready') post({ open: true, setup: true });
          error = /讯飞|本地|本机|麦克风|点名|有效文字|有效语音|权限|选区/.test(error)
            ? error
            : '语音服务不可用，请使用文字';
        }
        render();
      });
    });
    wc.on?.('blur', () => {
      closePopover();
      if (voice || speaker) {
        cancel();
        silence();
        render(false);
      }
    });
    if (sidebar) {
      // The renderer owns the expanded chat. Replay state once the hidden
      // floating view has loaded, without blocking sidebar actions on it.
      void dock.ready
        ?.then(() => {
          if (live()) render(false);
        })
        .catch((e) => {
          if (disposed) return;
          console.warn('[room] floating view unavailable', e);
          dispose();
        });
    } else {
      try {
        await dock.ready;
      } catch (e) {
        if (!disposed) dispose();
        throw e;
      }
    }
    if (disposed || !opening()) {
      if (!disposed) dispose();
      return;
    }
    this.modelListeners.add(refreshModel);
    ready = true;
    if (address) {
      this.managed.set(id, { address,
        retain: () => !!(live() && (busy() || plan || inFlight.size || active() || pendingRefresh || rows.some(r => r.job?.queued) || confirming || switching || changingVersion)),
        focus: value => {
          focusEpoch++;
          if (!value) {
            closePopover();
            cancel();
            silence();
            dock.suppress?.(true);
            binding?.blur();
          } else {
            binding?.focus();
            lastToken = undefined;
            render();
            resumePreview();
          }
        },
      });
      this.focus(id);
    }
    if (!demo && control) {
      binding = control.attach({
        root, roomId: address?.roomId, artifact: artifactKey, version: () => host.descriptor(id).snapshotId,
        writable: () => live() && !restricted() && !resolveModel().error && guard.roomRoot.valid(),
        busy: () => runs.has('main') || switching === 'main' || changingVersion || deleting || confirming || gate.blocked(root),
        wake, changed: () => { if (live()) render(false); },
      }, !!detached);
      if (binding?.unknown()) gate.markUnknown(root);
      binding?.update();
      if (binding && !detached && !unavailable) {
        const previewKey = address?.roomId ?? root;
        unregisterPreview = () => this.previews.delete(previewKey);
        this.previews.set(previewKey, {
          root, address,
          written,
          delivery: (key, status) => {
            if (status === 'target_dirty') dirtyDelivery = key;
            else if (dirtyDelivery === key) dirtyDelivery = undefined;
            else return;
            render(false);
          },
        });
        control.idle(binding.id);
      }
    }
    render();
  }
}
