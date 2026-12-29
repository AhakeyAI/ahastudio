import { WebContentsView, screen, type BrowserWindow, type Rectangle, type Session } from 'electron';
import { setTimeout as pause } from 'node:timers/promises';

// Native view bounds are in DIP. Keep one live view when moving between hosts.
export class BrowserSurface {
  readonly view: WebContentsView;
  readonly wc: Electron.WebContents;
  attached = false;
  private bounds!: Rectangle;
  private lease?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private previousThrottle = true;
  private generation = 0;
  private emulating = false;
  private deviceScale = 1;
  get cssScale() {
    return this.deviceScale * this.wc.getZoomFactor();
  }
  emulate(device: Electron.Size | undefined, bounds: Rectangle) {
    if (!device) {
      this.deviceScale = 1;
      if (this.emulating) this.wc.disableDeviceEmulation();
      this.emulating = false;
      return;
    }
    this.emulating = true;
    this.deviceScale = Math.min(bounds.width / device.width, bounds.height / device.height);
    this.wc.enableDeviceEmulation({
      screenPosition: 'desktop',
      screenSize: device,
      viewPosition: { x: 0, y: 0 },
      deviceScaleFactor: 0,
      viewSize: device,
      scale: this.deviceScale,
    });
  }
  private show = () => {
    if (this.attached && !this.wc.isDestroyed()) this.setBounds(this.bounds);
  };
  constructor(
    private win: BrowserWindow,
    partition: Session,
    private stalled: () => void,
  ) {
    this.view = new WebContentsView({
      webPreferences: {
        session: partition,
        nodeIntegration: false,
        sandbox: true,
        contextIsolation: true,
        webSecurity: true,
        webviewTag: false,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        devTools: false,
        disableDialogs: true,
      },
    });
    this.wc = this.view.webContents;
    this.wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    this.wc.on('did-start-navigation', (event) => {
      if (event.isMainFrame) this.generation++;
    });
    this.wc.on('did-stop-loading', () => {
      if (this.attached && !this.wc.isDestroyed()) this.checkLayout();
    });
    win.on('show', this.show);
    win.on('restore', this.show);
  }
  attach(bounds: Rectangle) {
    if (!this.attached) this.win.contentView.addChildView(this.view);
    this.attached = true;
    if (!this.view.getVisible()) this.setVisible(true);
    this.setBounds(bounds);
  }
  detach() {
    if (!this.attached) return;
    clearTimeout(this.watchdog);
    this.endLayout();
    this.attached = false;
    this.generation++;
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(this.view);
  }
  setBounds(bounds: Rectangle) {
    if (!this.attached || this.wc.isDestroyed()) return;
    this.generation++;
    this.bounds = { ...bounds };
    this.beginLayout();
    this.view.setBounds(this.bounds);
    this.checkLayout();
  }
  // A native setBounds can succeed before the renderer receives a new viewport.
  // Sample after the drag settles. Never inspect page content or trust page scripts.
  checkLayout() {
    clearTimeout(this.watchdog);
    const generation = this.generation;

    const current = () =>
      generation === this.generation &&
      this.attached &&
      !this.wc.isDestroyed() &&
      !this.wc.isLoadingMainFrame() &&
      this.view.getVisible() &&
      !this.win.isDestroyed() &&
      this.win.isVisible() &&
      !this.win.isMinimized();
    const verify = async (attempt: number) => {
      if (!current() || this.emulating || !this.wc.getURL()) return;
      let timer;
      try {
        const [width, height] = await Promise.race([
          this.wc.executeJavaScriptInIsolatedWorld(1001, [{ code: '[innerWidth,innerHeight]' }]),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('viewport timeout')), 250);
          }),
        ]);
        if (!current()) return;
        const zoom = this.wc.getZoomFactor();
        if (
          Math.abs(width * zoom - this.bounds.width) <= Math.max(1, zoom) &&
          Math.abs(height * zoom - this.bounds.height) <= Math.max(1, zoom)
        )
          return;
      } catch {
        if (!current()) return;
      } finally {
        clearTimeout(timer);
      }
      if (attempt >= 2) {
        this.stalled();
        return;
      }

      this.beginLayout();
      this.view.setBounds(this.bounds);
      this.wc.invalidate();
      this.watchdog = setTimeout(() => void verify(attempt + 1), 120);
    };
    this.watchdog = setTimeout(() => void verify(0), 100);
  }
  // Keep the compositor live only while the divider is moving.
  beginLayout() {
    if (!this.lease) {
      this.previousThrottle = this.wc.getBackgroundThrottling();
      if (this.previousThrottle) this.wc.setBackgroundThrottling(false);
    }
    clearTimeout(this.lease);
    this.lease = setTimeout(() => this.endLayout(), 300);
  }
  endLayout() {
    if (!this.lease) return;
    clearTimeout(this.lease);
    this.lease = undefined;
    if (this.previousThrottle && !this.wc.isDestroyed()) this.wc.setBackgroundThrottling(true);
  }
  setVisible(value: boolean) {
    if (!this.attached || this.wc.isDestroyed()) return;
    this.generation++;
    if (value) this.beginLayout();
    else this.endLayout();
    this.view.setVisible(value);
    if (value) this.checkLayout();
    else clearTimeout(this.watchdog);
  }

  async capture(region?: Rectangle) {
    const stamp = this.generation;
    const bounds = this.bounds;
    const scale = () => screen.getDisplayMatching(this.win.getBounds()).scaleFactor;
    const dpr = scale();
    const zoom = this.wc.getZoomFactor();
    const source = new URL(this.wc.getURL()).origin;
    const valid = () =>
      this.attached &&
      stamp === this.generation &&
      !this.win.isDestroyed() &&
      !this.wc.isDestroyed() &&
      !this.wc.isCrashed() &&
      !this.wc.isLoadingMainFrame() &&
      this.wc.getZoomFactor() === zoom &&
      this.view.getVisible() &&
      dpr === scale();
    const failed = '截图没有完成，请等待网页稳定后重试';
    if (!valid() || !/^https?:\/\//.test(source)) throw Error(failed);
    if (bounds.width * bounds.height * dpr ** 2 > 16_000_000) throw Error('页面过大，请缩小窗口再试');
    for (let i = 0; i < 3; i++) {
      if (!valid()) break;
      this.beginLayout();
      if (i) {
        this.wc.invalidate();
        await pause(40 * i);
        if (!valid()) break;
      }
      let timer: NodeJS.Timeout | undefined;
      try {
        const image = await Promise.race([
          this.wc.capturePage(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(Error('CaptureTimeout')), 750);
          }),
        ]);
        if (!valid()) break;
        const size = image.getSize();
        if (
          image.isEmpty() ||
          Math.abs(size.width - bounds.width * dpr) > 1 ||
          Math.abs(size.height - bounds.height * dpr) > 1
        )
          continue;
        let result = image;
        if (region) {
          // CSS pixels -> emulated DIP -> actual capture pixels. Never return a full-page fallback.
          const sx = (this.cssScale * size.width) / bounds.width;
          const sy = (this.cssScale * size.height) / bounds.height;
          const x = Math.max(0, Math.ceil(region.x * sx));
          const y = Math.max(0, Math.ceil(region.y * sy));
          const width = Math.min(size.width, Math.floor((region.x + region.width) * sx)) - x;
          const height = Math.min(size.height, Math.floor((region.y + region.height) * sy)) - y;
          if (width < 1 || height < 1) throw Error('选区过小');
          result = image.crop({ x, y, width, height });
          if (result.isEmpty() || result.getSize().width !== width || result.getSize().height !== height)
            throw Error('选区发生变化');
        }
        const png = result.toPNG();
        if (region && png.length > 4 * 1024 * 1024) throw Error('选区过大，请改用区域截图');
        if (png.length > 32 * 1024 * 1024) throw Error('截图过大，请缩小窗口再试');
        return {
          source,
          zoom,
          capturedAt: Date.now(),
          width: region ? result.getSize().width / dpr : bounds.width,
          height: region ? result.getSize().height / dpr : bounds.height,
          dpr,
          dataUrl: 'data:image/png;base64,' + png.toString('base64'),
        };
      } catch (err) {
        if (!(err instanceof Error) || !/UnknownVizError|CaptureTimeout/.test(err.message)) throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw Error(failed);
  }
  dispose() {
    this.win.off('show', this.show);
    this.win.off('restore', this.show);
    this.detach();
    if (!this.wc.isDestroyed()) this.wc.close({ waitForBeforeUnload: false });
  }
}
