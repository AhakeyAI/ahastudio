// A widget version as the `aha-widget:` protocol serves it: the stored HTML after the bridge script, under its own CSP.
// Bridge, CSP and page assembly adapted from Pi Roam's html-widgets plugin (https://github.com/earendil-works/pi,
// apps/roam/plugins/html-widgets/{frame,state-bridge}.ts). Copyright (c) 2026 Earendil Inc. — MIT License.
// See THIRD_PARTY_NOTICES.md.
//
// The sandbox gives a widget an opaque origin: it reaches no preload API, no `app:` file and no storage. It has no
// network unless the person allowed it for that widget: its author read the person's code. CSP cannot stop WebRTC, so
// `preload.cjs` removes it from every subframe.

import { WIDGET_BASE_STYLE } from './widget-base-style.js';
import { applyWidgetOps, diffWidgetState } from './widget-ops.js';

export const WIDGET_SCHEME = 'aha-widget';
export const WIDGET_CHANNEL = 'aha-widget';
export const WIDGET_ERROR_MAX = 2_000;
export const WIDGET_SEND_MAX = 64 * 1024;
export const WIDGET_PRESENCE_MAX = 4 * 1024;

export interface WidgetTheme { dark: boolean; vars: Record<string, string> }

export function widgetFrameHeaders(network: boolean): Record<string, string> {
  const remote = network ? ' https:' : '';
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-dns-prefetch-control': 'off',
    // The app page is cross-origin isolated, so every frame in it needs its own COEP and CORP. `credentialless` lets an
    // allowed widget load CDN files that carry no CORP header.
    'cross-origin-embedder-policy': 'credentialless',
    'cross-origin-resource-policy': 'cross-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), display-capture=(), clipboard-read=(), usb=(), serial=(), hid=()',
    'content-security-policy': [
      "default-src 'none'",
      `script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'${remote}`,
      `style-src 'unsafe-inline'${remote}`,
      `img-src data: blob:${remote}`,
      `font-src data:${remote}`,
      `media-src data: blob:${remote}`,
      `connect-src ${network ? 'https:' : "'none'"}`,
      'worker-src blob:',
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      // Without `allow-forms` a form's submit event never fires; `form-action` still keeps it from going anywhere.
      "form-action 'none'",
      'sandbox allow-scripts allow-forms allow-modals',
    ].join('; '),
  };
}

interface BridgeConfig { channel: string; errorMax: number; sendMax: number; presenceMax: number; theme: WidgetTheme; workspace: boolean }

/** Runs in the frame, before the widget's own scripts. Self-contained: only its source text reaches the frame. */
function widgetBridge(config: BridgeConfig, applyOps: typeof applyWidgetOps, diffState: typeof diffWidgetState): void {
  const win = globalThis as any;
  const doc = win.document;
  const parent = win.parent;
  const post = (message: Record<string, unknown>) => { try { parent.postMessage({ channel: config.channel, ...message }, '*'); } catch { /* the view is gone */ } };
  const here = String(win.location.href);
  const textOf = (values: unknown[]) => values.map((value) => {
    try { return typeof value === 'string' ? value : value instanceof Error ? String(value.stack || value) : JSON.stringify(value); } catch { return String(value); }
  }).join(' ').split(here).join('widget').slice(0, config.errorMax);
  const report = (source: string, values: unknown[]) => post({ kind: 'error', source, text: textOf(values) });
  const consoleError = console.error;
  console.error = (...values: unknown[]) => { report('console', values); consoleError.apply(console, values); };
  win.addEventListener('error', (event: any) => report('uncaught', [event.error || event.message, event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : ''].filter(Boolean)));
  win.addEventListener('unhandledrejection', (event: any) => report('uncaught', [event.reason || 'Unhandled promise rejection']));
  win.addEventListener('securitypolicyviolation', (event: any) => report('blocked', [`Blocked by the widget's security policy: ${event.violatedDirective}`, event.blockedURI || '']));

  // The policy stops a form or link that leaves the page, but the frame would then show a browser error page instead of
  // the widget. The widget's own submit and click handlers still run.
  const stay = (what: string) => report('console', [`${what} cannot leave the widget; use aha.send or handle it in a script`]);
  win.addEventListener('submit', (event: any) => {
    if ((event.submitter?.formMethod || event.target?.method) !== 'dialog') event.preventDefault();
  }, true);
  win.HTMLFormElement.prototype.submit = () => stay('A form');
  win.addEventListener('click', (event: any) => {
    const link = event.composedPath().find((one: any) => one.tagName?.toLowerCase() === 'a' && one.hasAttribute('href'));
    if (!link || event.defaultPrevented || /^(#|javascript:)/i.test(link.getAttribute('href').trim())) return;
    event.preventDefault();
    stay('A link');
  });

  const showTheme = (theme: WidgetTheme) => {
    const root = doc.documentElement;
    root.style.colorScheme = theme.dark ? 'dark' : 'light';
    root.dataset.theme = theme.dark ? 'dark' : 'light';
    for (const [name, value] of Object.entries(theme.vars)) root.style.setProperty(name, value);
  };
  let theme = config.theme;
  const themeWatchers = new Set<(theme: { dark: boolean }) => void>();
  showTheme(theme);

  const json = (value: unknown, max: number, call: string) => {
    const text = JSON.stringify(value === undefined ? null : value);
    if (text === undefined) throw new Error(`${call}: the value is not JSON`);
    if (text.length > max) throw new Error(`${call}: the value is ${text.length} characters of JSON; at most ${max}`);
    return text;
  };
  let calls = 0;
  const waiting = new Map<string, { resolve: (value?: unknown) => void; reject: (error: Error) => void }>();
  const ask = (kind: string, payload: Record<string, unknown>) => new Promise<unknown>((resolve, reject) => {
    const id = `${kind}-${++calls}`;
    waiting.set(id, { resolve, reject });
    post({ kind, id, ...payload });
  });

  // The frame's own changes stay on top of every pushed value until one of at least their revision arrives.
  type Batch = { id: string; ops: unknown[]; revision?: number };
  let server: any;
  let revision = -1;
  let shown: any;
  let batches: Batch[] = [];
  const stateWatchers = new Set<(state: any, info: { pending: number }) => void>();
  const loaded: ((state: any) => void)[] = [];
  let showings = 0;
  const pending = () => batches.filter((batch) => batch.revision === undefined).length;
  // The displayed draft includes all optimistic batches that have not yet arrived in a state push.
  const displayedRevision = () => revision + batches.length;
  const call = (watcher: (...args: any[]) => void, ...args: unknown[]) => { try { watcher(...args); } catch (error) { console.error(error); } };
  const show = () => {
    if (server === undefined) return;
    batches = batches.filter((batch) => batch.revision === undefined || batch.revision > revision);
    let value = server;
    for (const batch of batches) { try { value = applyOps(value, batch.ops); } catch { /* it no longer applies here; its answer settles it */ } }
    shown = value;
    const showing = ++showings;
    for (const watcher of [...stateWatchers]) {
      if (showing !== showings) return;
      call(watcher, shown, { pending: pending() });
    }
  };
  const getState = (): Promise<any> => shown !== undefined ? Promise.resolve(shown) : new Promise((resolve) => loaded.push(resolve));
  const state = Object.freeze({
    get value() { return shown; },
    get pending() { return pending(); },
    get: getState,
    watch(watcher: (state: any, info: { pending: number }) => void) {
      stateWatchers.add(watcher);
      if (shown !== undefined) call(watcher, shown, { pending: pending() });
      return () => { stateWatchers.delete(watcher); };
    },
    async change(change: (draft: any) => void): Promise<void> {
      if (shown === undefined) await getState();
      const draft = JSON.parse(JSON.stringify(shown));
      change(draft);
      const ops = diffState(shown, JSON.parse(JSON.stringify(draft)));
      if (!ops.length) return;
      const batch: Batch = { id: '', ops };
      const answer = ask('change', { ops, revision: displayedRevision() });
      batch.id = `change-${calls}`;
      batches.push(batch);
      show();
      await answer;
    },
  });

  let windows: any[] = [];
  let windowsKnown = false;
  const presenceWatchers = new Set<(windows: any[]) => void>();
  let presenceJson = 'null';
  let presenceTimer: unknown;
  let presenceSent = 0;
  const presence = Object.freeze({
    get windows() { return windows; },
    get me() { return windows.find((one) => one.me); },
    watch(watcher: (windows: any[]) => void) {
      presenceWatchers.add(watcher);
      if (windowsKnown) call(watcher, windows);
      return () => { presenceWatchers.delete(watcher); };
    },
    set(value: unknown) {
      presenceJson = json(value, config.presenceMax, 'aha.presence.set');
      presenceTimer ??= setTimeout(() => {
        presenceTimer = undefined;
        presenceSent = Date.now();
        post({ kind: 'presence-set', json: presenceJson });
      }, Math.max(0, presenceSent + 100 - Date.now()));
    },
  });

  let workspace: any;
  let workspaceShown: { seq: number; snapshot: any } | undefined;
  const workspaceWatchers = new Set<(snapshot: any) => void>();
  const showWorkspace = (next: { seq: number; snapshot: any }) => {
    if (workspaceShown && next.seq <= workspaceShown.seq) return;
    workspaceShown = next;
    for (const watcher of [...workspaceWatchers]) call(watcher, next.snapshot);
  };
  if (config.workspace) {
    workspace = Object.freeze({
      get: async () => ((await ask('workspace', { watch: false })) as { snapshot: unknown }).snapshot,
      watch(watcher: (snapshot: any) => void) {
        const first = !workspaceWatchers.size;
        workspaceWatchers.add(watcher);
        if (workspaceShown) call(watcher, workspaceShown.snapshot);
        if (first) ask('workspace', { watch: true }).then((value: any) => showWorkspace(value), (error) => console.error(error));
        return () => { workspaceWatchers.delete(watcher); };
      },
      readDoc: async (path: unknown) => ask('workspace-doc', { path: String(path) }),
    });
  }

  const run = async (id: string, code: string) => {
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () { /* only its constructor is used */ }).constructor;
      const value = await new AsyncFunction(code)();
      post({ kind: 'answer', id, ok: true, json: value === undefined ? undefined : JSON.stringify(value) });
    } catch (error) {
      post({ kind: 'answer', id, ok: false, error: textOf([error]) });
    }
  };

  win.addEventListener('message', (event: any) => {
    if (event.source !== parent) return;
    const message = event.data;
    if (!message || message.channel !== config.channel) return;
    if (message.kind === 'state') {
      server = message.value;
      revision = message.revision;
      show();
      for (const resolve of loaded.splice(0)) resolve(shown);
    } else if (message.kind === 'presence') {
      windows = Object.freeze(message.windows) as any[];
      windowsKnown = true;
      for (const watcher of [...presenceWatchers]) call(watcher, windows);
    } else if (message.kind === 'theme') {
      theme = message.theme;
      showTheme(theme);
      for (const watcher of [...themeWatchers]) call(watcher, { dark: theme.dark });
    } else if (message.kind === 'workspace') showWorkspace(message.value);
    else if (message.kind === 'run') void run(message.id, message.code);
    else if (message.kind === 'settled' && waiting.has(message.id)) {
      const { resolve, reject } = waiting.get(message.id)!;
      waiting.delete(message.id);
      const batch = batches.find((entry) => entry.id === message.id);
      if (message.ok) {
        if (batch) batch.revision = message.revision;
        resolve(message.value);
      } else {
        if (batch) batches = batches.filter((entry) => entry !== batch);
        reject(new Error(String(message.error)));
      }
      if (batch) show();
    }
  });

  Object.defineProperty(win, 'aha', { enumerable: false, value: Object.freeze({
    state,
    presence,
    ...(workspace ? { workspace } : {}),
    send: async (value: unknown) => {
      if (shown === undefined) await getState();
      await ask('send', { json: json(value, config.sendMax, 'aha.send'), revision: displayedRevision() });
    },
    fill: async (value: unknown) => {
      if (shown === undefined) await getState();
      await ask('fill', { json: json(value, config.sendMax, 'aha.fill'), revision: displayedRevision() });
    },
    theme: Object.freeze({
      get dark() { return theme.dark; },
      watch(watcher: (theme: { dark: boolean }) => void) {
        themeWatchers.add(watcher);
        call(watcher, { dark: theme.dark });
        return () => { themeWatchers.delete(watcher); };
      },
    }),
  }) });

  let height = 0;
  const measure = () => {
    const now = Math.ceil(doc.documentElement.getBoundingClientRect().height);
    if (now > 0 && now !== height) { height = now; post({ kind: 'size', height }); }
  };
  new win.ResizeObserver(measure).observe(doc.documentElement);
  win.addEventListener('load', measure);
  post({ kind: 'ready' });
}

/**
 * `html` with the bridge in front of everything but a leading doctype: the parser puts a script there into the head,
 * before the widget's own scripts, whatever its markup holds; before the doctype it would switch to quirks mode.
 */
export function framedPage(html: string, theme: WidgetTheme, access: { workspace?: boolean } = {}): string {
  const config: BridgeConfig = {
    channel: WIDGET_CHANNEL, errorMax: WIDGET_ERROR_MAX, sendMax: WIDGET_SEND_MAX, presenceMax: WIDGET_PRESENCE_MAX, theme, workspace: access.workspace === true,
  };
  const inline = (source: string) => source.replace(/<(?=\/script|!--)/gi, '\\x3c');
  const script = `<script>(${inline(widgetBridge.toString())})(${JSON.stringify(config).replace(/</g, '\\u003c')},${inline(applyWidgetOps.toString())},${inline(diffWidgetState.toString())});document.currentScript.remove()</script>`;
  const head = `${script}${WIDGET_BASE_STYLE}`;
  const doctype = /^(?:\s|<!--[\s\S]*?-->)*<!doctype\s+html\b[^>]*>/i.exec(html);
  if (!doctype) return `<!doctype html>${head}${html}`;
  return `${html.slice(0, doctype[0].length)}${head}${html.slice(doctype[0].length)}`;
}
