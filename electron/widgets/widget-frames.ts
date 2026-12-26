// The open windows of HTML widgets: which version each shows, its live value, and code run in one of them.
// Adapted from Pi Roam's html-widgets plugin (https://github.com/earendil-works/pi, apps/roam/plugins/html-widgets/frames.ts).
// Copyright (c) 2026 Earendil Inc. — MIT License. See THIRD_PARTY_NOTICES.md.

import { randomBytes } from 'node:crypto';
import { framedPage, WIDGET_SCHEME, widgetFrameHeaders, type WidgetTheme } from './widget-frame.js';
import { WidgetRefusal, type WidgetStore } from './widget-store.js';

export interface WidgetWindow {
  frame: string;
  version: number;
  place: 'inline' | 'dialog';
  visible: boolean;
  width: number;
  height: number;
  since: number;
  value: unknown;
}

interface OpenFrame extends WidgetWindow {
  widgetId: string;
  token: string;
  network: boolean;
  theme: WidgetTheme;
  ready: boolean;
}

export type WidgetFrameEvent =
  | { kind: 'windows'; id: string; windows: WidgetWindow[] }
  | { kind: 'run'; frame: string; call: string; code: string };

export type WidgetRunResult = { ok: true; json?: string } | { ok: false; error: string };

export class WidgetFrames {
  private readonly frames = new Map<string, OpenFrame>();
  private readonly runs = new Map<string, { frame: string; settle: (result: WidgetRunResult) => void }>();
  private readonly readyWaits = new Set<() => void>();
  private seq = 0;

  constructor(private readonly store: WidgetStore, private readonly emit: (event: WidgetFrameEvent) => void) {}

  /** A new window's address. The token is one unguessable host name, so windows share no origin and no address. */
  open(input: { id: string; version?: number; place: 'inline' | 'dialog'; theme: WidgetTheme }) {
    const record = this.store.get(input.id);
    if (!record) throw new WidgetRefusal('no such widget');
    const version = input.version ?? record.latest;
    if (version < 1 || version > record.latest) throw new WidgetRefusal(`this widget has versions 1 to ${record.latest}`);
    const frame: OpenFrame = {
      frame: `f${++this.seq}`, widgetId: record.id, token: randomBytes(20).toString('hex'), version, network: record.network, theme: input.theme,
      place: input.place, visible: true, width: 0, height: 0, since: Date.now(), value: null, ready: false,
    };
    this.frames.set(frame.frame, frame);
    this.announce(record.id);
    return { frame: frame.frame, url: `${WIDGET_SCHEME}://${frame.token}/`, version, network: record.network };
  }

  update(id: string, patch: { visible?: boolean; width?: number; height?: number; ready?: true; value?: unknown }): boolean {
    const frame = this.frames.get(id);
    if (!frame) return false;
    const { ready, ...shown } = patch;
    Object.assign(frame, shown);
    if (ready && !frame.ready) {
      frame.ready = true;
      for (const wake of [...this.readyWaits]) wake();
    }
    if (shown.visible !== undefined || 'value' in shown) this.announce(frame.widgetId);
    return true;
  }

  /** The widget and version behind a window, for what its bridge reports. */
  owner(id: string): { widgetId: string; version: number } | null {
    const frame = this.frames.get(id);
    return frame ? { widgetId: frame.widgetId, version: frame.version } : null;
  }

  close(id: string): void {
    const frame = this.frames.get(id);
    if (!frame) return;
    this.frames.delete(id);
    for (const [call, run] of this.runs) if (run.frame === id) this.answer(id, call, { ok: false, error: 'the window closed before it answered' });
    this.announce(frame.widgetId);
  }

  closeAll(): void {
    for (const id of [...this.frames.keys()]) this.close(id);
  }

  windows(widgetId: string): WidgetWindow[] {
    return [...this.frames.values()].filter((one) => one.widgetId === widgetId)
      .map(({ frame, version, place, visible, width, height, since, value }) => ({ frame, version, place, visible, width, height, since, value }));
  }

  async page(url: string): Promise<Response> {
    const token = new URL(url).hostname;
    const frame = [...this.frames.values()].find((one) => one.token === token);
    if (!frame) return new Response('Not found', { status: 404 });
    try {
      const html = await this.store.html(frame.widgetId, frame.version);
      return new Response(framedPage(html, frame.theme), { status: 200, headers: widgetFrameHeaders(frame.network) });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  }

  /** Waits until some window shows `version`; false when none did in time (the conversation is not on screen). */
  async shown(widgetId: string, version: number, waitMs: number, signal?: AbortSignal): Promise<boolean> {
    const showing = () => [...this.frames.values()].some((one) => one.widgetId === widgetId && one.version === version && one.ready);
    if (showing()) return true;
    return new Promise((resolve) => {
      const finish = (value: boolean) => {
        clearTimeout(timer);
        this.readyWaits.delete(check);
        signal?.removeEventListener('abort', stop);
        resolve(value);
      };
      const check = () => { if (showing()) finish(true); };
      const stop = () => finish(false);
      const timer = setTimeout(stop, waitMs);
      this.readyWaits.add(check);
      signal?.addEventListener('abort', stop, { once: true });
    });
  }

  /** Runs the body of an async function in one window: the named one, else the newest that is on screen. */
  run(widgetId: string, input: { frame?: string; code: string; waitMs: number }, signal?: AbortSignal): Promise<WidgetRunResult> {
    const open = [...this.frames.values()].filter((one) => one.widgetId === widgetId && one.ready);
    const target = input.frame ? open.find((one) => one.frame === input.frame) : open.filter((one) => one.visible).at(-1) ?? open.at(-1);
    if (!target) return Promise.resolve({ ok: false, error: input.frame ? 'that window is not open' : 'no window shows this widget now: the person must have the conversation on screen' });
    const call = randomBytes(8).toString('hex');
    return new Promise((resolve) => {
      const stop = () => this.answer(target.frame, call, { ok: false, error: 'stopped' });
      const timer = setTimeout(() => this.answer(target.frame, call, { ok: false, error: `no answer within ${input.waitMs} ms` }), input.waitMs);
      this.runs.set(call, { frame: target.frame, settle: (result) => { clearTimeout(timer); signal?.removeEventListener('abort', stop); resolve(result); } });
      signal?.addEventListener('abort', stop, { once: true });
      this.emit({ kind: 'run', frame: target.frame, call, code: input.code });
    });
  }

  answer(frame: string, call: string, result: WidgetRunResult): boolean {
    const run = this.runs.get(call);
    if (!run || run.frame !== frame) return false;
    this.runs.delete(call);
    run.settle(result);
    return true;
  }

  private announce(widgetId: string): void {
    this.emit({ kind: 'windows', id: widgetId, windows: this.windows(widgetId) });
  }
}
