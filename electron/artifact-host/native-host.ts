import { androidGeometry, GeometryTracker } from '../artifacts/adapters/simulator-geometry.js';
import {openMobileStream} from './mobile-stream-bridge.js';
import {supported} from '../artifacts/native-diagnostics.js';
import { checkWindows, windowsPicker } from './windows-picker.js';
import { checkPicker, systemPicker } from './window-generation.js';
import { BrowserWindow, WebContentsView, nativeImage } from 'electron';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import {
  SourceGrants,
  simulators,
  simulatorFrame,
  confirmedCrop,
  type Source,
} from '../artifacts/adapters/native-surface.js';
import type { ArtifactViewHost } from './artifact-view-host.js';
import type { ArtifactEvidencePacket } from '../artifacts/evidence-types.js';
import { directoryGuard } from './room-turn.js';
const dir = fileURLToPath(new URL('./capture/', import.meta.url));
const unsupported = 'Windows 单窗口授权无效，请重新选择';
export class NativeHost {
  private epoch = 0;
  readonly grants = new SourceGrants();
  private views = new Map<string, { send: (state: unknown) => void; stop: () => void }>();
  constructor(private host: ArtifactViewHost) {}
  async list(cwd: string, platform: Source['platform']) {
    const epoch = this.epoch;
    const { rootPath } = await this.host.workspaceBinding.inspect(cwd);
    const guard = await directoryGuard(rootPath);
    let sources: Source[];
    if(platform==='desktop'&&process.platform==='darwin'){
      await checkPicker();
      const {systemPreferences}=await import('electron');
      if(systemPreferences && systemPreferences.getMediaAccessStatus('screen')!=='granted')throw Error('请先在系统设置允许屏幕录制');
    }
    if(platform==='ios'&&!supported(platform))throw Error('此平台不支持 iOS 模拟器，请使用 macOS 与 Xcode');
    if (platform !== 'desktop') sources = await simulators(platform);
    else if (process.platform === 'darwin') {
      sources = [
        {
          platform,
          id: 'window:0:0',
          name: '使用 macOS 系统选择器选择单个窗口',
          picker: true,
          transport: randomUUID(),
        },
      ];
    } else if (process.platform === 'win32') {
      await checkWindows();
      sources = [
        {
          platform,
          id: 'windows-bound-item',
          name: '选择 Windows 单窗口（需再次授权）',
          picker: true,
          transport: randomUUID(),
        },
      ];
    } else throw Error('此平台不支持窗口预览');
    if (this.epoch !== epoch) {
      throw Error('授权已失效，请重新选择');
    }
    return {
      sources: this.grants.issue(
        rootPath,
        sources.map((s) => ({
          ...s,
          geometry: s.platform==='android' ? (signal:AbortSignal) => androidGeometry(s,signal) : undefined,
          guard: async () => {
            await guard();
            if (epoch !== this.epoch) throw Error();
          },
        })),
      ),
    };
  }
  hide() {
    this.epoch++;
    for (const view of this.views.values()) {
      view.stop();
      view.send({ stop: '窗口已隐藏，需重新选择来源' });
    }
    this.grants.clear();
  }
  dispose(id: string) {
    this.views.get(id)?.stop();
    this.views.delete(id);
  }
  command(id: string, op: string, token?: string, value?: unknown) {
    const view = this.views.get(id);
    if (!view) return false;
    const p = this.host.evidenceService.getActivePacket(id);
    if (op === 'highlight' && p && token === p.token && p.selection.type === 'image-rect') {
      view.send({ highlight: p.screenshot?.dataUrl, note: '已确认的历史选区 · 点击图片返回' });
      return true;
    }
    if (['mode', 'cancel', 'clear'].includes(op)) view.send({ mode: op === 'mode' ? value : 'operate' });
    return false;
  }
  async mount(id: string, source: Source, signal: AbortSignal) {
    if (source.platform === 'desktop') {
      if (process.platform === 'win32') {
        if (
          !source.picker ||
          source.id !== 'windows-bound-item' ||
          !source.transport ||
          !source.valid ||
          !source.guard
        )
          throw Error(unsupported);
        await checkWindows();
      } else if (process.platform === 'darwin' && source.picker) await checkPicker();
      else throw Error('无法确认系统单窗口身份');
    }
    const host = this.host;
    const row = host.documents.rows.get(id)!;
    const d = row.descriptor;
    await source.guard?.();
    const guard = await directoryGuard(d.workspaceRoot);
    signal.throwIfAborted();
    const view = new WebContentsView({
      webPreferences: {
        partition: 'capture-' + randomUUID(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        preload: join(dir, 'bridge.cjs'),
      },
    });
    const wc = view.webContents;
    const trace = (phase: string) => {
      if (process.env.AHA_E2E_HIDE_WINDOW === '1')
        console.info('[capture-phase]', phase, Date.now(), wc.id, view.getVisible());
    };
    const send = (s: unknown) => {
      if (!wc.isDestroyed()) wc.send('capture:state', s);
    };
    let controller: AbortController | undefined,
      timer: ReturnType<typeof setTimeout> | undefined,
      pending = false,
      retired = false;
    let fps=5,limit=1200;
    let stream:Awaited<ReturnType<typeof openMobileStream>>|undefined;
    let fallback=false;
    let watchdog:ReturnType<typeof setInterval>|undefined;
    let verifying=false,held=false;
    let holdGeneration = 0;
    const geometry = new GeometryTracker();
    let frozenGeneration = 0;
    let displayedGeneration = -1;
    let request = 0;
    const sourceIdentity = JSON.stringify([source.platform,source.id,source.name,source.transport]);
    const authorized = () => !signal.aborted && sourceIdentity===JSON.stringify([source.platform,source.id,source.name,source.transport]);
    let readGeometry = source.geometry;
    let saving = false;
    const {systemPreferences} = await import('electron');
    const checkPermission = () => {
      if (source.platform === 'desktop' && process.platform === 'darwin' &&
          systemPreferences && systemPreferences.getMediaAccessStatus('screen') !== 'granted')
        throw Error('屏幕录制权限已撤销');
    };
    let rawSize='',displaySize='';
    const dimensions=(png:Buffer)=>png.readUInt32BE(16)+'x'+png.readUInt32BE(20);
    let frameTimer:ReturnType<typeof setTimeout>|undefined;
    const frameOut=(data:string,engine?:string)=>{
      if(!owns())return;
      const bytes=Buffer.from(data.slice(data.indexOf(',')+1),'base64');
      if(bytes.length<24)return fail('无效画面');
      const w=bytes.readUInt32BE(16),h=bytes.readUInt32BE(20);
      const scale=Math.min((limit===720?1280:1600)/w,limit/h,1);
      if(!w||!h||w*h>16777216)return fail('画面超限');
      if(scale<1){
        const image=nativeImage.createFromBuffer(bytes);
        if(image.isEmpty())return fail();
        data='data:image/png;base64,'+image.resize({width:Math.max(1,Math.floor(w*scale)),height:Math.max(1,Math.floor(h*scale))}).toPNG().toString('base64');
      }
      if (held) return;
      displaySize=dimensions(Buffer.from(data.slice(data.indexOf(',')+1),'base64'));
      displayedGeneration=geometry.geometryGeneration;
      send({frame:data,engine,geometryGeneration:displayedGeneration});
    };
    let expire: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(expire);
      retired = true;

      clearInterval(watchdog);stream?.close();
      clearTimeout(frameTimer);controller?.abort();
      controller = undefined;
      clearTimeout(timer);
      pending = false;
    };
    const fail = (reason = '授权过期、身份无法确认或来源已断开') => {
      stop();
      send({ stop: reason });
    };
    const owns = () =>
      !retired && authorized() &&
      !wc.isDestroyed() &&
      view.getVisible() &&
      host.documents.rows.get(id) === row &&
      this.views.get(id)?.stop === stop;
    const first = async () => {
      if (!owns() || !source.valid?.(d.workspaceRoot)) throw Error();
      await source.guard?.();
      await guard();
      if (!owns() || !source.valid(d.workspaceRoot)) throw Error();
    };
    let windows: ReturnType<typeof windowsPicker> | undefined;
    let authorizedFrame = false;
    let advance: (() => void) | undefined;
    const verify = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      if(!authorized()) throw Error();
      await source.guard?.();
      await guard();
      if (
        source.platform !== 'desktop' &&
        !(await simulators(source.platform, undefined, signal)).some(
          (s) => s.id === source.id && s.name === source.name && s.transport === source.transport,
        )
      )
        throw Error();
      signal.throwIfAborted();
      await source.guard?.();
      if(!authorized()) throw Error();
    };
    const checkGeometry = async (signal:AbortSignal) => {
      if(!readGeometry)return;
      const value=await readGeometry(signal);
      signal.throwIfAborted();
      const previous=geometry.geometryGeneration;
      if(geometry.observe(value)!==previous && owns()){
        request++;
        displayedGeneration=-1;
        rawSize=displaySize='';
        stream?.close();
        stream=undefined;
        if(row.mode==='area')host.documents.command(id,'cancel');
        if(held){
          fail('画面尺寸或方向已变化，请重新框选');
          throw Error('画面几何已变化');
        }
        send({stale:true,note:'画面尺寸或方向已变化，请等待新帧后重新框选'});
      }
    };
    const watch = async (c: AbortController) => {
      try {
        await verify(c.signal);
        if (!c.signal.aborted) timer = setTimeout(() => void watch(c), 1500);
      } catch {
        if (!c.signal.aborted) fail();
      }
    };
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.on('will-attach-webview', (e) => e.preventDefault());
    wc.session.setPermissionCheckHandler(() => false);
    wc.session.setPermissionRequestHandler((_sender, _permission, cb) => cb(false));
    wc.session.setDisplayMediaRequestHandler((_req, cb) => cb(null));
    const next = async (c: AbortController, initial = false) => {
      if (c.signal.aborted || held || pending || !view.getVisible()) return;
      pending = true;
      const ticket=++request, frameGeneration=geometry.geometryGeneration, hold=holdGeneration;
      const current=()=>ticket===request && controller===c && !c.signal.aborted && owns() &&
        !held && hold===holdGeneration && frameGeneration===geometry.geometryGeneration;
      try {
        await source.guard?.();
        await guard();
        if (!current()) return;
        if(fps===15&&source.platform==='android'&&!fallback){
          try{
            const validate=async()=>{await verify(c.signal);if(!owns()||(initial&&!source.valid?.(d.workspaceRoot)))throw Error()};
            await validate();
            if (!current()) return;
            if (!stream) {
              const size = dimensions(await simulatorFrame(source,c.signal,undefined,current));
              if (!current()) return;
              if (rawSize && rawSize !== size) return fail('原始尺寸变化，请重新选择');
              rawSize = size;
            }
            stream??=await openMobileStream(source,c.signal,validate);
            if (!current()) {
              stream.close();
              stream = undefined;
              return;
            }
            const png=await stream.frame();
            await validate();
            if(!current())return;
            clearTimeout(expire);
            frameOut('data:image/png;base64,'+png.toString('base64'),'scrcpy');
            return;
          }catch{
            stream?.close();stream=undefined;
            if(!current())return;
            fallback=true;fps=5;
            send({fallback:true,note:'低延迟流不可用，已回退 adb'});
          }
        }
        const b = await simulatorFrame(
          source,
          c.signal,
          undefined,
          () => current() && (!initial || !!source.valid?.(d.workspaceRoot)),
        );
        await guard();
        await verify(c.signal);
        if(!current())return;
        if(initial && !source.valid?.(d.workspaceRoot))throw Error();
        clearTimeout(expire);
        if (initial && !c.signal.aborted) trace('first-frame');
        if (!held && rawSize && rawSize !== dimensions(b)) return fail('原始尺寸变化，请重新选择');
        if (!held) rawSize=dimensions(b);
        if (!c.signal.aborted) frameOut('data:image/png;base64,'+b.toString('base64'),source.platform==='ios'?'simctl':'adb');
      } catch {
        if (current()) fail();
      } finally {
        if (controller === c) {
          pending = false;
          // Resume may have requested the next frame while this stale read was pending.
          if (!held && (ticket !== request || hold !== holdGeneration) && owns())
            timer = setTimeout(() => void next(c), Math.ceil(1000 / fps));
        }
      }
    };
    const save = async (input: unknown, c: AbortController) => {
      const generation = holdGeneration;
      const expectedSize = rawSize;
      const generationAtSelection = frozenGeneration;
      const sequence = row.sequence;
      if (!held || row.mode !== 'area' || (windows && !authorizedFrame)) throw Error();
      const assertCurrent = () => {
        checkPermission();
        if (!owns() || !held || c.signal.aborted || controller !== c || generation !== holdGeneration ||
            displayedGeneration!==generationAtSelection || generationAtSelection !== geometry.geometryGeneration || sequence !== row.sequence || row.mode !== 'area' || expectedSize !== rawSize) throw Error();
      };
      const validateSource = async () => {
        assertCurrent();
        await verify(c.signal);
        if(readGeometry) {
          await checkGeometry(AbortSignal.any([c.signal,AbortSignal.timeout(700)]));
          await verify(c.signal);
        } else if (source.platform !== 'desktop') {
          // simctl and adb expose the original pixel dimensions through the PNG header.
          const latest = await simulatorFrame(source, c.signal, undefined, () => {
            assertCurrent();
            return true;
          });
          const a = latest.readUInt32BE(16), b = latest.readUInt32BE(20);
          if (dimensions(latest) !== expectedSize ||
              Math.abs(a * height - b * width) > Math.max(a * height, b * width) * 0.02)
            throw Error('画面尺寸已变化');
          await verify(c.signal);
        }
        await windows?.verify();
        assertCurrent();
      };
      const { width, height, rect, png } = confirmedCrop.parse(input);
      if (!owns() || displaySize!==width+'x'+height) throw Error();
      const bytes = Buffer.from(png.split(',')[1], 'base64');
      if (
        bytes.length < 24 ||
        bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
        bytes.readUInt32BE(16) > 800 ||
        bytes.readUInt32BE(20) > 600
      )
        throw Error();
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) throw Error();
      const w = Math.round(width * rect.width),
        h = Math.round(height * rect.height),
        scale = Math.min(1, 800 / w, 600 / h);
      const size = image.getSize();
      if (
        w < 3 ||
        h < 3 ||
        size.width !== Math.max(1, Math.floor(w * scale)) ||
        size.height !== Math.max(1, Math.floor(h * scale))
      )
        throw Error();
      await validateSource();
      const snapshotId = (await host.workspaceBinding.captureCheckpoint(d.workspaceRoot, '确认画面选区'))
        .snapshot.snapshotId;
      await validateSource();
      const normalized = image.toPNG();
      const packet: ArtifactEvidencePacket = {
        schemaVersion: 1,
        sceneState:{platform:process.platform==='win32'?'windows':'macos',sourceKind:source.platform,orientation:width>height?'landscape':'portrait',...(source.platform!=='desktop'?{deviceName:source.name}:{})} satisfies import('../artifacts/evidence-types.js').NativeEvidenceMeta,
        createdAt: Date.now(),
        workspace: row.workspace,
        packetId: randomUUID(),
        token: randomUUID(),
        snapshotId,
        artifact: { artifactId: d.artifactId, title: d.title, entry: d.entry, kind: d.kind },
        label: d.title + ' · 已确认区域',
        selection: {
          type: 'image-rect',
          file: d.entry,
          normRect: rect,
          naturalWidth: width,
          naturalHeight: height,
        },
        excerpts: [],
        privacy: { verified: true, redacted: false },
        screenshot: {
          mime: 'image/png',
          dataUrl: 'data:image/png;base64,' + normalized.toString('base64'),
          sha256: createHash('sha256').update(normalized).digest('hex'),
          ...image.getSize(),
        },
      };
      assertCurrent();
      row.mode = 'operate';
      host.documents.publish(id, row, packet, '已保存确认区域');
      send({ note: '已保存确认区域' });
    };
    wc.ipc.on('capture:action', (event, op, value, shownGeneration) => {
      if (event.senderFrame !== wc.mainFrame) return;
      if (op === 'stop') {
        stop();
        if (row.mode === 'area' && host.documents.rows.get(id) === row) host.documents.command(id, 'cancel');
        return;
      }
      if (!view.getVisible()) return;
      if(op==='reselect'&&retired){
        host.requestSource(id);return;
      }
      if(op==='hold' && typeof value==='boolean'){
        holdGeneration++;
        if(value && source.platform!=='desktop' && (displayedGeneration!==geometry.geometryGeneration ||
            (shownGeneration!==undefined && shownGeneration!==displayedGeneration))){
          if(row.mode==='area')host.documents.command(id,'cancel');
          return fail('画面已变化，请等待新帧后重新框选');
        }
        if(value && !held) frozenGeneration=displayedGeneration;
        held=value;
        windows?.hold?.(value);
        if (held) {
          clearTimeout(frameTimer);
          stream?.close();
          stream = undefined;
        }
        return;
      }
      if(op==='quality'&&value&&[2,5,15].includes(value.fps)&&[720,1200].includes(value.height)){
        fps=source.platform==='ios'||fallback?Math.min(5,value.fps):value.fps;limit=value.height;
        if(fps!==15&&!pending){stream?.close();stream=undefined}
        return;
      }
      if (op === 'clear') {
        host.documents.command(id, 'cancel');
        return;
      }
      if (op === 'start' && retired) {
        fail();
        return;
      }
      if (op === 'start' && !controller && (source.platform !== 'desktop' || source.picker)) {
        trace('start');
        const c = (controller = new AbortController());
        void first()
          .then(async () => {
            if (c.signal.aborted) return;
            if (source.platform === 'desktop' && process.platform === 'darwin') {
              watchdog = setInterval(() => {
                try { checkPermission(); }
                catch { fail('屏幕录制权限已撤销，请重新授权'); }
              }, 500);
            }
            if(!source.picker){
              if(readGeometry){
                await verify(c.signal);
                await first();
                try {await checkGeometry(AbortSignal.any([c.signal,AbortSignal.timeout(700)]));}
                catch (e) {
                  c.signal.throwIfAborted();
                  if(!(e instanceof Error) || e.message!=='无可靠几何信息')throw e;
                  readGeometry=undefined;
                }
              }
              watchdog=setInterval(async()=>{
                if(verifying||c.signal.aborted)return;
                verifying=true;
                try{
                  const signal=AbortSignal.any([c.signal,AbortSignal.timeout(700)]);
                  await verify(signal);
                  await checkGeometry(signal);
                }
                catch{if(!c.signal.aborted)fail('来源已断开')}
                finally{verifying=false}
              },readGeometry?250:750);
              return next(c,true);
            }
            if (process.platform === 'win32') {
              windows = windowsPicker(c.signal, {
                catalog: (options) => {
                  if (owns() && !c.signal.aborted) send({ windows: options });
                  else stop();
                },
                authorize: async () => {
                  await first();
                  clearTimeout(expire);
                },
                frame: (frame) => {
                  if (!owns() || c.signal.aborted) return;
                  authorizedFrame = true;
                  frameOut(frame);
                },
                fail,
              });
              advance = () => windows?.next();
              timer = setTimeout(() => void watch(c), 1500);
              return;
            }
            const excluded = BrowserWindow.getAllWindows().map((w) => w.getMediaSourceId().split(':')[1]);
            advance = systemPicker(
              excluded,
              c.signal,
              async () => {
                await first();
                clearTimeout(expire);
              },
              (frame) => {
                if (owns() && !c.signal.aborted) frameOut(frame);
              },
              fail,
            );
            timer = setTimeout(() => void watch(c), 1500);
          })
          .catch(() => {
            if (!c.signal.aborted) fail();
          });
      }
      if (op === 'choose' && windows && controller && owns()) {
        const picker = windows;
        void first()
          .then(() => {
            if (owns() && picker === windows) picker.choose(value);
          })
          .catch(() => {
            if (!retired) fail();
          });
      }
      if(op==='next'&&source.picker&&controller&&owns()){
        clearTimeout(frameTimer);frameTimer=setTimeout(()=>{if(owns()&&!held)advance?.()},Math.ceil(1000/fps));
      }
      if (op === 'next' && controller && !pending && source.platform !== 'desktop') {
        const current = controller;
        clearTimeout(timer);
        timer = setTimeout(() => void next(current), Math.ceil(1000/fps));
      }
      if (op === 'confirm' && controller && !saving) {
        saving = true;
        const generation = holdGeneration;
        void save(value, controller).catch(() => {
          if (!owns() || generation !== holdGeneration) return;
          host.documents.command(id, 'cancel');
          fail('来源、尺寸或选区无法确认，未保存，请重新选择');
        }).finally(() => {
          saving = false;
          if (owns() && generation === holdGeneration) send({selectionFinished:true});
        });
      }
    });
    const dispose = () => {
      stop();
      if (!wc.isDestroyed()) {
        wc.session.setDisplayMediaRequestHandler(null);
        wc.close();
      }
    };
    signal.addEventListener('abort', dispose, { once: true });
    wc.once('render-process-gone', () => host.dispose(id));
    wc.once('destroyed', () => {
      stop();
      this.views.delete(id);
    });
    try {
      await wc.loadFile(join(dir, 'index.html'));
      signal.throwIfAborted();
      this.views.set(id, { send, stop });
      host.layers.mount(id, view, () => {
        stop();
        send({ stop: '预览已隐藏，已停止' });
      });
      expire = setTimeout(
        () => {
          if (!retired) {
            trace('expired');
            fail();
          }
        },
        Math.max(0, (source.expires ?? 0) - Date.now()),
      );
      expire.unref();
      send({
        kind: source.picker ? (process.platform === 'win32' ? 'windows' : 'picker') : source.platform,
        name:
          source.picker && process.platform === 'darwin'
            ? '系统单窗口（macOS 15+，仅选择时检查标题）'
            : source.name,
      });
    } catch (e) {
      if (!wc.isDestroyed()) dispose();
      throw e;
    } finally {
      signal.removeEventListener('abort', dispose);
    }
  }
}
