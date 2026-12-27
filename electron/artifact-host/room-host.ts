import { resolveRoomModel, roomModelConfig, type RoomEnvironment } from './room-models.js';
import { finalReply, parseReply, publicMessage, publicText, roomStream } from './room-stream.js';
import { actionError, engineFailure, requireRoomModel, RoomEngineError } from './room-engine-error.js';
import { RoomThreadPool } from './room-thread-pool.js';
import type { Job, Assignment } from './room-turn.js';
import type { Member } from './room-members.js';
type MemberRun = {
  job: Job;
  readOnly: boolean;
  controller: AbortController;
  sessionId: string;
  watch: RoomWatch;
  queued?: { text: string; packet?: string; epoch: number };
};
import { readMaterials, type Upload, type Material } from './room-materials.js';
import { RoomWriterGate, roomTarget } from './room-writer-gate.js';
import { RoomWatch } from './room-watch.js';
import { route, isStop } from './room-routing.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { AgentSessionManager } from '../orchestration/agent-session-manager.js';
import type { ArtifactViewHost } from './artifact-view-host.js';
import { invite, members as defaultMembers } from './room-members.js';
import { type Message, trimHistory, storedCrop, RoomHistory, directoryGuard, roomTurn } from './room-turn.js';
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
  private actions = new Map<string, (op: string, value: unknown) => Promise<void>>();
  // All rooms share the window's preference. Null explicitly clears it, while
  // undefined leaves the environment-supplied default in effect.
  private preferredCli?: string | null;
  private modelListeners = new Set<() => void>();
  setPreferredCli(value: string | null) {
    this.preferredCli = value;
    this.refreshPermissions();
  }
  refreshPermissions() {
    for (const refresh of this.modelListeners) refresh();
  }
  private roomEnvironment() {
    const env = this.environment();
    return this.preferredCli === undefined ? env : { ...env, preferred: this.preferredCli };
  }
  private audio = new Set<string>();
  get recording() {
    return this.audio.size > 0;
  }
  get projectOpen() {
    return this.actions.size > 0;
  }
  async action(id: string | undefined, op: string, value?: unknown) {
    const invoke = id && this.actions.get(id);
    if (op === 'preferredCli' && (!id || invoke) && (value === null || typeof value === 'string'))
      return this.setPreferredCli(value);
    if (!invoke) throw Error('请重新打开讨论室后再试');
    await invoke(op, value);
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
    this.openings.clear();
    for (const close of [...this.openRooms.values()]) close();
    return this.settle();
  }
  private cropSenders = new Map<string, (token: string, role: string) => Promise<void>>();
  async sendCrop(host: ArtifactViewHost, id: string, token: string, role: '开发' | '设计' = '开发') {
    if (!this.cropSenders.has(id)) await this.toggle(host, id);
    const sender = this.cropSenders.get(id);
    if (!sender) throw Error('讨论室已关闭');
    await sender(token, role);
    return {};
  }
  private writerGate = new RoomWriterGate();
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
    private environment: () => RoomEnvironment = () => ({ installed: ['codex'] }),
    private confirmDemoLogin: () => Promise<boolean> = async () => false,
    private driverReadOnly: (id: ReturnType<typeof resolveRoomModel>['provider']) => boolean = () => false,
  ) {}
  async authorizeDemo() {
    this.requireDemo();
    if (!(await this.confirmDemoLogin())) throw Error('请先登录 Codex 并复检，再体验内置只读演示房。');
    this.requireDemo();
  }
  requireDemo() {
    const { error } = resolveRoomModel(undefined, true, this.environment());
    if (error) throw Error(error);
  }
  async toggle(host: ArtifactViewHost, id: string, sidebar = false) {
    const descriptor = () => host.descriptor(id);
    const initial = descriptor();
    const root = initial.workspaceRoot;
    const token = Symbol(id);
    this.openings.set(root, token);
    const activation = this.activation();
    const valid = () =>
      this.openings.get(root) === token && activation === this.activation() && host.ownsRoom(id);
    const opening = () => valid() && descriptor() === initial;
    const centered = () => descriptor().kind === 'room-centered';
    const old = this.openRooms.get(root);
    if (old) {
      old();
      if (!sidebar) return this.settle();
    }
    if (this.draining.size) await this.settle();
    if (!opening()) return;
    const demo = descriptor().kind === 'web-static' && !descriptor().capabilities.snapshotSwitchable;
    if (demo) this.requireDemo();
    const detached = host.detachedCwd?.(id);
    const cwd = detached ?? root;
    const projectReadOnly = () => !!detached || !!host.isHistorical?.(id) || this.readOnly(host, id);
    const guard = await directoryGuard(cwd);
    if (!opening()) return;
    const history = new RoomHistory(this.historyDir, this.historyKey(root));
    const rows = await history.load();
    if (!opening()) return;
    const members = defaultMembers.slice();
    const meta = await history.metadata();
    if (!opening()) return;
    for (const guest of meta.guests) members.push(invite(members, guest));
    const gate = this.writerGate;
    let associate = !demo && !detached && meta.associate;
    const pool = new RoomThreadPool(this.agents, meta.threads);
    const runs = new Map<string, MemberRun>();
    const reviews = new Map<string, AbortController>();
    const inFlight = new Set<Promise<unknown>>();
    let deleting = false,
      disposed = false;
    const busy = () => !!(runs.size || reviews.size);
    let switching = false;
    const resolveModel = () => resolveRoomModel(meta.modelConfig, demo, this.roomEnvironment());
    let model = resolveModel();
    const restricted = (selected = model) =>
      selected.readOnly || this.driverReadOnly(selected.provider) || projectReadOnly();
    // An accepted turn keeps its driver. Recheck every pending delivery against
    // the same provider/model/effort tuple used for room thread reuse.
    const modelCurrent = (selected = model) => {
      const next = resolveModel();
      if (next.provider === selected.provider) requireRoomModel(next, demo);
      return (
        !next.error &&
        selected.provider === next.provider &&
        selected.model === next.model &&
        selected.effort === next.effort
      );
    };
    const currentModel = () => {
      if (switching) throw Error('正在切换模型');
      if (!busy()) model = resolveModel();
      else if (!modelCurrent()) throw Error('全局默认已变化，请等待当前回复结束后重试');
      requireRoomModel(model, demo);
      return model;
    };
    for (const row of rows)
      if (row.job?.status === 'running') {
        row.job.status = 'canceled';
        row.text = '上轮已中断';
      }
    const versions = async () =>
      !descriptor().capabilities.snapshotSwitchable
        ? []
        : (await host.versions(root, id)).snapshots.map((v) => ({
            key: String(v.snapshotId),
            label:
              ('pinned' in v && v.pinned ? '★ ' : '') + String(v.snapshotId).slice(0, 7) + ' · ' + v.label,
          }));
    let list = await versions();
    if (!opening()) return;
    await guard();
    if (!opening() || this.openRooms.has(root)) return;
    let visible = true,
      selecting = false;
    let audioEpoch = 0;
    let captureId: string | undefined;
    let generation = 0,
      chosen: string | undefined;
    let pendingRefresh: (() => Promise<void>) | undefined;
    const dock = host.layers.registerFloatingOverlay('room-' + id, {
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
          if (!sidebar) generation++;
          cancel();
          silence();
          render(false);
        }
        visible = next;
        if (visible && pendingRefresh) {
          const resume = pendingRefresh;
          pendingRefresh = undefined;
          void track(resume().finally(() => render(false)));
        }
      },
      onHide: () => {
        if (!sidebar) generation++;
        cancel();
        silence();
        render(false);
      },
    });
    const wc = dock.view.webContents;
    const live = () => !disposed && !deleting && !wc.isDestroyed() && valid();
    let engineError: RoomEngineError | undefined;
    let target = 'main',
      mini = false,
      chat = sidebar || centered(),
      error = '',
      engine =
        meta.engine === 'cloud' && !demo
          ? 'cloud'
          : meta.engine === 'local' && process.platform === 'darwin'
            ? 'local'
            : 'text',
      speak = process.platform === 'darwin' && meta.speak,
      transcript = '',
      ending = false;
    const persist = () =>
      history.persist(
        Object.assign(meta, {
          engine,
          speak,
          associate: detached ? meta.associate : associate,
          guests: members.slice(defaultMembers.length),
        }),
      );
    let voice: ReturnType<typeof openVoice> | undefined, speaker: ChildProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined, drag: { x: number; y: number } | undefined;
    const active = () => host.evidenceService.getActivePacket(id);
    const post = (s: unknown) => {
      if (wc.isDestroyed()) return;
      const packet = s as { audio?: string; level?: number };
      if (!chat || (!packet.audio && packet.level === undefined) || packet.audio === 'stop')
        wc.send('room:state', s);
      if (chat || (!packet.audio && packet.level === undefined) || packet.audio === 'stop')
        host.roomState?.(id, s);
    };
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
        visibleRows = rows.map(publicMessage),
        last = visibleRows.at(-1);
      let d;
      try {
        d = descriptor();
      } catch {
        return;
      }
      if (resize) {
        dock.suppress?.(centered() || chat || selecting);
        dock.resize(mini ? 62 : 350, mini ? 58 : p ? 230 : 182);
      }
      const changed = lastToken !== p?.token;
      lastToken = p?.token;
      const issue = host.evidenceService.getError?.(id) || error;
      post({
        model,
        detached: !!detached,
        readOnly:
          restricted() || !!reviews.size || [...runs.values()].some((r) => r.readOnly),
        approval: meta.approval,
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
        rows: visibleRows.map((r) => ({
          id: r.id,
          name: r.name,
          text: r.text,
          label: r.packet?.buildPreview ? r.packet.buildPreview + ' · ' + r.packet.label : r.packet?.label,
          image: !!r.packet?.screenshot,
          thumbnail: thumbnail(r),
          web: r.packet?.selection.type === 'dom-area',
          currentSelection: !!p && r.packet?.token === p.token,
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
                  label: p.buildPreview ? p.buildPreview + ' · ' + p.label : p.label,
                  image: p.screenshot?.dataUrl,
                }
              : null
            : undefined,
        dock: {
          mini,
          enabled: engine !== 'text',
          recording: !!voice,
          ending,
          transcript,
          ready: d.capabilities.selectable !== false,
          busy: busy(),
          target: members.find((m) => m.id === chosen)?.name,
          centered: centered(),
          fixed: !d.capabilities.snapshotSwitchable,
          version: d.snapshotId,
          buildPreview: d.buildPreview,
          versions: [{ key: 'working', label: d.buildPreview ?? '工作区最新' }, ...list],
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
      engine = 'text';
      chat = true;
      engineError = undefined;
      error = microphoneErrors[code];
      post({ open: true, microphoneError: error });
      render();
      await persist();
    };
    const authorizeMicrophone = async (epoch: number) => {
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
        r.queued = undefined;
        r.controller.abort();
      }
      for (const c of reviews.values()) c.abort();
    };
    const refreshExecution = async (
      version: string,
      epoch: number,
      original: ReturnType<typeof descriptor>,
    ) => {
      let expected = original;
      let target = roomTarget(original);
      let promoted = false;
      const validate = (mounting = false) => {
        if (!live() || this.openRooms.get(root) !== dispose) throw Error('项目或讨论室已切换');
        if (this.readOnly(host, id) || host.isHistorical?.(id)) throw Error('当前产物为只读或历史预览');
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
      if (sidebar && !visible) return;
      if (centered()) {
        const result = await host.promote(
          id,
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
        chat = true;
        post({ open: true });
        dock.corner?.();
        validate(true);
      } else {
        if (!expected.capabilities.snapshotSwitchable || expected.kind === 'terminal-cli')
          throw Error('此产物不支持刷新切版');
        const receipt = (await host.workspaceBinding.switchVersion(id, 'working')) as
          | { instanceId: string; descriptor: typeof expected }
          | undefined;
        if (receipt && (receipt.instanceId !== id || receipt.descriptor !== descriptor()))
          throw Error('刷新回执与当前产物不符');
        expected = receipt?.descriptor ?? expected;
      }
      if (expected.snapshotId !== 'working' && expected.snapshotId !== version)
        throw Error(
          promoted ? '首产物挂载版本与本次执行版本不一致，请核查工作区' : '刷新回执版本与执行版本不符',
        );
      list = await versions();
      await verify();
      return expected;
    };
    const off = host.evidenceService.onSelectionChange((instance) => {
      if (instance === id) render();
    });
    const refreshModel = () => {
      if (!disposed && !switching && valid()) {
        if (!busy()) model = resolveModel();
        render(false);
      }
    };
    const shutdown = () => {
      if (disposed) return;
      disposed = true;
      this.modelListeners.delete(refreshModel);
      if (this.openings.get(root) === token) this.openings.delete(root);
      stop();
      this.actions.delete(id);
      this.shutdown(pool, [...inFlight]);
    };
    const dispose = () => {
      off();
      shutdown();
      if (this.openRooms.get(root) === dispose) this.openRooms.delete(root);
      dock.dispose();
    };
    this.openRooms.set(root, dispose);
    host.roomVisibility?.(id, true);
    wc.once('destroyed', () => {
      if (this.openRooms.get(root) !== dispose && this.actions.has(id)) return;
      this.actions.delete(id);
      this.cropSenders.delete(id);
      host.roomVisibility?.(id, false);
      off();
      shutdown();
      if (this.openRooms.get(root) === dispose) this.openRooms.delete(root);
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
          !valid() ||
          activation !== this.activation() ||
          descriptor() !== before ||
          packet !== active()?.token ||
          prior !== associate ||
          (packet && !(await host.validatePacket(id, packet)))
        )
          throw Error('现场已变化，请重新确认');
      } finally {
        confirming = false;
        host.roomState?.(id, { confirming: false });
      }
    };
    const approve = async (to: string, text: string, materials: Material[] = []) => {
      if (meta.approval !== 'confirm') return;
      await confirm(
        '确认发送给 ' + to + '？',
        [
          text,
          '选区：' + (active()?.label ?? '无'),
          '附件：' + (materials.map((x) => x.name).join('、') || '无'),
          '源码：' + (associate ? '关联选区摘录' : '不自动附上摘录') + ' · ' + root,
        ].join('\n'),
        '发送',
      );
    };
    const stopMember = async (member: string, job?: string) => {
      const r = runs.get(member);
      if (!r || (job && r.job.id !== job)) throw Error('该成员没有进行中的回合');
      if (r.queued) await confirm('停止成员并取消排队？', r.queued.text, '停止');
      if (runs.get(member) !== r) throw Error('成员任务已变化，请改派或取消');
      r.queued = undefined;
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
      approved = false,
    ): Promise<void> => {
      if (!ready || disposed || deleting || confirming || !valid()) throw Error('讨论室暂不可发送');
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
      if (!approved) await approve(destinations.map((d) => d.member.name).join('、'), text, materials);
      await guard();
      const packet = active(),
        current = descriptor();
      if (expectedCrop && expectedCrop !== packet?.token) throw Error('裁片已变化');
      if (packet && !(await host.validatePacket(id, packet.token))) throw Error('选区已失效');
      if (current !== descriptor() || packet?.token !== active()?.token || disposed || deleting || !valid())
        throw Error('现场已变化');
      if (destinations.some((d) => runs.has(d.member.id))) throw Error('成员正在处理，请在卡片中补充或排队');
      if (destinations.some((d) => d.member.id === 'main') && gate.blocked(root))
        throw Error('上轮结果未知，请核对文件并确认');
      currentModel();
      silence();
      chosen = undefined;
      target = 'main';
      const request: Message = {
        id: randomUUID(),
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
        return track(runJob(member, job, request, response, prior, current, materials));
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
    ) => {
      const epoch = generation,
        spokenEpoch = audioEpoch;
      const selected = model;
      const ceiling = role.id !== 'main' || restricted(selected);
      const readOnly = () => ceiling || restricted(selected);
      const controller = new AbortController();
      let finishWriter: ReturnType<RoomWriterGate['begin']> | undefined;
      const recoverQueue = () => {
        if (!run.queued) return;
        if (!disposed && !deleting)
          post({ recovery: { text: run.queued.text, intent: { op: 'queue', job: publicMessage(response).job } } });
        run.queued = undefined;
      };
      const deadline = new RoomWatch(() => {
        if (runs.get(role.id) !== run) return;
        if (role.id === 'main' && !ceiling) {
          gate.markUnknown(root);
          this.agents.fenceWriterUntilExit?.(run.sessionId);
        }
        error = '回合超时，正在终止旧进程，请核对文件。';
        recoverQueue();
        controller.abort();
        render();
      });
      const run: MemberRun = { job, readOnly: ceiling, controller, watch: deadline, sessionId: '' };
      runs.set(role.id, run);
      deadline.renew();
      const stream = roomStream(job, response, (stream) => {
        if (!disposed && !deleting && runs.get(role.id) === run) post({ stream });
      });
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
        deadline.renew();
        stream.push(item);
      });
      try {
        await guard();
        controller.signal.throwIfAborted();
        const p = request.packet;
        if (descriptor() !== current || active()?.token !== p?.token) throw Error('现场已变化');
        const sourceVersion =
          p && ['native-window', 'mobile-simulator'].includes(current.kind)
            ? p.snapshotId
            : current.snapshotId;
        if (current.capabilities.snapshotSwitchable && current.snapshotId !== p?.snapshotId && p)
          throw Error('请重新选择版本');
        if (
          role.id === 'main' &&
          !readOnly() &&
          sourceVersion !== 'working' &&
          (current.kind === 'terminal-cli' ||
            !(await host.workspaceBinding.snapshots.matchesWorking(root, sourceVersion)))
        )
          throw Error('历史版本只读，请切回工作区最新或点名协作者');

        if (!ceiling) {
          if (readOnly()) throw Error('权限已变化，请重新发送');
          finishWriter = gate.begin(root);
        }
        await history.save(rows);
        const answer = await roomTurn(
          this.agents,
          cwd,
          role.id,
          [...prior, { ...request, text: job.question }],
          guard,
          controller.signal,
          this.writers,
          readOnly,
          async () =>
            descriptor() === current &&
            active()?.token === p?.token &&
            (ceiling || !host.isHistorical?.(id)) &&
            (!p || (await host.validatePacket(id, p.token))) &&
            (role.id !== 'main' ||
              readOnly() ||
              sourceVersion === 'working' ||
              (await host.workspaceBinding.snapshots.matchesWorking(root, sourceVersion))),
          p?.selection.type === 'terminal-range' && p.snapshotId === 'working'
            ? { instanceId: id, token: p.token }
            : undefined,
          () => valid(),
          sourceVersion === 'working' ? undefined : sourceVersion,
          {
            demo,
            model: selected,
            modelCurrent: () => modelCurrent(selected),
            snapshot: (key, version) => {
              request.execution = { key, version };
            },
            unknown: () => {
              gate.markUnknown(root);
              this.agents.fenceWriterUntilExit?.(run.sessionId);
              recoverQueue();
            },
            roster: members,
            materials,
            pool,
            scope: JSON.stringify([
              roomTarget(current),
              sourceVersion,
              !!current.buildPreview,
              host.isHistorical?.(id),
            ]),
            associate,
            started: (id) => {
              run.sessionId = id;
            },
          },
        );
        stream.flush();
        finishWriter?.();
        finishWriter = undefined;
        controller.signal.throwIfAborted();
        await guard();
        const reply = parseReply(answer);
        const safe = publicText(reply.text);
        if (request.execution && current.kind === 'room-centered') request.origin = undefined;
        response.text = safe;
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
          p &&
          descriptor() === current &&
          active()?.token === p.token &&
          (await host.validatePacket(id, p.token))
        )
          await host.roomProbe(id, 'locate', role.name);
        // Keep the saved turn independent of temporary native-view masks. Only
        // the latest pending write can still describe the working tree.
        const execution = request.execution;
        const refresh = async () => {
          try {
            if (!live() || controller.signal.aborted) return;
            await guard();
            if (!live() || controller.signal.aborted || (sidebar && epoch !== generation)) return;
            if (sidebar && !visible) {
              pendingRefresh = refresh;
              return;
            }
            if (execution) {
              const receipt = await refreshExecution(execution.version, epoch, current);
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
              await host.workspaceBinding.switchVersion(id, 'working');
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
          execution ||
          (role.id === 'main' &&
            !readOnly() &&
            (sidebar || dock.view.getVisible()) &&
            current.capabilities.snapshotSwitchable &&
            current.kind !== 'terminal-cli' &&
            !centered())
        ) {
          pendingRefresh = undefined;
          await refresh();
        }
        if (
          spokenEpoch === audioEpoch &&
          epoch === generation &&
          (sidebar ? visible : dock.view.getVisible()) &&
          speak &&
          process.platform === 'darwin' &&
          !controller.signal.aborted
        ) {
          replay(safe);
        }
      } catch (e) {
        stream.flush();
        recoverQueue();
        job.status = controller.signal.aborted ? 'canceled' : 'failed';
        if (job.status === 'failed' && e instanceof RoomEngineError) job.engineIssue = e.issue;
        response.text = controller.signal.aborted ? '已停止' : actionError(e);
        if (e instanceof Error && e.message.includes('写后快照保存失败')) {
          rows.push({ id: randomUUID(), name: '系统', text: actionError(e) });
          await history.save(rows);
        }
        throw e;
      } finally {
        finishWriter?.(this.agents.pendingWriter?.(run.sessionId));
        deadline.stop();
        unsubscribe?.();
        runs.delete(role.id);
        if (!busy()) model = resolveModel();
        job.queued = false;
        job.progress = undefined;
        for (const step of job.activities ?? [])
          if (step.status === 'running') step.status = job.status === 'completed' ? 'completed' : 'failed';
        if (!deleting && !disposed) await history.save(rows);
        render();
        const next = run.queued;
        if (next && !wc.isDestroyed() && !deleting && !disposed) {
          if (
            next.epoch !== generation ||
            active()?.token !== next.packet ||
            !(sidebar ? live() : dock.view.getVisible())
          ) {
            error = '排队条件已变化，请核对后重新发送';
            post({ recovery: { text: next.text, intent: { op: 'queue', job: publicMessage(response).job } } });
          } else
            void ask(
              next.text,
              undefined,
              [],
              [{ member: role.id, question: next.text }],
              '排队 · ' + role.name,
              true,
            )
              .catch((e) => {
                engineError = e instanceof RoomEngineError ? e : undefined;
                error = actionError(e);
                post({ recovery: { text: next.text, intent: { op: 'queue', job: publicMessage(response).job } } });
              })
              .finally(() => render());
        }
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
        throw Error('请重新确认裁片');
      if (!sidebar) {
        chat = true;
        mini = false;
        post({ open: true });
        render();
      }
      try {
        await ask('@' + role + ' 请只读分析这张已确认的区域图片', token);
      } finally {
        render();
      }
    });
    const action = async (op: string, v: unknown) => {
      // A queued worklet event can arrive after cancel, a room switch or a retry.
      const packet = v as { captureId?: string; bytes?: unknown; code?: unknown } | undefined;
      if (op === 'pcm' || op === 'finish' || op === 'micError' || (op === 'cancel' && v !== undefined)) {
        if (!voice || !captureId || packet?.captureId !== captureId) return;
      }
      if (op === 'micError') {
        const failure = captureFailure.safeParse(packet?.code);
        if (failure.success) await microphoneFailed(failure.data);
        return;
      }
      if (
        switching &&
        !['side', 'blur', 'interrupt', 'cancel', 'fold', 'chat', 'shrink', 'expand'].includes(op)
      ) {
        throw Error('正在切换模型');
      }
      if (op === 'model') {
        if (demo) throw Error('演示房锁定 Codex 离线只读沙箱');
        if (switching || busy() || confirming || inFlight.size) throw Error('请等待当前回复结束后再切换模型');
        const next = roomModelConfig.parse(v);
        const resolved = resolveRoomModel(next, false, this.roomEnvironment());
        if (next.mode === 'custom') requireRoomModel(resolved);
        switching = true;
        try {
          await pool.drain(true);
          if (!valid() || disposed || deleting) throw Error('讨论室已切换');
          await history.persist({ ...meta, modelConfig: next });
          meta.modelConfig = next;
        } finally {
          switching = false;
          model = resolveModel();
        }
        render(false);
        return;
      }
      if (op === 'side') {
        const next = v as { side: string; selecting: boolean };
        if (chat !== (next.side === 'chat') || selecting !== next.selecting) {
          cancel();
          silence();
          chat = next.side === 'chat';
          selecting = next.selecting;
        }
        render();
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
        await confirm('删除当前讨论？', '将停止所有成员并删除本地讨论历史。项目文件不会删除。', '删除');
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
        gate.confirm(root);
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
          return ask(
            job.question,
            undefined,
            [],
            [{ member: input.member, question: job.question }],
            '接续自 ' + row.name,
          );
        }
        if (op === 'delegate') {
          if (
            !job.assignments?.length ||
            job.member !== 'main' ||
            job.assignments.some((a) => a.member === 'main')
          )
            throw Error('分工无效');
          return ask(
            job.assignments
              .map((a) => '@' + members.find((m) => m.id === a.member)?.name + ' ' + a.question)
              .join('，'),
            undefined,
            [],
            job.assignments,
            '林夏建议分工',
          );
        }
        if (op === 'review') {
          const p = active(),
            before = descriptor();
          if (!p || job.status !== 'completed' || job.review || reviews.has(job.id))
            throw Error('请先选择核对区域');
          await approve('独立只读助手', '核对事实与不确定处：' + row.text);
          if (
            reviews.has(job.id) ||
            disposed ||
            deleting ||
            job.review ||
            active()?.token !== p.token ||
            descriptor() !== before
          )
            throw Error('现场已变化');
          const c = new AbortController();
          const selected = currentModel();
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
                  active()?.token === p.token &&
                  !!(await host.validatePacket(id, p.token)),
                undefined,
                () => valid(),
                undefined,
                {
                  demo,
                  model: selected,
                  modelCurrent: () => modelCurrent(selected),
                  associate,
                  retire: (session) => pool.retire(session),
                },
              ),
            );
            c.signal.throwIfAborted();
            job.review = finalReply(review).text;
            await history.save(rows);
          } finally {
            clearTimeout(timer);
            reviews.delete(job.id);
            if (!busy()) model = resolveModel();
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
        await approve(row.name, text);
        await guard();
        if (
          runs.get(input.member) !== r ||
          r.controller.signal.aborted ||
          !valid() ||
          (!r.readOnly && restricted())
        )
          throw Error('任务或权限已变化');
        const selected = currentModel();
        if (op === 'queue') {
          if (r.queued) throw Error('已有排队请求');
          r.queued = { text, packet: active()?.token, epoch: generation };
          r.job.queued = true;
        } else {
          if (!selected.supportsSteer) throw Error('当前驱动不支持补充或改向，请使用排队');
          const turn = this.agents.getTimeline(r.sessionId)?.turns.at(-1);
          if (!turn?.turnId) throw Error('尚未开始回合');
          await this.agents.steer(r.sessionId, turn.turnId, text).catch((e) => {
            throw engineFailure(model.provider, e) ?? e;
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
        if (v !== 'text') {
          if (v === 'cloud' && (demo || !this.credentials())) throw Error('请先在设置中配置讯飞');
          if (v === 'local' && process.platform !== 'darwin')
            throw Error('Windows 暂不支持本机语音识别，请选择讯飞云端或使用文字');
          if (sidebar && !chat) throw Error('语音设置已关闭');
          if (!(await authorizeMicrophone(++audioEpoch))) return;
        }
        cancel();
        engine = v;
      }
      if ((op === 'choose' || op === 'target') && !voice && members.some((m) => m.id === v)) {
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
        });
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
        if (voice === session) {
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
        const result = await session.finish().catch((e) => {
          if (session === voice) throw e;
        });
        if (!result || session !== voice) return;
        cancel();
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
      if (op === 'approval' && (v === 'auto' || v === 'confirm')) meta.approval = v;
      if (['approval', 'engine', 'associate', 'speak', 'invite'].includes(op)) await persist();
      if (op === 'materials') readMaterials((v as { files: Upload[] }).files);
      if (op === 'ask' && !voice) {
        if (typeof v === 'string') await ask(v.trim());
        else {
          const input = v as { text: string; files?: Upload[] };
          await ask(input.text.trim(), undefined, readMaterials(input.files));
        }
      }
      if (
        op === 'version' &&
        !voice &&
        descriptor().capabilities.snapshotSwitchable &&
        !busy() &&
        typeof v === 'string'
      ) {
        await guard();
        await pool.drain(true);
        await persist();
        if (v === 'save' && descriptor().buildPreview) throw Error('未冻结构建不能保存对比点');
        if (v === 'save') await host.checkpoint(id, root, '讨论对比点');
        else if (v === 'latest' || v === 'working' || list.some((i) => i.key === v))
          await host.workspaceBinding.switchVersion(id, v === 'latest' ? 'working' : v);
        list = await versions();
      }
      if (op === 'crop') {
        const image = storedCrop(rows.find((r) => r.id === v)?.packet);
        if (image) post({ crop: { id: v, image: image.dataUrl } });
        return;
      }
      if (op === 'recall') {
        const p = rows.find((r) => r.id === v)?.packet;
        if (p) host.recallPacket(id, p);
      }
      if (['clear', 'area', 'locate'].includes(op))
        await host.roomProbe(id, op, members.find((m) => m.id === target)!.name);
      render();
    };
    let ready = false;
    this.actions.set(id, async (op, v) => {
      if (!ready || !live()) throw Error('请重新打开当前项目的讨论室后再试');
      try {
        await action(op, v);
      } catch (e) {
        if (['start', 'finish', 'pcm'].includes(op)) {
          if (transcript) post({ draft: transcript });
          cancel();
          engine = 'text';
          if (op === 'pcm' && live()) {
            error = '语音输入已中断，请改用文字或重新开启语音';
            render(false);
          }
          await persist();
        }
        throw e;
      } finally {
        if (op !== 'pcm') render(false);
      }
    });
    wc.ipc.on('room:action', (event, op, value) => {
      if (!ready || disposed || !valid() || event.senderFrame !== wc.mainFrame || typeof op !== 'string')
        return;
      if (chat && sidebar) return;
      void action(op, value).catch((e) => {
        if (wc.isDestroyed()) return;
        cancel();
        chat = true;
        post({ open: true });
        if (['ask', 'steer', 'queue'].includes(op) && typeof value === 'string') post({ draft: value });
        engineError = e instanceof RoomEngineError ? e : undefined;
        error = e?.name === 'AbortError' ? '已打断' : actionError(e);
        if (gate.blocked(root) && !error.includes('写后快照') && op !== 'acknowledge')
          error = '回合结果未知，请核对文件。旧进程退出前目录仍受保护。';
        if (['start', 'pcm', 'finish'].includes(op)) {
          engine = 'text';
          error = /讯飞|本地|麦克风|点名|有效文字|权限|选区/.test(error)
            ? error
            : '语音服务不可用，请使用文字';
        }
        render();
      });
    });
    wc.on?.('blur', () => {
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
    model = resolveModel();
    ready = true;
    render();
  }
}
