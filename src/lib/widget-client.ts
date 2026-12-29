// Renderer copies of widget records, the theme widgets draw with, and which widget frames stay loaded.

import { useEffect, useSyncExternalStore } from 'react';
import type { WidgetEvent, WidgetRecord, WidgetTheme } from '../types';

export const widgetsApi = () => (typeof window === 'undefined' ? undefined : window.vibeMeet?.widgets);

type Listener = () => void;

/** Records by id (`null`: deleted), fed by the host's events; a conversation's list is asked for once. */
class WidgetRecords {
  enabled = false;
  canvas = false;
  private checked = false;
  private readonly records = new Map<string, WidgetRecord | null>();
  private readonly lists = new Map<string, WidgetRecord[]>();
  private readonly asked = new Set<string>();
  private readonly listeners = new Set<Listener>();
  private readonly eventListeners = new Set<(event: WidgetEvent) => void>();
  private stop: (() => void) | null = null;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.start();
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  onEvent(listener: (event: WidgetEvent) => void): () => void {
    this.start();
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  record(id: string): WidgetRecord | null | undefined { return this.records.get(id); }
  list(sessionId: string): WidgetRecord[] | undefined { return this.lists.get(sessionId); }

  loadRecord(id: string): void {
    if (this.records.has(id) || this.asked.has(id)) return;
    this.asked.add(id);
    void widgetsApi()?.get({ id }).then((res) => {
      // An event that came meanwhile is newer than this answer.
      if (res.ok && !this.records.has(id)) this.put(id, res.value);
      else if (!res.ok) this.asked.delete(id);
    }, () => { this.asked.delete(id); });
  }

  loadList(sessionId: string): void {
    const key = `list:${sessionId}`;
    if (this.asked.has(key)) return;
    this.asked.add(key);
    void widgetsApi()?.list({ sessionId }).then((res) => {
      if (!res.ok) {
        this.asked.delete(key);
        return;
      }
      for (const record of res.value) if (!this.records.has(record.id)) this.records.set(record.id, record);
      this.relist(sessionId);
      this.emit();
    }, () => { this.asked.delete(key); });
  }

  put(id: string, record: WidgetRecord | null): void {
    const sessionId = record?.sessionId ?? this.records.get(id)?.sessionId;
    this.records.set(id, record);
    if (sessionId) this.relist(sessionId);
    this.emit();
  }

  private relist(sessionId: string): void {
    this.lists.set(sessionId, [...this.records.values()]
      .filter((one): one is WidgetRecord => one?.sessionId === sessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt));
  }

  private start(): void {
    if (!this.checked && widgetsApi()) {
      this.checked = true;
      void widgetsApi()?.enabled().then((res) => {
        if (res.ok) { this.enabled = res.value.enabled; this.canvas = res.value.canvas; this.emit(); }
      });
    }
    this.stop ??= widgetsApi()?.onEvent((event) => {
      if (event.kind === 'enabled') { this.enabled = event.enabled; this.canvas = event.canvas; this.emit(); }
      if (event.kind === 'record') this.put(event.record.id, event.record);
      else if (event.kind === 'removed') this.put(event.id, null);
      for (const listener of [...this.eventListeners]) listener(event);
    }) ?? null;
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export const widgetRecords = new WidgetRecords();

export function useWidgetsEnabled() {
  return useSyncExternalStore(widgetRecords.subscribe, () => widgetRecords.enabled, () => false);
}

export function useCanvasEnabled() {
  return useSyncExternalStore(widgetRecords.subscribe, () => widgetRecords.canvas, () => false);
}

export function openCanvas(record: WidgetRecord, version: number) {
  window.dispatchEvent(new CustomEvent('aha-open-canvas', { detail: { id: record.id, sessionId: record.sessionId, version } }));
}

/** The widget's record: undefined while it is asked for, null once it was deleted. */
export function useWidget(id: string): WidgetRecord | null | undefined {
  const record = useSyncExternalStore(widgetRecords.subscribe, () => widgetRecords.record(id), () => undefined);
  useEffect(() => widgetRecords.loadRecord(id), [id]);
  return record;
}

const NO_WIDGETS: WidgetRecord[] = [];

/** A conversation's widgets, last changed first. */
export function useWidgets(sessionId: string | null): WidgetRecord[] {
  const list = useSyncExternalStore(widgetRecords.subscribe, () => (sessionId ? widgetRecords.list(sessionId) : undefined), () => undefined);
  useEffect(() => { if (sessionId) widgetRecords.loadList(sessionId); }, [sessionId]);
  return list ?? NO_WIDGETS;
}

const THEME_COLORS: Record<string, string> = {
  '--aha-text': '--ink-primary',
  '--aha-strong': '--ink-strong',
  '--aha-muted': '--ink-muted',
  '--aha-faint': '--ink-faint',
  '--aha-surface': '--bg-surface',
  '--aha-surface-2': '--bg-code',
  '--aha-hover': '--bg-hover',
  '--aha-border': '--border-subtle',
  '--aha-border-strong': '--border-strong',
  '--aha-accent': '--accent',
  '--aha-accent-text': '--accent-ink',
  '--aha-accent-soft': '--accent-soft',
  '--aha-link': '--accent-text',
  // The text-safe variants: a widget uses one colour for small text and for fills.
  '--aha-success': '--status-success-ink',
  '--aha-success-soft': '--status-success-soft',
  '--aha-warning': '--status-warning-ink',
  '--aha-warning-soft': '--status-warning-soft',
  '--aha-danger': '--status-danger-ink',
  '--aha-danger-soft': '--status-danger-soft',
  '--aha-chart-1': '--chart-1',
  '--aha-chart-2': '--chart-2',
  '--aha-chart-3': '--chart-3',
  '--aha-chart-4': '--chart-4',
  '--aha-chart-5': '--chart-5',
  '--aha-chart-6': '--chart-6',
};

/** App tokens nest and mix; a frame has none of them, so it gets the values they come to now. */
function readTheme(): WidgetTheme {
  const root = document.documentElement;
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;transition:none!important;animation:none!important';
  document.body.appendChild(probe);
  const vars: Record<string, string> = {};
  try {
    for (const [name, token] of Object.entries(THEME_COLORS)) {
      probe.style.color = `var(${token})`;
      vars[name] = getComputedStyle(probe).color;
    }
    for (const [name, token] of [['--aha-font', '--font-sans'], ['--aha-mono', '--font-mono']] as const) {
      probe.style.fontFamily = `var(${token})`;
      vars[name] = getComputedStyle(probe).fontFamily.slice(0, 300);
    }
  } finally {
    probe.remove();
  }
  return { dark: root.dataset.appearance === 'dark', vars };
}

let theme: WidgetTheme | null = null;
const themeListeners = new Set<Listener>();
let themeObserver: MutationObserver | null = null;

export const widgetTheme = {
  get(): WidgetTheme {
    theme ??= readTheme();
    return theme;
  },
  subscribe(listener: Listener): () => void {
    themeListeners.add(listener);
    themeObserver ??= (() => {
      const observer = new MutationObserver(() => {
        theme = null;
        for (const one of [...themeListeners]) one();
      });
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-appearance', 'style'] });
      return observer;
    })();
    return () => { themeListeners.delete(listener); };
  },
};

/** Last height each version took, so a card that loads again keeps its place in the timeline. */
const heights = new Map<string, number>();
export const widgetHeights = {
  get: (id: string, version: number): number | undefined => heights.get(`${id}:${version}`),
  set: (id: string, version: number, height: number): void => { heights.set(`${id}:${version}`, height); },
};

/** Loaded frames the person worked in that may stay loaded far off screen: what was typed there is lost by unloading. */
export const KEPT_TOUCHED_FRAMES = 6;
const parked = new Map<object, () => void>();

export const parkedFrames = {
  /** A touched frame left the screen: it stays until enough others were parked after it. */
  park(owner: object, unload: () => void): void {
    parked.delete(owner);
    parked.set(owner, unload);
    while (parked.size > KEPT_TOUCHED_FRAMES) {
      const [oldest, drop] = parked.entries().next().value!;
      parked.delete(oldest);
      drop();
    }
  },
  leave(owner: object): void { parked.delete(owner); },
};
