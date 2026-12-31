import {
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  nativeImage,
  session,
  shell,
  type BrowserWindow,
  type Session,
} from 'electron';
import { writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { AgentPreview, type BrowserOwner } from '../browser/agent-preview.js';
import { BrowserSurface } from '../browser/surface.js';
import { ElementPicker } from '../browser/element-picker.js';
import { decodeMarkup } from '../browser/markup.js';
import { startEgress } from '../browser/egress.js';
import { destination, devOrigin, devResource, localHost, permitted } from '../browser/navigation.js';
import { fromTopFrame, isStateIpcStopping } from './validators.js';

const dimension = z.number().int().min(0).max(32000);
const command = z.strictObject({
  id: z.string().uuid(),
  action: z.enum([
    'revoke',
    'navigate',
    'wake',
    'show',
    'hide',
    'close',
    'back',
    'forward',
    'refresh',
    'stop',
    'inactive',
    'zoom',
    'find',
    'next',
    'previous',
    'end',
    'external',
    'clear',
    'focus',
    'capture',
    'pick',
    'cancel-pick',
    'selection',
    'review-selection',
    'discard-feedback',
    'listen',
    'mute',
    'clear-errors',
    'copy-image',
    'copy-selection',
    'save-image',
  ]),
  url: z.string().max(4096).optional(),
  sessionId: z.string().min(1).max(200).optional(),
  instance: z.number().int().positive().optional(),
  documentId: z.number().int().nonnegative().optional(),
  request: z.string().uuid().optional(),
  keys: z.array(z.number().int().positive().safe()).max(6).optional(),
  note: z.boolean().optional(),
  selectionText: z.string().min(1).max(40000).optional(),
  notes: z.number().int().min(0).max(6).optional(),
  png: z.string().max(14_000_000).optional(),
  cwd: z.string().max(1024).optional(),
  engine: z.enum(['google', 'bing', 'off']).optional(),
  value: z.number().min(0.25).max(4).optional(),
  device: z.strictObject({ width: dimension.min(240).max(3000), height: dimension.min(240).max(3000) }).optional(),
  bounds: z.strictObject({ x: dimension, y: dimension, width: dimension, height: dimension }).optional(),
});
type Command = z.infer<typeof command>;
interface Tab {
  sessionId?: string;
  boundAt: number;
  cwd: string;
  surface: BrowserSurface;
  picker: ElementPicker;
  key: string;
  url: string;
  error?: string;
  matches?: string;
  retries: number;
  timer?: NodeJS.Timeout;
  edited: boolean;
  downloads: number;
  touched: number;
  findId?: number;
}

export function registerBrowser(deps: {
  window: () => BrowserWindow | null;
  enabled: () => boolean;
  protectedPorts: () => number[];
  owner: (sessionId: string) => BrowserOwner | null;
  verificationEnabled: () => boolean;
}) {
  const tabs = new Map<string, Tab>();
  const partitions = new Map<string, Session>();
  /** Pages closed to save memory. Addresses stay in memory only: the workspace file keeps the origin alone. */
  const asleep = new Map<string, { url: string; history: Electron.RestoreOptions }>();
  let network: Promise<Awaited<ReturnType<typeof startEgress>>> | undefined;
  let shown = '';
  let generation = 0;
  let clearing = false;
  const send = (event: unknown) => {
    const win = deps.window();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('browser:event', event);
  };
  const action = (id: string, name: string, url?: string) => send({ id, action: name, url });
  function close(id: string) {
    asleep.delete(id);
    const tab = tabs.get(id);
    if (!tab) return;
    tabs.delete(id);
    preview.revoke(id);
    tab.picker.invalidate();
    clearTimeout(tab.timer);
    tab.surface.dispose();
    if (shown === id) shown = '';
  }
  function reset() {
    generation++;
    asleep.clear();
    for (const id of tabs.keys()) close(id);
  }
  const restricted = (u: URL) =>
    deps.protectedPorts().includes(Number(u.port || (/^(?:https|wss):$/.test(u.protocol) ? 443 : 80)));
  const preview = new AgentPreview({ owner: deps.owner, restricted, source: verificationSource });
  const externalKey = 'persist:aha-browser-v1';
  function partition(key: string, dev: URL | null) {
    const existing = partitions.get(key);
    if (existing) return existing;
    const ses = session.fromPartition(key);
    ses.setPermissionCheckHandler(() => false);
    ses.setPermissionRequestHandler((_wc, _permission, reply) => reply(false));
    ses.setDevicePermissionHandler(() => false);
    ses.webRequest.onBeforeRequest((req, reply) => {
      const u = permitted(req.url, true);
      const allowed =
        u &&
        !clearing &&
        deps.enabled() &&
        (dev
          ? devResource(req.url, dev.origin, req.resourceType === 'mainFrame', restricted)
          : !localHost(u.hostname));
      reply({ cancel: !allowed });
    });
    ses.on('will-download', (event, item, wc) => {
      const tab = [...tabs.values()].find((t) => t.surface.wc === wc);
      if (!tab?.surface.attached || !item.hasUserGesture()) {
        event.preventDefault();
        return;
      }
      tab.downloads++;
      item.once('done', () => {
        tab.downloads--;
      });
      item.setSaveDialogOptions({ title: '保存网页下载文件', properties: ['showOverwriteConfirmation'] });
    });
    partitions.set(key, ses);
    return ses;
  }
  const info = (id: string, tab: Tab) => {
    const wc = tab.surface.wc;
    if (tabs.get(id) !== tab || wc.isDestroyed()) return;
    const history = wc.navigationHistory;
    send({
      page: {
        id,
        instance: wc.id,
        verification: preview.state(id),
        documentId: tab.picker.documentId,
        developer: tab.key !== externalKey,
        url: tab.url,
        title: wc.getTitle().slice(0, 160),
        loading: wc.isLoadingMainFrame(),
        back: history.canGoBack(),
        forward: history.canGoForward(),
        zoom: wc.getZoomFactor(),
        error: tab.error,
        matches: tab.matches,
      },
    });
  };
  function verificationSource(sessionId: string) {
    const id = shown;
    const tab = tabs.get(id);
    const win = deps.window();
    if (!tab || !win || tab.key === externalKey || tab.sessionId !== sessionId) return null;
    const wc = tab.surface.wc;
    const { url, boundAt } = tab;
    const site = devOrigin(url);
    const originalShown = () => shown === id && tabs.get(id) === tab && !wc.isDestroyed() && !wc.isCrashed();
    return {
      id,
      sessionId,
      cwd: tab.cwd,
      url,
      boundAt,
      win,
      surface: tab.surface,
      originalShown,
      valid: () =>
        deps.enabled() &&
        deps.verificationEnabled() &&
        !isStateIpcStopping() &&
        !clearing &&
        originalShown() &&
        tab.sessionId === sessionId &&
        !tab.picker.picking &&
        devOrigin(tab.url) === site,
      ready: () => !wc.isLoadingMainFrame() && !tab.error && wc.getURL() === url,
      loading: () => originalShown() && wc.isLoadingMainFrame(),
      update: () => info(id, tab),
    };
  }
  function navigate(win: BrowserWindow, req: Command) {
    const u = destination(req.url ?? '', req.engine ?? 'off');
    if (!u) throw Error('请输入有效的网址或搜索词，不能包含凭据或文件路径');
    return open(win, req, u);
  }
  async function open(win: BrowserWindow, req: Command, u: URL, history?: Electron.RestoreOptions) {
    const { id } = req;
    const dev = localHost(u.hostname);
    if (dev && restricted(u)) throw Error('不能打开工作台内部服务');
    const key = dev
      ? 'aha-dev-' +
        createHash('sha256')
          .update(JSON.stringify([req.cwd || id, u.origin]))
          .digest('hex')
      : externalKey;
    const before = generation;
    const ses = partition(key, dev ? u : null);
    let gate;
    if (!dev) {
      network ??= startEgress(ses, (url) => session.defaultSession.resolveProxy(url)).catch((err) => {
        network = undefined;
        throw err;
      });
      gate = await network;
    } else await ses.setProxy({ mode: 'direct' });
    if (generation !== before || win.isDestroyed() || clearing) return;
    let tab = tabs.get(id);
    if (tab && (tab.key !== key || tab.surface.wc.isCrashed())) {
      close(id);
      tab = undefined;
    }
    if (!tab) {
      if (tabs.size >= 4) {
        const idle = [...tabs.entries()]
          .filter(
            ([, t]) =>
              !t.edited &&
              !t.downloads &&
              !t.surface.wc.isLoading() &&
              !t.surface.attached &&
              !t.surface.wc.isCurrentlyAudible(),
          )
          .sort((a, b) => a[1].touched - b[1].touched)[0];
        if (idle) {
          const [key, old] = idle;
          const past = old.surface.wc.navigationHistory;
          const page = { url: old.url, history: { entries: past.getAllEntries(), index: past.getActiveIndex() } };
          close(key);
          asleep.set(key, page);
          action(key, 'sleep', page.url);
        } else if (tabs.size >= 12) throw Error('请先关闭不再使用的网页');
      }
      const surface = new BrowserSurface(win, ses, () => {
        if (tabs.get(id) === item) {
          item.error = '画面没有同步，请刷新网页';
          info(id, item);
        }
      });
      const wc = surface.wc;
      gate?.bind(wc);
      const picker = new ElementPicker(surface, dev, (grab) => {
        if (tabs.get(id)?.surface === surface) send({ id, grab });
      });
      const item: Tab = {
        boundAt: Date.now(),
        cwd: req.cwd ?? '',
        surface,
        picker,
        key,
        url: u.href,
        edited: false,
        downloads: 0,
        retries: 0,
        touched: Date.now(),
      };
      tab = item;
      tabs.set(id, item);
      const update = () => info(id, item);
      const valid = (raw: string) => {
        const url = permitted(raw);
        return url && (dev ? url.origin === u.origin && !restricted(url) : !localHost(url.hostname));
      };
      wc.setWindowOpenHandler(({ url }) => {
        if (surface.attached && permitted(url)) action(id, 'link', url);
        return { action: 'deny' };
      });
      for (const name of ['will-navigate', 'will-redirect'] as const) {
        const guard = (event: Electron.Event & { url: string; isMainFrame: boolean }) => {
          if (!event.isMainFrame || valid(event.url)) return;
          event.preventDefault();
          if (surface.attached && permitted(event.url)) action(id, 'link', event.url);
        };
        if (name === 'will-navigate') wc.on(name, guard);
        else wc.on(name, guard);
      }
      wc.on('did-start-loading', () => {
        item.error = undefined;
        update();
      });
      wc.on('did-stop-loading', update);
      wc.on('page-title-updated', update);
      wc.on('did-navigate', (_e, url) => {
        if (valid(url)) {
          item.url = url;
          item.edited = false;
          item.retries = 0;
          item.error = undefined;
          update();
        }
      });
      wc.on('did-navigate-in-page', (_e, url, main) => {
        if (main && valid(url)) {
          item.url = url;
          update();
        }
      });
      wc.on('did-fail-load', (_e, code, _message, url, main) => {
        if (!main || code === -3 || tabs.get(id) !== item) return;
        if (valid(url)) item.url = url;
        item.error =
          code === -102
            ? '开发服务未启动或拒绝连接'
            : code === -106
              ? '网络已断开'
              : code === -118
                ? '连接超时'
                : code <= -200 && code >= -299
                  ? '网站证书无效'
                  : code === -20
                    ? '网络策略已阻止请求'
                    : '网页加载失败，请检查地址或代理';
        if (dev && code === -102 && item.retries < 3 && !item.edited) {
          clearTimeout(item.timer);
          item.timer = setTimeout(
            () => {
              if (tabs.get(id) === item && !wc.isDestroyed() && item.error) void wc.loadURL(item.url).catch(() => {});
            },
            1000 * 2 ** item.retries++,
          );
        }
        update();
      });
      wc.on('found-in-page', (_e, result) => {
        if (result.requestId === item.findId) {
          item.matches = result.activeMatchOrdinal + ' / ' + result.matches;
          update();
        }
      });
      wc.on('before-mouse-event', (_e, mouse) => {
        if (mouse.type === 'mouseDown' && !picker.picking) item.edited = true;
      });
      wc.on('zoom-changed', (_e, dir) => {
        if (surface.attached) action(id, 'key', dir === 'in' ? '+' : '-');
      });
      wc.on('before-input-event', (e, input) => {
        if (input.type !== 'keyDown' || !surface.attached) return;
        const key = input.key.toLowerCase();
        if (
          (process.platform === 'darwin' ? input.meta : input.control) &&
          !input.alt &&
          ['l', 't', 'w', 'r', 'f', '0', '+', '=', '-'].includes(key)
        ) {
          e.preventDefault();
          if (key === 'l' || key === 'f') win.webContents.focus();
          action(id, 'key', key);
        } else if (!input.control && !input.meta) item.edited = true;
      });
      wc.on('render-process-gone', () => {
        preview.revoke(id);
        if (tabs.get(id) === item) {
          surface.detach();
          item.error = '网页进程已退出，请重新加载';
          update();
        }
      });
    }
    // Another address than the one on screen is a page the person opened just now, so an earlier message cannot use it.
    if (tab.url !== u.href) tab.boundAt = Date.now();
    asleep.delete(id);
    tab.url = u.href;
    tab.error = undefined;
    tab.retries = 0;
    clearTimeout(tab.timer);
    const { wc } = tab.surface;
    if (history?.entries.length) void wc.navigationHistory.restore(history).catch(() => {});
    else void wc.loadURL(u.href).catch(() => {});
    info(id, tab);
  }
  async function run(win: BrowserWindow, req: Command) {
    const { id, action: op } = req;
    if (clearing) throw Error('正在清除浏览数据');
    if (op === 'clear') {
      clearing = true;
      try {
        reset();
        partition(externalKey, null);
        for (const ses of partitions.values()) {
          await ses.closeAllConnections();
          await ses.clearData();
          await ses.clearCache();
          await ses.cookies.flushStore();
        }
      } finally {
        clearing = false;
      }
      return;
    }
    if (op === 'external') {
      const url = permitted(req.url ?? '');
      if (!url || (localHost(url.hostname) && restricted(url))) throw Error('无法打开此网址');
      await shell.openExternal(url.href);
      return;
    }
    if (op === 'revoke') {
      preview.revoke(id);
      return;
    }
    if (op === 'navigate') {
      preview.revoke(id);
      return navigate(win, req);
    }
    if (op === 'wake') {
      const page = asleep.get(id);
      const url = page && !tabs.has(id) ? permitted(page.url) : null;
      if (url) await open(win, req, url, page!.history);
      return;
    }
    if (op === 'copy-image' || op === 'save-image') {
      const bytes = decodeMarkup(req.png);
      if (op === 'copy-image') {
        const image = nativeImage.createFromBuffer(bytes);
        if (image.isEmpty()) throw Error('无法读取图片');
        await clipboard.write([
          new ClipboardItem({ 'image/png': new Blob([Uint8Array.from(bytes)], { type: 'image/png' }) }),
        ]);
      } else {
        const path = await dialog.showSaveDialog(win, {
          title: '保存标注图片',
          defaultPath: '网页标注.png',
          filters: [{ name: 'PNG', extensions: ['png'] }],
        });
        if (path.canceled || !path.filePath) return { cancelled: true };
        await writeFile(path.filePath, bytes);
      }
      return;
    }
    const tab = tabs.get(id);
    if (op === 'close') {
      close(id);
      return;
    }
    if (!tab) {
      if (op === 'pick' || op === 'listen') throw Error('页面已关闭，请重新打开');
      return;
    }
    const wc = tab.surface.wc;
    const history = wc.navigationHistory;
    if (preview.state(id) && !['show', 'end'].includes(op)) {
      if (!['hide', 'inactive', 'stop', 'refresh', 'back', 'forward'].includes(op))
        throw Error('请先停止 Agent 验证');
      preview.revoke(id);
    }
    switch (op) {
      // Reviewing feedback hides the native view. Teardown must still work while
      // hidden, but never clear a different instance or a newer document.
      case 'copy-selection':
        if (
          !req.selectionText ||
          shown !== id ||
          !tab.surface.attached ||
          !tab.picker.picking ||
          wc.id !== req.instance ||
          tab.picker.documentId !== req.documentId
        )
          throw Error('选区已失效');
        await clipboard.writeText(req.selectionText);
        return;
      case 'selection':
      case 'review-selection':
        if (
          !req.request ||
          shown !== id ||
          !tab.surface.attached ||
          wc.id !== req.instance ||
          tab.picker.documentId !== req.documentId
        )
          throw Error('页面已切换');
        if (op === 'selection') {
          await tab.picker.sync(req.request, req.keys ?? [], !!req.note, req.notes ?? 0);
          return;
        }
        return { rects: await tab.picker.review(req.request) };
      case 'discard-feedback':
      case 'cancel-pick':
        if (wc.id !== req.instance || tab.picker.documentId !== req.documentId) return;
        if (op === 'discard-feedback') tab.picker.resetFeedback();
        else if (req.request) await tab.picker.stop(undefined, req.request);
        return;
      case 'pick':
      case 'listen':
      case 'mute':
      case 'clear-errors':
        if (
          shown !== id ||
          !tab.surface.attached ||
          wc.id !== req.instance ||
          tab.picker.documentId !== req.documentId ||
          tab.error
        )
          throw Error('页面已切换，请重新选择');
        if (op === 'pick') {
          if (!req.request) throw Error('无效选取请求');
          await tab.picker.start(req.request);
        } else tab.picker.console(op);
        return;
      case 'show': {
        if (!req.bounds) return;
        const { x, y, width, height } = req.bounds;
        const [w, h] = win.getContentSize();
        if (width < 1 || height < 1 || x + width > w + 1 || y + height > h + 1 || y < 40) {
          preview.revoke(id);
          tab.picker.stop();
          tab.surface.detach();
          return;
        }
        if (shown !== id) {
          preview.revoke(shown);
          const old = tabs.get(shown);
          if (old) {
            clearTimeout(old.timer);
            old.picker.stop();
            old.surface.detach();
          }
        }
        if (shown !== id || tab.sessionId !== req.sessionId) {
          preview.revoke(id);
          tab.sessionId = req.sessionId;
          tab.boundAt = Date.now();
        }
        shown = id;
        tab.touched = Date.now();
        if (preview.layout(id, req.bounds)) return;
        tab.surface.attach(req.bounds);
        tab.surface.emulate(req.device, req.bounds);
        return;
      }
      case 'hide':
        if (shown === id) {
          tab.picker.stop();
          tab.surface.detach();
          shown = '';
        }
        return;
      case 'focus':
        if (tab.surface.attached) wc.focus();
        return;
      case 'inactive':
        clearTimeout(tab.timer);
        return;
      case 'back':
        if (history.canGoBack()) history.goBack();
        break;
      case 'forward':
        if (history.canGoForward()) history.goForward();
        break;
      case 'stop':
        clearTimeout(tab.timer);
        wc.stop();
        break;
      case 'refresh':
        clearTimeout(tab.timer);
        tab.error = undefined;
        tab.retries = 0;
        wc.reload();
        break;
      case 'zoom':
        tab.picker.stop();
        wc.setZoomFactor(req.value ?? 1);
        break;
      case 'find':
      case 'next':
      case 'previous':
        if (req.url) tab.findId = wc.findInPage(req.url, { forward: op !== 'previous', findNext: op === 'find' });
        break;
      case 'end':
        wc.stopFindInPage('clearSelection');
        tab.matches = undefined;
        break;
    }
    info(id, tab);
  }
  let pending = Promise.resolve();
  ipcMain.handle('browser:command', async (event, raw) => {
    const win = deps.window();
    if (
      !win ||
      win.isDestroyed() ||
      !fromTopFrame(event) ||
      win.webContents !== event.sender ||
      !deps.enabled() ||
      isStateIpcStopping()
    )
      return { ok: false, error: '当前窗口无法使用浏览器' };
    const parsed = command.safeParse(raw);
    if (!parsed.success) return { ok: false, error: '浏览器参数无效' };
    if (parsed.data.action === 'capture') {
      // Do not serialize capture behind layout operations. A hide, resize or close invalidates it.
      const tab = tabs.get(parsed.data.id);
      if (
        !tab ||
        shown !== parsed.data.id ||
        tab.surface.wc.id !== parsed.data.instance ||
        tab.picker.documentId !== parsed.data.documentId ||
        tab.error
      )
        return { ok: false, error: '当前网页已切换，请重新截图' };
      try {
        const documentId = tab.picker.documentId;
        await tab.picker.beforeCapture();
        if (documentId !== tab.picker.documentId || shown !== parsed.data.id || tabs.get(shown) !== tab)
          throw Error('页面已切换');
        return { ok: true, shot: await tab.surface.capture() };
      } catch {
        return { ok: false, error: '截图失败，请等待网页稳定或缩小窗口后重试' };
      }
    }
    const epoch = generation;
    const task = pending.then(() => {
      if (epoch === generation && deps.enabled() && !win.isDestroyed()) return run(win, parsed.data);
    });
    pending = task.then(
      () => {},
      () => {},
    );
    try {
      return { ok: true, ...(await task) };
    } catch (e) {
      return {
        ok: false,
        error:
          e instanceof Error && /^[\u4e00-\u9fff]/.test(e.message) ? e.message : '浏览器操作失败，请检查网络设置',
      };
    }
  });
  return {
    reset,
    preview,
    settingsChanged: () => {
      if (!deps.verificationEnabled()) preview.revoke();
    },
    shutdown: () => {
      reset();
      void network?.then((n) => n.stop()).catch(() => {});
    },
  };
}
