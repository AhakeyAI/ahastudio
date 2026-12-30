import { randomUUID } from 'node:crypto';
import { WebContentsView, type BrowserWindow, type Rectangle } from 'electron';

type Slot = { onHide?: () => void; view: WebContentsView; rect: Rectangle; visible: boolean };
type OverlaySpec = {
  onHide?: () => void;
  onCollapse?: () => void;
  onReflow?: (placement: Placement) => void;
  file: string;
  preload: string;
  width: number;
  height: number;
  minWidth?: number;
  centered?: boolean;
  capture?: boolean;
  suppressed?: boolean;
  visibility?: (visible:boolean)=>void;
  instanceId?: string;
};
type Expansion = { height: number; minimum: number; top: number; bottom: number; step?: number };
type Placement = { side: 'top' | 'bottom'; top: number; bottom: number; maxHeight: number; offset: number };
type Overlay = {
  view: WebContentsView; spec: OverlaySpec; x: number; y: number;
  area?: Rectangle; base?: Rectangle; expansion?: Expansion;
};
const sameRect = (a: Rectangle | undefined, b: Rectangle) =>
  a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const fraction = (n: number) => Math.max(0, Math.min(1, n));

export class StageLayerHost {
  private dom = new Map<string, { rect: Rectangle; visible: boolean }>();
  private slots = new Map<string, Slot>();
  private floats = new Map<string, Overlay>();
  private hidden = false;
  private stageRect?: Rectangle;
  private suspended=false;
  constructor(private win: BrowserWindow) {
    for(const event of ['hide','minimize'] as const) win.on?.(event as 'hide',()=>{this.suspended=true;this.layout()});
    for(const event of ['show','restore'] as const) win.on?.(event as 'show',()=>{this.suspended=false;this.layout()});
    const collapse = () => {
      for (const overlay of this.floats.values()) this.collapse(overlay);
    };
    win.on?.('blur', collapse);
    win.on?.('resize', collapse);
  }
  mount(id: string, view: WebContentsView, onHide?: () => void) {
    view.setVisible(false);
    this.win.contentView.addChildView(view, 0);
    const slot = this.slots.get(id);
    const previous = slot ?? this.dom.get(id);
    if (slot) this.remove(slot.view);
    this.dom.delete(id);
    this.slots.set(id, {
      onHide,
      view,
      rect: previous?.rect ?? { x: 0, y: 0, width: 0, height: 0 },
      visible: previous?.visible ?? false,
    });
    this.layout();
  }
  unmount(id: string) {
    const slot = this.slots.get(id);
    this.dom.delete(id);
    this.slots.delete(id);
    if (slot) this.remove(slot.view);
    for (const [key, overlay] of this.floats)
      if (overlay.spec.instanceId === id) {
        this.floats.delete(key);
        this.remove(overlay.view);
      }
    this.layout();
  }
  private remove(view: WebContentsView) {
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }
  setBounds(id: string, rect: Rectangle, visible: boolean) {
    const slot = this.slots.get(id);
    if (slot) Object.assign(slot, { rect, visible });
    else if (visible) this.dom.set(id, { rect, visible });
    else this.dom.delete(id);
    this.layout();
  }
  setStageRect(rect: Rectangle) {
    this.stageRect = rect;
    this.layout();
  }
  setOverlayHidden(hidden: boolean) {
    this.hidden = hidden;
    this.layout();
  }
  private clip(rect: Rectangle) {
    const { width, height } = this.win.getContentBounds();
    const zoom = this.win.webContents.getZoomFactor();
    const x = Math.max(0, Math.round(rect.x * zoom)),
      y = Math.max(0, Math.round(rect.y * zoom));
    return {
      x,
      y,
      width: Math.max(0, Math.min(width, Math.round((rect.x + rect.width) * zoom)) - x),
      height: Math.max(0, Math.min(height, Math.round((rect.y + rect.height) * zoom)) - y),
    };
  }
  private area(spec: OverlaySpec) {
    const slot = spec.instanceId
      ? (this.slots.get(spec.instanceId) ?? this.dom.get(spec.instanceId))
      : undefined;
    const rect = spec.instanceId ? (slot?.visible ? slot.rect : null) : this.stageRect;
    if (!rect) return null;
    const bounds = this.clip(rect);
    if (!spec.capture) return bounds;
    // Reserve the capture controls even when dragging the dock.
    const top = bounds.width < 700 ? 156 : 112;
    return {...bounds, y:bounds.y+top, height:Math.max(0,bounds.height-top-96)};
  }
  private collapse(overlay: Overlay) {
    if (!overlay.expansion) return;
    overlay.expansion = undefined;
    if (overlay.base) overlay.view.setBounds(overlay.base);
    overlay.spec.onCollapse?.();
  }
  // The anchor is relative to the unexpanded card, including the gap to the menu.
  // Only the view grows. Neither the normalized drag position nor spec.height changes.
  private expand(overlay: Overlay, request: Expansion): Placement | undefined {
    const { base, area, view } = overlay;
    if (!base || !area || !view.getVisible()) return;
    const { height, minimum, top: start, bottom: end, step = 1 } = request;
    if (![height, minimum, start, end, step].every(Number.isSafeInteger) || step < 1 ||
        height < 1 || minimum < 1 || minimum > height || start < 0 || end < start || end > overlay.spec.height) return;
    const pad = 10;
    const above = base.y - area.y;
    const below = area.y + area.height - base.y - base.height;
    const up = above + start - pad;
    const down = below + base.height - end - pad;
    const side = down >= up ? 'bottom' : 'top';
    // With very little space, slide over the card just enough to keep the fixed
    // controls and one history row accessible. Only the history list scrolls.
    const limit = Math.min(height, area.height - 2 * pad, Math.max(minimum, up, down));
    // Avoid leaving the first or last line half visible at rest.
    const maxHeight = limit < minimum ? limit : limit - (limit - minimum) % step;
    if (maxHeight < 1) return;
    const top = side === 'top' ? Math.min(above, Math.max(0, maxHeight + pad - start)) : 0;
    const bottom = side === 'bottom' ? Math.min(below, Math.max(0, end + maxHeight + pad - base.height)) : 0;
    const offset = side === 'top' ? Math.max(pad, top + start - maxHeight)
      : Math.min(end, base.height + bottom - pad - maxHeight);
    overlay.expansion = request;
    view.setBounds({ ...base, y: base.y - top, height: base.height + top + bottom });
    return { side, top, bottom, maxHeight, offset };
  }
  private layout() {
    if (this.win.isDestroyed()) return;
    for (const { view, rect, visible, onHide } of this.slots.values()) {
      const bounds = this.clip(rect);
      const show = visible && !this.hidden && bounds.width > 0 && bounds.height > 0;
      if (!show && onHide && view.getVisible()) onHide();
      if (show) view.setBounds(bounds);
      view.setVisible(show);
    }
    for (const overlay of this.floats.values()) {
      const { view, spec, x, y } = overlay;
      const r = this.area(spec);
      spec.visibility?.(!!r && !this.suspended && !this.hidden && !!r.width && !!r.height);
      if (spec.suppressed || !r || this.suspended || this.hidden || r.width < (spec.minWidth ?? 290) || !r.height) {
        this.collapse(overlay);
        if (view.getVisible()) spec.onHide?.();
        view.setVisible(false);
        continue;
      }
      const width = Math.min(r.width, Math.round(spec.width)),
        height = Math.min(r.height, Math.round(spec.height));
      const base = {
        x: r.x + Math.round((r.width - width) * x),
        y: r.y + Math.round((r.height - height) * y),
        width,
        height,
      };
      const previous = overlay.base;
      if (!sameRect(overlay.area, r) || previous?.width !== base.width) this.collapse(overlay);
      overlay.area = r;
      overlay.base = base;
      if (overlay.expansion && !sameRect(previous, base)) {
        // A version switch can clear a selection while the menu stays open.
        const placement = this.expand(overlay, overlay.expansion);
        if (placement) spec.onReflow?.(placement);
        else this.collapse(overlay);
      }
      if (!overlay.expansion) view.setBounds(base);
      view.setVisible(true);
    }
  }
  // Trusted main-process callers only. No renderer-supplied file or preload path.
  registerFloatingOverlay(id: string, spec: OverlaySpec) {
    if (this.floats.has(id)) throw new Error('重复的浮层');
    const view = new WebContentsView({
      webPreferences: {
        partition: 'room-controls-' + randomUUID(),
        preload: spec.preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.session.setPermissionCheckHandler(() => false);
    wc.session.setPermissionRequestHandler((_w, _p, cb) => cb(false));
    wc.session.webRequest.onHeadersReceived((details, cb) =>
      cb({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [
            "default-src 'self'; img-src data:; style-src 'self'; object-src 'none'; base-uri 'none'",
          ],
        },
      }),
    );
    view.setBackgroundColor('#00000000');
    view.setVisible(false);
    this.win.contentView.addChildView(view);
    const overlay: Overlay = { view, spec: { ...spec }, x: spec.centered ? 0.5 : 1, y: spec.centered ? 0.5 : 0 };
    this.floats.set(id, overlay);
    const dispose = () => {
      if (this.floats.get(id) === overlay) {
        this.floats.delete(id);
        this.remove(view);
      }
    };
    wc.once('render-process-gone', dispose);
    wc.once('destroyed', () => {
      if (this.floats.get(id) === overlay) this.floats.delete(id);
    });
    const ready = wc
      .loadFile(spec.file)
      .then(() => this.layout())
      .catch((error) => {
        dispose();
        throw error;
      });
    return {
      view,
      ready,
      dispose,
      expand: (request: Expansion) => this.expand(overlay, request),
      collapse: () => this.collapse(overlay),
      suppress: (hidden:boolean) => {
        if (overlay.spec.suppressed === hidden) return;
        overlay.spec.suppressed=hidden;
        this.layout();
      },
      resize: (width: number, height: number) => {
        if (!Number.isFinite(width + height) || width < 1 || height < 1) return;
        Object.assign(overlay.spec, { width, height });
        this.layout();
      },
      corner:()=>{overlay.x=1;overlay.y=0;this.layout()},
      dragTo: (left: number, top: number) => {
        const r = this.area(spec);
        if (!r || !Number.isFinite(left + top) || !view.getVisible()) return;
        this.collapse(overlay);
        const b = view.getBounds();
        overlay.x = fraction((left - r.x) / Math.max(1, r.width - b.width));
        overlay.y = fraction((top - r.y) / Math.max(1, r.height - b.height));
        this.layout();
      },
    };
  }
  dispose() {
    for (const { view } of this.floats.values()) this.remove(view);
    this.dom.clear();
    this.floats.clear();
    for (const id of this.slots.keys()) this.unmount(id);
  }
}
