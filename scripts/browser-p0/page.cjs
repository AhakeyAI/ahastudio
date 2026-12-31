// Disposable P0 host. No application preload, IPC, or persisted workspace.
const { WebContentsView, screen } = require('electron');
const { setTimeout: wait } = require('node:timers/promises');
const assert = require('node:assert/strict');
const preferences = { nodeIntegration: false, sandbox: true, contextIsolation: true, webSecurity: true };

// One registration per event, before creating any page. Only these test origins
// are admitted. This is deliberately not a general-purpose public URL policy.
function installPolicy(session, origins, audit) {
  const allowed = raw => {
    try {
      const url = new URL(raw);
      return !url.username && !url.password && origins.includes(url.origin);
    } catch { return false; }
  };
  session.webRequest.onBeforeRequest((details, done) => {
    const cancel = !allowed(details.url);
    if (cancel) audit.push({ type: details.resourceType, path: new URL(details.url).pathname.slice(0, 50) });
    done({ cancel });
  });
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
  session.on('will-download', event => event.preventDefault());
  return allowed;
}

class Page {
  constructor(win, session, allowed) {
    this.win = win;
    this.allowed = allowed;
    this.view = new WebContentsView({ webPreferences: { ...preferences, session } });
    this.wc = this.view.webContents;
    this.lease = 0;
    this.layoutRepairs = 0;
    this.layoutError = false;
    this.attached = false;
    this.deniedPopups = 0;
    this.deniedFrames = 0;
    this.generation = 0;
    this.wc.setWindowOpenHandler(() => {
      this.deniedPopups++;
      return { action: 'deny' };
    });
    for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
      this.wc.on(name, e => {
        if (allowed(e.url)) return;
        if (name === 'will-frame-navigate' && !e.isMainFrame) this.deniedFrames++;
        e.preventDefault();
      });
    }
    this.wc.on('did-start-navigation', () => { this.generation++; });
    this.onShow = () => {
      if (this.attached && this.view.getVisible() && !this.wc.isDestroyed()) this.setBounds(this.bounds);
    };
    win.on('show',this.onShow);
    win.on('restore',this.onShow);
    this.onClose = () => this.dispose();
    win.once('closed', this.onClose);
  }
  attach(bounds) {
    if (!this.attached) this.win.contentView.addChildView(this.view);
    this.attached = true;
    this.setBounds(bounds);
    this.setVisible(true);
  }
  detach() {
    if (!this.attached) return;
    clearTimeout(this.watchdog);
    this.endLayout();
    this.attached = false;
    this.generation++;
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(this.view);
  }
  setBounds(bounds) {
    assert.ok(this.attached);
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
    this.layoutError = false;
    const current = () => generation === this.generation && this.attached &&
      !this.wc.isDestroyed() && this.view.getVisible() && !this.win.isDestroyed() &&
      this.win.isVisible() && !this.win.isMinimized();
    const verify = async (attempt) => {
      if (!current()) return;
      let timer;
      try {
        const [width,height] = await Promise.race([
          this.wc.executeJavaScriptInIsolatedWorld(1001,[{code:'[innerWidth,innerHeight]'}]),
          new Promise((_,reject)=>{ timer=setTimeout(()=>reject(Error('viewport timeout')),250); })
        ]);
        if (!current()) return;
        const zoom=this.wc.getZoomFactor();
        if (Math.abs(width*zoom-this.bounds.width)<=Math.max(1,zoom) &&
            Math.abs(height*zoom-this.bounds.height)<=Math.max(1,zoom)) return;
      } catch {
        if (!current()) return;
      } finally { clearTimeout(timer); }
      if (attempt>=2) {
        this.layoutError=true;
        this.win.emit('p0-layout-stalled',this);
        return;
      }
      this.layoutRepairs++;
      this.beginLayout();
      this.view.setBounds(this.bounds);
      this.wc.invalidate();
      this.watchdog=setTimeout(()=>void verify(attempt+1),120);
    };
    this.watchdog=setTimeout(()=>void verify(0),100);
  }
  // Keep the compositor live only while the divider is moving or a shot is pending.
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
    this.lease = 0;
    if (this.previousThrottle && !this.wc.isDestroyed()) this.wc.setBackgroundThrottling(true);
  }
  setVisible(value) {
    assert.ok(this.attached);
    this.generation++;
    if (value) this.beginLayout();
    else this.endLayout();
    this.view.setVisible(value);
    if (value) this.checkLayout();
    else clearTimeout(this.watchdog);
  }
  focus() {
    assert.ok(this.attached && this.view.getVisible());
    this.wc.focus();
  }
  navigate(url) {
    if (!this.allowed(url)) throw Error('P0 navigation refused');
    return this.wc.loadURL(url);
  }
  async capture() {
    assert.ok(this.attached && this.view.getVisible());
    const before = this.generation;
    const bounds = this.bounds;
    const live = () => !this.layoutError && before === this.generation && !this.wc.isDestroyed() &&
      !this.win.isDestroyed() && this.win.isVisible() && !this.win.isMinimized();
    const scale = () => screen.getDisplayMatching(this.win.getBounds()).scaleFactor;
    const factor = scale();
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!live() || factor !== scale()) return null;
      this.beginLayout();
      if (attempt) {
        // Republish the latest geometry without reloading or moving focus.
        this.view.setBounds(bounds);
        this.wc.invalidate();
        await wait(40 * attempt);
        if (!live()) return null;
      }
      let timer;
      try {
        const image = await Promise.race([
          this.wc.capturePage(),
          new Promise((_,reject) => { timer = setTimeout(() => reject(Error('CaptureTimeout')), 750); })
        ]);
        if (!live() || factor !== scale()) return null;
        const size = image.getSize();
        if (!image.isEmpty() && Math.abs(size.width - bounds.width * factor) <= 1 &&
          Math.abs(size.height - bounds.height * factor) <= 1) return image;
      } catch (err) {
        if (!live()) return null;
        if (!/UnknownVizError|CaptureTimeout/.test(err.message)) throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    // No overlay was installed. Leave the original live view in place.
    return null;
  }
  dispose() {
    this.win.off('show',this.onShow);
    this.win.off('restore',this.onShow);
    this.win.off('closed', this.onClose);
    this.detach();
    if (!this.wc.isDestroyed()) this.wc.close({ waitForBeforeUnload: false });
  }
}
module.exports = { Page, installPolicy, preferences };
