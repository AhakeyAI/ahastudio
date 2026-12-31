import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import type { BrowserSurface } from './surface.js';
import { installPicker, localReactProbe } from './grab-guest.js';

const world = 1002;
const privateText =
  /(?:password|passwd|secret|authorization|bearer|credentials?|cookie|session[_-]?id|api[_-]?key|token|csrf|oauth|x-amz-|sk-[\w-]{8,}|口令|密码|密钥|令牌|验证码)|[\w-]{32,}|[\w.+-]+@[\w.-]+\.\w+/i;
export function cleanText(raw: string, limit = 200) {
  if (privateText.test(raw)) return '[已过滤]';
  return raw
    .replace(/(?:https?|file):\/\/\S+|(?:[a-z]:[\\/]|\/(?:Users|home|private|var|tmp)\/)\S+|[?#]\S+=\S*/gi, '[地址]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}
const dim = z.number().finite().positive().max(100000);
const coordinate = z.number().finite().min(-100000).max(100000);
const field = z
  .string()
  .max(512)
  .transform((s) => cleanText(s, 360));
const element = z.strictObject({
  key: z.number().int().positive(),
  tag: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/),
  selector: field,
  text: field,
  name: field,
  role: field,
  rect: z.strictObject({ x: coordinate, y: coordinate, width: dim, height: dim }),
  viewport: z.strictObject({ width: dim, height: dim }),
  styles: z.record(
    z.enum([
      'display',
      'position',
      'width',
      'height',
      'margin',
      'padding',
      'color',
      'backgroundColor',
      'border',
      'borderRadius',
      'fontFamily',
      'fontSize',
      'fontWeight',
      'lineHeight',
      'textAlign',
      'zIndex',
    ]),
    field,
  ),
});
export function reactHint(raw: unknown) {
  const parsed = z
    .strictObject({ reactComponents: z.string().max(200).nullable(), sourceFile: z.string().max(260).nullable() })
    .safeParse(raw);
  if (!parsed.success) return;
  const { reactComponents, sourceFile } = parsed.data;
  const components =
    reactComponents && /^(<[A-Z][\w.]{2,48}> ?){1,6}$/.test(reactComponents) && !privateText.test(reactComponents)
      ? reactComponents
      : '';
  const file = sourceFile
    ?.replaceAll('\\', '/')
    .match(/(?:^|\/)((?:(?:src|app|components|pages)\/[\w@./-]+|[\w.-]+)\.[jt]sx?:\d{1,7}(?::\d{1,6})?)$/)?.[1];
  const source = file && !file.includes('..') && !privateText.test(file) ? file : '';
  if (components || source) return { components, source };
}
function deadline<T>(work: Promise<T>, ms = 1100) {
  let timer: NodeJS.Timeout;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error('timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
type Attempt = {
  request: string;
  token: string;
  frame: string;
  documentId: number;
  busy: boolean;
  ready: boolean;
  lastPoint?: [number, number];
};

export class ElementPicker {
  private active?: Attempt;
  private timer?: NodeJS.Timeout;
  private moving = false;
  private pending?: [number, number];
  private closing: Promise<void> = Promise.resolve();
  private errors: string[] = [];
  private recording = false;
  documentId = 0;
  constructor(
    private surface: BrowserSurface,
    private dev: boolean,
    private emit: (data: object) => void,
  ) {
    const wc = surface.wc;
    wc.on('did-start-navigation', (event) => {
      if (event.isMainFrame) this.invalidate();
    });
    wc.on('render-process-gone', () => this.invalidate());
    wc.on('before-mouse-event', (event, mouse) => {
      const a = this.active;
      if (!a || !surface.attached) return;
      if (mouse.type === 'mouseWheel') return;
      // Stop the native event before it reaches page listeners (including frames).
      event.preventDefault();
      if (!a.ready || !this.valid(a)) return;
      if (mouse.type === 'mouseUp' || mouse.type === 'mouseLeave') {
        void this.call(a, 'end').catch(() => {});
        return;
      }
      if (a.busy) return;
      const point: [number, number] = [mouse.x / surface.cssScale, mouse.y / surface.cssScale];
      if (!point.every(Number.isFinite)) return;
      if (mouse.type === 'mouseMove') {
        a.lastPoint = point;
        this.pending = point;
        void this.hover(a);
      } else if (mouse.type === 'mouseDown' && mouse.button === 'left') {
        a.lastPoint = point;
        void this.pick(
          a,
          point,
          mouse.modifiers?.some((m) => ['shift', 'control', 'ctrl', 'meta', 'command'].includes(m)),
        );
      }
    });
    wc.on('before-input-event', (event, key) => {
      const a = this.active;
      if (!a || !surface.attached) return;
      if (key.key === 'Alt') {
        event.preventDefault();
        void this.call(a, 'fade', [key.type === 'keyUp' ? 0 : 1]).catch(() => {});
      }
      if (key.type !== 'keyDown') return;
      if (!key.control && !key.meta && !key.alt && !key.isComposing) {
        const k = key.key.toLowerCase();
        if (['arrowup', 'arrowdown', 'c', 's', 'enter'].includes(k)) {
          event.preventDefault();
          if (a.ready && !a.busy && !key.isAutoRepeat && a.lastPoint) {
            if (k.startsWith('arrow'))
              void this.call(a, 'step', [k === 'arrowup' ? 1 : -1]).catch(() => this.stop('无法切换元素', a.request));
            else
              void this.pick(a, a.lastPoint, key.shift, k === 'c' ? 'text' : k === 's' ? 'image' : undefined, true);
          }
          return;
        }
      }
      if (
        !key.control &&
        !key.meta &&
        !key.alt &&
        !key.isComposing &&
        ['g', 'a', 'd'].includes(key.key.toLowerCase())
      ) {
        event.preventDefault();
        if (!a.busy && !key.isAutoRepeat)
          this.send({ kind: 'tool', request: a.request, tool: key.key.toLowerCase() });
        return;
      }
      if (key.key === 'Escape') {
        event.preventDefault();
        this.stop();
      } else if (key.key === 'Enter' || key.key === ' ') event.preventDefault();
    });
  }
  private get wc() {
    return this.surface.wc;
  }
  get picking() {
    return !!this.active;
  }
  private valid(a: Attempt) {
    return (
      this.active === a &&
      this.documentId === a.documentId &&
      !this.wc.isDestroyed() &&
      !this.wc.isCrashed() &&
      this.surface.attached &&
      this.wc.mainFrame.frameToken === a.frame &&
      !this.wc.isLoadingMainFrame()
    );
  }
  private send(data: object) {
    this.emit({ instance: this.wc.id, documentId: this.documentId, ...data });
  }
  private execute(code: string) {
    return deadline(this.wc.executeJavaScriptInIsolatedWorld(world, [{ code }]));
  }
  private call(
    a: Attempt,
    method: 'highlight' | 'take' | 'check' | 'release' | 'close' | 'sync' | 'end' | 'fade' | 'rects' | 'step',
    args: number[] = [],
  ) {
    return this.execute(
      'globalThis.__ahaPicker?.token===' +
        JSON.stringify(a.token) +
        ' && globalThis.__ahaPicker.' +
        method +
        '(' +
        args.join(',') +
        ')',
    );
  }
  private async hover(a: Attempt) {
    if (this.moving || !this.pending || !this.valid(a) || a.busy) return;
    this.moving = true;
    const point = this.pending;
    this.pending = undefined;
    try {
      await this.call(a, 'highlight', point);
    } catch {
      if (this.active === a) this.stop('页面未响应，请重新选择');
    } finally {
      this.moving = false;
      if (this.pending && this.active) void this.hover(this.active);
    }
  }
  async sync(request: string, keys: number[], note: boolean, notes: number) {
    const a = this.active;
    if (a?.request === request && this.valid(a)) await this.call(a, 'sync', [note ? 1 : 0, notes, ...keys]);
  }
  async review(request: string) {
    const a = this.active;
    if (!a || a.request !== request || !this.valid(a)) throw Error('页面已切换');
    const rects = z
      .array(z.tuple([coordinate, coordinate, dim, dim]).nullable())
      .max(6)
      .parse(await this.call(a, 'rects'));
    if (!this.valid(a)) throw Error('页面已切换');
    await this.stop(undefined, request);
    await pause(65);
    return rects;
  }
  async start(request: string) {
    if (this.picking || this.wc.isLoadingMainFrame() || !this.surface.attached || !/^https?:/.test(this.wc.getURL()))
      throw Error('页面尚未就绪');
    const a: Attempt = {
      request,
      token: randomUUID(),
      documentId: this.documentId,
      frame: this.wc.mainFrame.frameToken,
      busy: false,
      ready: false,
    };
    this.active = a;
    try {
      if (!(await this.execute(installPicker + '(' + JSON.stringify(a.token) + ')')) || !this.valid(a)) throw Error();
      a.ready = true;
      this.wc.focus();
      this.timer = setTimeout(() => this.stop('选取已超时，请重新开始'), 120000);
    } catch {
      if (this.active === a) this.stop();
      throw Error('无法开始选取，请使用截图标注');
    }
  }
  stop(message?: string, request?: string) {
    const a = this.active;
    if (!a || (request && a.request !== request)) return this.closing;
    clearTimeout(this.timer);
    this.pending = undefined;
    this.active = undefined;
    if (!this.wc.isDestroyed() && !this.wc.isCrashed()) {
      this.closing = this.call(a, 'close').then(
        () => undefined,
        () => undefined,
      );
    }
    this.send({ kind: 'stop', request: a.request, message });
    return this.closing;
  }
  async beforeCapture() {
    if (this.active) throw Error('请先退出选取');
    await this.closing;
    if (this.active || !this.surface.attached) throw Error('页面已切换');
    const clean = await this.execute('!globalThis.__ahaPicker');
    if (!clean || this.active) throw Error('高亮尚未清除');
  }
  private async pick(
    a: Attempt,
    point: [number, number],
    additive = false,
    copyAs?: 'text' | 'image',
    keyboard = false,
  ) {
    a.busy = true;
    this.pending = undefined;
    this.send({ kind: 'busy', request: a.request });
    try {
      const raw = await this.call(a, 'take', [...point, keyboard ? 1 : 0]);
      if (!this.valid(a)) return;
      if (
        typeof raw === 'string' &&
        ['g', 'a', 'd', 'review', 'drag', 'exit', 'notes', 'copy', 'image'].includes(raw)
      ) {
        if (raw === 'exit') this.stop();
        else this.send({ kind: 'tool', request: a.request, tool: raw });
        return;
      }
      const el = element.safeParse(raw);
      if (!el.success) {
        this.send({ kind: 'warning', request: a.request, message: '这里无法可靠选取，请改用区域截图' });
        return;
      }
      const react =
        this.dev && !keyboard
          ? deadline(this.wc.executeJavaScript(localReactProbe + '(' + point.join(',') + ')'), 300)
              .then(reactHint)
              .catch(() => undefined)
          : undefined;
      this.surface.beginLayout();
      await pause(65);
      if (!this.valid(a) || !(await this.call(a, 'check')) || !this.valid(a)) throw Error();
      const shot = await this.surface.capture(el.data.rect);
      const hint = await react;
      if (!this.valid(a) || !(await this.call(a, 'check')) || !this.valid(a)) throw Error();
      this.send({
        kind: 'picked',
        additive,
        copyAs,
        request: a.request,
        item: { ...el.data, react: hint, source: shot.source, capturedAt: shot.capturedAt, dataUrl: shot.dataUrl },
      });
    } catch (e) {
      if (this.active === a)
        this.stop(
          e instanceof Error && e.message === 'timeout'
            ? '选取超时，请重试'
            : '页面发生变化，请重新选择或使用区域截图',
        );
    } finally {
      if (this.active === a) {
        await this.call(a, 'release').catch(() => {
          if (this.active === a) this.stop();
        });
        a.busy = false;
      }
    }
  }
  private onError = (e: Electron.Event<Electron.WebContentsConsoleMessageEventParams>) => {
    if (
      !this.recording ||
      e.level !== 'error' ||
      e.frame !== this.wc.mainFrame ||
      !this.surface.attached ||
      this.errors.length >= 12
    )
      return;
    const msg = cleanText(e.message.slice(0, 1024).split('\n')[0], 160);
    if (!msg || msg === '[已过滤]' || this.errors.includes(msg)) return;
    this.errors.push(msg);
    this.syncErrors();
  };
  private syncErrors() {
    this.send({ kind: 'errors', recording: this.recording, errors: this.errors });
  }
  console(action: 'listen' | 'mute' | 'clear-errors') {
    if (!this.dev) throw Error('仅本地开发页支持错误摘要');
    if (action === 'clear-errors') this.errors = [];
    else {
      this.wc.off('console-message', this.onError);
      this.recording = action === 'listen';
      if (this.recording) this.wc.on('console-message', this.onError);
    }
    this.syncErrors();
  }
  resetFeedback() {
    this.stop();
    if (this.recording) this.wc.off('console-message', this.onError);
    this.recording = false;
    this.errors = [];
  }
  invalidate() {
    this.resetFeedback();
    this.documentId++;
    this.send({ kind: 'reset' });
  }
}
