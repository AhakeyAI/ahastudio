import { centeredRoom, firstSurface } from './room-state-service.js';
import { buildReader, inspectBuildIndex, outputs, buildNotice, historyNotice } from '../artifacts/build-preview.js';
import { ROOM_HISTORY_LIMIT } from '../artifacts/room-versions.js';
import { workspaceKey } from '../snapshots/snapshot-manager.js';
import { NativeHost } from './native-host.js';
import { nativeDescriptor } from '../artifacts/adapters/native-surface.js';
import type { TerminalProgramAdapter } from '../artifacts/adapters/terminal-program-adapter.js';
import { DocumentHost } from './document-host.js';
import { documentDescriptor } from '../artifacts/adapters/code-media-adapter.js';
import { WebContentsView, nativeImage, type BrowserWindow } from 'electron';
import { mkdir, mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { localUrl, webDescriptor } from '../artifacts/adapters/web-surface-adapter.js';
import type { ArtifactSurfaceRegistry } from '../artifacts/registry.js';
import { type ArtifactWorkspaceBinding, RefreshDeferred } from '../artifacts/workspace-binding.js';
import type { PreparedArtifact } from '../artifacts/surface-types.js';
import { ArtifactEvidenceService } from '../artifacts/evidence-service.js';
import { bounded } from '../artifacts/probe-guard.js';
import { StageLayerHost } from './stage-layer-host.js';
import { WebProbeController, type ProbeState } from './web-probe-controller.js';

type Policy = (() => boolean) & { owns?: () => boolean; canPreviewBuild?: () => boolean };
type Entry = { prepared: PreparedArtifact; view: WebContentsView; probe: WebProbeController };
type Request = {
  cwd: string;
  kind: PreparedArtifact['descriptor']['kind'];
  entry: string;
  snapshotId?: string;
};

function isolate(view: WebContentsView, prepared: PreparedArtifact) {
  const wc = view.webContents;
  const session = wc.session;
  const origin = new URL(prepared.url).origin;
  const allowed = (input: string) => {
    const url = localUrl(input);
    return !!url && (!prepared.accessKey || url.origin === origin);
  };
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-frame-navigate', (e) => {
    if (!allowed(e.url)) e.preventDefault();
  });
  wc.on('will-redirect', (e) => {
    if (!allowed(e.url)) e.preventDefault();
  });
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  session.on('will-download', (e) => e.preventDefault());
  session.webRequest.onBeforeRequest((d, cb) => {
    const inline =
      d.resourceType !== 'mainFrame' &&
      (d.url.startsWith('data:') || d.url.startsWith('blob:' + origin + '/'));
    const localSocket =
      !prepared.accessKey &&
      d.resourceType === 'webSocket' &&
      d.url.startsWith('ws:') &&
      allowed('http:' + d.url.slice(3));
    cb({ cancel: !inline && !localSocket && !allowed(d.url) });
  });
  if (prepared.accessKey)
    session.webRequest.onBeforeSendHeaders((d, cb) => {
      if (allowed(d.url)) d.requestHeaders['X-Aha-Preview'] = prepared.accessKey!;
      cb({ requestHeaders: d.requestHeaders });
    });
  wc.once('destroyed', () => {
    // A service worker can outlive its page. Keep the retired partition closed.
    session.webRequest.onBeforeRequest((_details, cb) => cb({ cancel: true }));
    void session.closeAllConnections().catch(() => {});
    void session.clearStorageData().catch(() => {});
    session.webRequest.onBeforeSendHeaders(null);
  });
}

export class ArtifactViewHost {
  readonly native = new NativeHost(this);
  readonly documents: DocumentHost;
  readonly layers: StageLayerHost;
  private policies = new Map<string, Policy>();
  requestSource(instanceId:string){
    if(!this.win.isDestroyed())this.win.webContents.send('artifact-probe:state',{instanceId,reselect:true});
  }
  roomState(instanceId:string, state:unknown) {
    if (!this.win.isDestroyed() && !this.win.webContents.isDestroyed())
      this.win.webContents.send('artifact-room:state', {instanceId,state});
  }
  roomVisibility(instanceId: string, roomOpen: boolean) {
    if (!this.win.isDestroyed() && !this.win.webContents.isDestroyed())
      this.win.webContents.send('artifact-probe:state', { instanceId, roomOpen });
  }
  ownsRoom(id: string) {
    const p = this.policies.get(id);
    return !!p && (p.owns?.() ?? true);
  }
  roomReadOnly(id: string) {
    return this.policies.get(id)?.() ?? true;
  }
  private historical = new Set<string>();
  isHistorical(id: string) {
    return this.historical.has(id);
  }
  private centered = new Map<string, PreparedArtifact['descriptor']>();
  private detached = new Map<string, string>();
  detachedCwd(id: string) {
    return this.detached.get(id);
  }
  // The descriptor identifies the archived conversation. Never give the CLI
  // its unavailable (possibly replaced) path or a previous writable thread.
  async openDetached(runtime: string, unavailableRoot: () => string) {
    const root = unavailableRoot();
    await mkdir(runtime, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(await realpath(runtime), 'room-readonly-'));
    const owns = () => {
      try { return unavailableRoot() === root; } catch { return false; }
    };
    try {
      if (!owns() || this.centered.size >= 32) throw Error('请重新打开项目');
      const result = this.registerCentered(root, Object.assign(() => true, { owns }));
      this.detached.set(result.instanceId, cwd);
      return result;
    } catch (error) {
      await rmdir(cwd).catch(() => {});
      throw error;
    }
  }
  async openCentered(cwd: string) {
    const policy = this.bindPolicy(cwd);
    const { rootPath } = await this.workspaceBinding.inspect(cwd);
    if (!policy.canPreviewBuild?.() || this.centered.size >= 32) throw Error('请先切换到已绑定的项目');
    return this.registerCentered(rootPath, policy);
  }
  private registerCentered(rootPath: string, policy: Policy) {
    const instanceId = randomUUID();
    const descriptor = centeredRoom(rootPath);
    this.centered.set(instanceId, descriptor);
    this.policies.set(instanceId, policy);
    return {
      instanceId,
      descriptor,
      url: '',
      sceneRestored: false,
      state: { ready: true, mode: 'operate', packet: null, note: '' },
    };
  }
  async promote(id: string, visible: () => boolean, bind?: (target: PreparedArtifact['descriptor']) => Promise<boolean>) {
    const room = this.centered.get(id);
    if (this.detached.has(id) || !room || !visible() || !this.ownsRoom(id)) return false;
    const cwd = room.workspaceRoot;
    const target = firstSurface((await this.detect(cwd)).artifacts);
    if (!target || !visible() || this.centered.get(id) !== room || !this.ownsRoom(id)) return false;
    const result = await this.open({ cwd, kind: target.kind, entry: target.entry }, id);
    if (this.centered.get(id) !== room || !this.ownsRoom(id) ||
        (result.instanceId !== undefined && result.instanceId !== id) ||
        result.descriptor.workspaceRoot !== cwd || target.workspaceRoot !== cwd ||
        result.descriptor.kind !== target.kind || result.descriptor.entry !== target.entry ||
        result.descriptor.artifactId !== target.artifactId) {
      this.dispose(id);
      return false;
    }
    // Keep the unbound descriptor authoritative until opening succeeds and
    // the host has checked the candidate against this room and its siblings.
    if (bind) {
      let accepted = false;
      try {
        accepted = visible() && await bind(result.descriptor);
      } finally {
        if (!accepted && this.centered.get(id) === room) this.disposeSurface(id);
      }
      if (!accepted || this.centered.get(id) !== room || !this.ownsRoom(id)) return false;
    }
    this.centered.delete(id);
    this.win.webContents.send('artifact-probe:state', {
      instanceId: id,
      ...result.state,
      versionResult: result,
    });
    return result.descriptor;
  }
  private docs = new Map<string, PreparedArtifact>();
  private instances = new Map<string, Entry>();
  private pending = new Map<string, { controller: AbortController; automatic: boolean }>();
  readonly evidenceService = new ArtifactEvidenceService();
  constructor(
    private win: BrowserWindow,
    readonly workspaceBinding: ArtifactWorkspaceBinding,
    private registry: ArtifactSurfaceRegistry,

    cache: string,
    readonly terminals: TerminalProgramAdapter,
    private bindPolicy: (cwd: string) => Policy = () => () => true,
  ) {
    this.documents = new DocumentHost(win, this.workspaceBinding, this.evidenceService, cache, terminals);
    this.workspaceBinding.bindSwitcher(async (id, version, canMount, beforeMount) => {
      const result = await this.switchVersion(id, version, canMount, beforeMount);
      if (!win.isDestroyed())
        win.webContents.send('artifact-probe:state', {
          instanceId: id,
          ...result.state,
          versionResult: result,
        });
      return result;
    });
    this.layers = new StageLayerHost(win);
    const leave = () => this.native.hide();
    win.on?.('hide', leave);
    win.on?.('minimize', leave);
    win.once('closed', () => this.disposeAll());
    win.webContents.on('render-process-gone', () => this.disposeAll());
    win.webContents.on('did-start-navigation', (e) => {
      if (e.isMainFrame && !e.isSameDocument) this.disposeAll();
    });
  }
  probeBridge(id: string) {
    const row = this.instances.get(id);
    if (!row) throw new Error('产物视图已关闭');
    return row.probe;
  }
  recallPacket(id: string, packet: import('../artifacts/evidence-types.js').ArtifactEvidencePacket) {
    if (packet.buildPreview) throw Error(historyNotice);
    if (packet.artifact.artifactId !== this.descriptor(id).artifactId) throw Error('请先打开对应产物');
    this.win.webContents.send('artifact-probe:state', { instanceId: id, roomRecall: packet });
  }
  roomThumbnail(image: NonNullable<import('../artifacts/evidence-types.js').ArtifactEvidencePacket['screenshot']>) {
    const preview = nativeImage.createFromDataURL(image.dataUrl);
    if (preview.isEmpty()) return;
    const scale = Math.min(1, 132 / image.width, 72 / image.height);
    return preview.resize({
      width: Math.max(1, Math.round(image.width * scale)),
      height: Math.max(1, Math.round(image.height * scale)),
    }).toDataURL();
  }
  async validatePacket(id: string, token: string) {
    return this.documents.rows.has(id)
      ? this.documents.command(id, 'validate', token)
      : this.probeBridge(id).validate(token);
  }
  async roomProbe(id: string, op: string, badgeName: string) {
    const token = this.evidenceService.getActivePacket(id)?.token;
    const value = { agent: true, badgeName };
    this.native.command(
      id,
      op === 'area' ? 'mode' : op === 'clear' ? 'clear' : 'highlight',
      token,
      op === 'area' ? 'area' : value,
    );
    if (this.documents.rows.has(id))
      return this.documents.command(
        id,
        op === 'area' ? 'mode' : op === 'clear' ? 'clear' : 'highlight',
        token,
        op === 'area' ? 'area' : value,
      );
    const probe = this.probeBridge(id);
    return op === 'area'
      ? probe.setMode('area')
      : op === 'clear'
        ? probe.cancel()
        : token && probe.highlight(token, value);
  }
  descriptor(id: string) {
    const d =
      this.centered.get(id) ??
      this.instances.get(id)?.prepared.descriptor ??
      this.documents.rows.get(id)?.descriptor;
    if (!d) throw Error('产物已关闭');
    return d;
  }
  async versions(cwd: string, id?: string, storedOnly = false) {
    const { rootPath } = await this.workspaceBinding.inspect(cwd);
    const d = id ? this.descriptor(id) : null;
    if (d && d.workspaceRoot !== rootPath) throw Error('项目已切换');
    if (storedOnly && d?.kind === 'terminal-cli') {
      // A base may be older than the archive page or shared by several captures.
      // Only the instance's retained frames determine membership and recency.
      const frames = this.terminals.frameHistory(d);
      const labels = await this.workspaceBinding.snapshots.snapshotLabels(rootPath, frames.map(f => f.snapshotId));
      const snapshots = frames.map(({ frameId, snapshotId, createdAt }, i) => {
        const base = labels.get(snapshotId);
        return {
          snapshotId: frameId,
          createdAt,
          label: (base?.label || '终端定格') + ' · 帧 ' + (i + 1),
          pinned: base?.pinned ?? 0,
        };
      });
      return { workspaceId: workspaceKey(rootPath), snapshots: snapshots.reverse() };
    }
    // A stored snapshot matching the live preview does not consume a history slot.
    const entry = d?.entry;
    const list = storedOnly
      ? await this.workspaceBinding.snapshots.storedVersions(rootPath, entry ? ROOM_HISTORY_LIMIT + 1 : undefined,
          entry, id && this.isHistorical(id) ? d?.snapshotId : undefined)
      : await this.workspaceBinding.listVersions(rootPath);
    const snapshots =
      d?.kind === 'terminal-cli'
        ? list.snapshots.flatMap((s) =>
            this.terminals.frameHistory(d)
              .filter(frame => frame.snapshotId === String(s.snapshotId))
              .map(({ frameId, createdAt }, i) => ({
                ...s,
                snapshotId: frameId,
                createdAt,
                label: String(s.label) + ' · 帧 ' + (i + 1),
              })))
        : list.snapshots;
    // Trim by recency before the room applies pin ordering. The workbench keeps its existing sort.
    if (storedOnly) return { ...list, snapshots };
    return { ...list, snapshots: snapshots.sort((a, b) => Number(b.pinned) - Number(a.pinned)) };
  }
  async checkpoint(id: string, cwd: string, label: string, scene?: Record<string, unknown>) {
    const d = this.descriptor(id);
    const { rootPath } = await this.workspaceBinding.inspect(cwd);
    if (d.buildPreview) throw Error(historyNotice);
    const native=['mobile-simulator','native-window'].includes(d.kind);
    if (rootPath !== d.workspaceRoot || (!d.capabilities.snapshotSwitchable && !native))
      throw Error('该产物不能保存对比点');
    const frame = d.kind === 'terminal-cli' ? await this.terminals.frame(d) : null;
    const currentScene = (await this.instances.get(id)?.probe.readScene()) ?? scene;
    if (this.descriptor(id) !== d) throw Error('产物已切换');
    const version =
      d.snapshotId === 'working'
        ? (await this.workspaceBinding.captureCheckpoint(rootPath, label)).snapshot.snapshotId
        : frame
          ? this.terminals.baseVersion(d)
          : d.snapshotId;
    if (!frame) await this.workspaceBinding.snapshots.savePreview(rootPath, version, label);
    await this.workspaceBinding.snapshots.pin(rootPath, version, true);
    if (frame) return { snapshotId: this.terminals.freeze(d, version, frame) };
    if (currentScene) this.workspaceBinding.saveScene(d.artifactId, version, currentScene);
    return { snapshotId: version };
  }
  async detect(cwd: string, localUrls?: string[], snapshotId?: string, folderChoice = false) {
    const { rootPath } = await this.workspaceBinding.inspect(cwd);
    const manager = this.workspaceBinding.snapshots;
    if (snapshotId && snapshotId !== 'working') {
      const files = Object.keys((await manager.openSnapshotFiles(rootPath, snapshotId)).entries);
      const list = await this.registry.detect({ workspaceRoot: rootPath, files });
      return {
        artifacts: list
          .filter((d) => d.kind !== 'terminal-cli' || this.terminals.has(d, snapshotId))
          .map((d) => ({ ...d, snapshotId })),
      };
    }
    const { baseSnapshotId, entries } = await manager.status(rootPath);
    const files = new Set(
      baseSnapshotId ? Object.keys((await manager.openSnapshotFiles(rootPath, baseSnapshotId)).entries) : [],
    );
    for (const row of entries) row.status === 'deleted' ? files.delete(row.path) : files.add(row.path);
    const policy = this.bindPolicy(rootPath);
    const authorized = () => policy.canPreviewBuild?.() ?? false;
    const builds: PreparedArtifact['descriptor'][] = [];
    if (folderChoice || authorized())
      for (const name of outputs) {
        const entry = name + '/index.html';
        if (files.has(entry)) continue;
        try {
          if (folderChoice) await inspectBuildIndex(rootPath, name);
          else {
            const reader = await buildReader(rootPath, entry, authorized);
            await reader.read(reader.page);
          }
          builds.push({
            ...webDescriptor(rootPath, 'web-static', entry),
            buildPreview: buildNotice,
            sourceMode: 'workspace-build-readonly' as const,
            frozen: false,
          });
        } catch {
          /* Absent and inaccessible outputs are never offered. */
        }
      }
    return {
      artifacts: [
        ...(await this.registry.detect({ workspaceRoot: rootPath, files: [...files], localUrls })),
        ...builds,
      ],
    };
  }
  // Capture the gesture, not just the packet. A drag or a pending read may
  // already own the old mount before a packet is available.
  refreshGuard(id: string) {
    const row = this.documents.rows.get(id);
    if (row) {
      const { sequence, mountId } = row;
      return () => this.documents.rows.get(id) === row && row.mountId === mountId &&
        row.sequence === sequence && row.mode === 'operate' && !row.draft &&
        row.reading === undefined && !row.confirmed && !this.evidenceService.getActivePacket(id);
    }
    const view = this.instances.get(id);
    const gesture = view?.probe.selectionGesture;
    return () => !!view && this.instances.get(id) === view && gesture !== undefined &&
      view.probe.selectionGesture === gesture && !this.evidenceService.getActivePacket(id);
  }

  async switchVersion(id: string, snapshotId: string, canMount?: () => boolean, beforeMount?: () => Promise<void>) {
    const doc = this.documents.rows.get(id)?.descriptor;
    if (doc && !doc.capabilities.snapshotSwitchable) throw Error('外部画面不能切换版本');
    if (doc) return this.open({ cwd: doc.workspaceRoot, kind: doc.kind, entry: doc.entry, snapshotId }, id, undefined, canMount, beforeMount);
    const previous = this.instances.get(id);
    if (
      !previous ||
      !previous.prepared.descriptor.capabilities.snapshotSwitchable ||
      previous.prepared.descriptor.kind !== 'web-static'
    )
      throw new Error('无法切换版本');
    if (previous.prepared.descriptor.buildPreview && snapshotId !== 'working') throw Error(historyNotice);
    const { workspaceRoot, entry } = previous.prepared.descriptor;
    return this.open({ cwd: workspaceRoot, entry, kind: 'web-static', snapshotId }, id, undefined, canMount, beforeMount);
  }
  async open(input: Request, id: string = randomUUID(), demo?: Buffer, canMount?: () => boolean,
    beforeMount?: () => Promise<void>) {
    if (
      !this.instances.has(id) &&
      !this.documents.rows.has(id) &&
      this.documents.rows.size + this.instances.size + this.pending.size >= 64
    )
      throw new Error('请先关闭不使用的产物标签');
    const loading = this.pending.get(id);
    // An explicit version choice takes priority over an uncommitted poll.
    if (loading) {
      if (!loading.automatic || canMount) throw new Error('正在加载产物');
      loading.controller.abort(new RefreshDeferred());
    }
    const bound = this.documents.rows.get(id)?.descriptor;
    const policy: Policy = demo ? () => true : (this.policies.get(id) ?? this.bindPolicy(input.cwd));
    const adapter = this.registry.forKind(input.kind);
    const controller = new AbortController();
    this.pending.set(id, { controller, automatic: !!canMount });
    const previous = this.instances.get(id);
    let prepared: PreparedArtifact | undefined;
    let terminal: PreparedArtifact['descriptor'] | undefined;
    let view: WebContentsView | undefined;
    try {
      const scene = await previous?.probe.readScene().catch(() => null);
      const inspected = demo
        ? { rootPath: input.cwd, kind: 'folder' as const, gitState: 'none' as const }
        : await this.workspaceBinding.inspect(input.cwd);
      const workspace = { ...inspected, workspaceId: workspaceKey(inspected.rootPath) };
      const source =
        input.kind === 'native-window' || input.kind === 'mobile-simulator'
          ? this.native.grants.take(workspace.rootPath, input.entry, input.kind)
          : null;
      const descriptor = source
        ? nativeDescriptor(workspace.rootPath, source, input.entry)
        : input.kind === 'web-static' || input.kind === 'web-local-server'
          ? webDescriptor(workspace.rootPath, input.kind, input.entry)
          : input.kind === 'terminal-cli'
            ? bound?.kind === 'terminal-cli' &&
              bound.workspaceRoot === workspace.rootPath &&
              bound.entry === input.entry
              ? bound
              : await this.terminals.bind(workspace.rootPath, input.entry, id)
            : documentDescriptor(workspace.rootPath, input.kind, input.entry);
      if (descriptor.kind === 'terminal-cli' && !bound) terminal = descriptor;
      prepared = await adapter.prepare(descriptor, {
        snapshotId: input.snapshotId ?? 'working',
        signal: controller.signal,
        demo,
        authorized: () => policy.canPreviewBuild?.() ?? false,
      });
      controller.signal.throwIfAborted();
      if (canMount && !canMount()) throw new RefreshDeferred();
      this.policies.set(id, policy);
      const applyVersion = () => {
        if (!demo && input.snapshotId && input.snapshotId !== 'working') this.historical.add(id);
        else this.historical.delete(id);
      };
      if (source) {
        const result = this.documents.mount(id, descriptor, workspace);
        try {
          await this.native.mount(id, source, controller.signal);
          return result;
        } catch (e) {
          this.documents.dispose(id);
          throw e;
        }
      }
      if (descriptor.renderHost !== 'web-contents-view') {
        if (beforeMount) {
          await beforeMount();
          controller.signal.throwIfAborted();
        }
        const old = this.docs.get(id);
        const result = this.documents.mount(id, prepared.descriptor, workspace);
        applyVersion();
        this.docs.set(id, prepared);
        if (old) void adapter.dispose(old.instanceId);
        return result;
      }
      view = new WebContentsView({
        webPreferences: {
          partition: 'artifact-' + randomUUID(),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          disableDialogs: true,
        },
      });
      view.setVisible(false);
      isolate(view, prepared);
      const wc = view.webContents;
      let current: ProbeState | undefined;
      const publish = (state: ProbeState) => {
        current = state;
        if (
          this.instances.get(id)?.view !== view ||
          this.win.isDestroyed() ||
          this.win.webContents.isDestroyed()
        )
          return;
        this.evidenceService.publish(id, state.packet, state.error);
        this.win.webContents.send('artifact-probe:state', { instanceId: id, ...state });
      };
      const probe = new WebProbeController(
        wc,
        prepared.descriptor,
        workspace,
        publish,
        prepared.url,
        prepared.verifyPage,
      );
      const abort = () => {
        if (!wc.isDestroyed()) wc.close();
      };
      controller.signal.addEventListener('abort', abort, { once: true });
      wc.once('render-process-gone', () => {
        if (this.instances.get(id)?.view === view) {
          this.dispose(id);
          if (!this.win.isDestroyed())
            this.win.webContents.send('artifact-probe:state', {
              instanceId: id,
              ready: false,
              mode: 'operate',
              packet: null,
              error: '页面进程已退出，请重新打开',
            });
        }
      });
      // Keep the committed document URL even when startup scripts immediately
      // replace it with a virtual route that the preview server never served.
      let documentUrl = prepared.url;
      wc.on('did-start-navigation', (e) => {
        if (e.isMainFrame && !e.isSameDocument)
          probe.reset({ preservePacket: probe.sameOrigin(e.url) });
      });
      wc.on('did-navigate', (_event, url) => { documentUrl = url; });
      await bounded(wc.loadURL(prepared.url), 15000);
      await prepared.verifyPage?.(documentUrl);
      await probe.attach(documentUrl);
      const saved = this.workspaceBinding.scene(descriptor.artifactId, prepared.descriptor.snapshotId);
      const target =
        saved && typeof saved.left === 'number' && typeof saved.top === 'number'
          ? { left: saved.left, top: saved.top }
          : scene;
      const sceneRestored = !!target && (await probe.restoreScene(target).catch(() => false));
      controller.signal.throwIfAborted();
      if (wc.isDestroyed() || this.win.isDestroyed()) throw new Error('产物视图已关闭');
      wc.on('did-finish-load', () => void probe.attach(documentUrl));
      wc.on('did-fail-load', (_event, code, _message, url, main) => {
        if (main && code !== -3)
          probe.reset({ preservePacket: probe.sameOrigin(url), error: '页面加载失败，请重新打开' });
      });
      // Web previews have additional asynchronous navigation and scene restore.
      if (canMount && !canMount()) throw new RefreshDeferred();
      if (beforeMount) {
        await beforeMount();
        controller.signal.throwIfAborted();
        if (wc.isDestroyed() || this.win.isDestroyed()) throw Error('产物视图已关闭');
      }
      previous?.probe.reset();
      // Detach the old lease before closing the old view. Its destroyed hook may run synchronously.
      this.instances.delete(id);
      this.layers.mount(id, view);
      applyVersion();
      this.instances.set(id, { view, prepared, probe });
      wc.once('destroyed', () => {
        if (this.instances.get(id)?.view === view) this.dispose(id);
      });
      if (current) publish(current);
      if (previous) void adapter.dispose(previous.prepared.instanceId);
      return {
        instanceId: id,
        descriptor: prepared.descriptor,
        url: prepared.url,
        sceneRestored,
        state: current,
      };
    } catch (error) {
      if (terminal) this.terminals.unbind(terminal);
      if (view && !view.webContents.isDestroyed()) view.webContents.close();
      if (!previous && !bound && !this.centered.has(id)) this.policies.delete(id);
      if (prepared) await adapter.dispose(prepared.instanceId);
      if (controller.signal.reason instanceof RefreshDeferred) throw controller.signal.reason;
      throw error;
    } finally {
      if (this.pending.get(id)?.controller === controller) this.pending.delete(id);
    }
  }
  dispose(id: string) {
    const cwd = this.detached.get(id);
    if (cwd) {
      this.detached.delete(id);
      void rmdir(cwd).catch(() => {});
    }
    this.historical.delete(id);
    this.centered.delete(id);
    this.policies.delete(id);
    this.disposeSurface(id);
  }
  private disposeSurface(id: string) {
    const doc = this.docs.get(id);
    if (doc) {
      if (doc.descriptor.kind === 'terminal-cli') this.terminals.unbind(doc.descriptor);
      void this.registry.forKind(doc.descriptor.kind).dispose(doc.instanceId);
      this.docs.delete(id);
    }
    this.pending.get(id)?.controller.abort();
    this.native.dispose(id);
    this.documents.dispose(id);
    const row = this.instances.get(id);
    if (!row) {
      this.layers.unmount(id);
      return;
    }
    row.probe.reset();
    this.instances.delete(id);
    this.evidenceService.publish(id, null);
    this.layers.unmount(id);
    void this.registry.forKind(row.prepared.descriptor.kind).dispose(row.prepared.instanceId);
  }
  disposeAll() {
    this.native.hide();
    for (const id of new Set([
      ...this.centered.keys(),
      ...this.documents.rows.keys(),
      ...this.pending.keys(),
      ...this.instances.keys(),
    ]))
      this.dispose(id);
    this.layers.dispose();
    this.layers.setOverlayHidden(false);
  }
}
