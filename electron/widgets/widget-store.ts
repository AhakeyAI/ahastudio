// HTML widgets of the person's conversations: every version kept, one JSON state, the newest version's errors.
// Limits, edit rules and error keeping follow Pi Roam's html-widgets plugin (https://github.com/earendil-works/pi,
// apps/roam/plugins/html-widgets/store.ts). Copyright (c) 2026 Earendil Inc. — MIT License. See THIRD_PARTY_NOTICES.md.

import { randomBytes } from 'node:crypto';
import type { AppState } from '../persistence/sqlite/client.js';
import { WIDGET_ERROR_MAX } from './widget-frame.js';
import { applyWidgetOps, type WidgetStateValue } from './widget-ops.js';

export const WIDGET_HTML_MAX = 1024 * 1024;
export const WIDGET_STATE_MAX = 1024 * 1024;
export const WIDGET_NAME_MAX = 80;
export const WIDGET_ERRORS_KEPT = 20;
export const WIDGET_EDITS_MAX = 100;

export interface WidgetError { source: string; text: string; at: number }

export interface WidgetRecord {
  id: string;
  sessionId: string;
  name: string;
  /** The person allowed https requests for this widget. */
  network: boolean;
  pinned?: boolean;
  latest: number;
  createdAt: number;
  updatedAt: number;
  /** What the newest version hit where it was shown; a new version clears it. */
  errors: WidgetError[];
}

export interface WidgetEditOp { old: string; new: string }
export type WidgetChange =
  | { kind: 'record'; record: WidgetRecord }
  | { kind: 'removed'; id: string; sessionId: string }
  | { kind: 'state'; id: string; revision: number; value: WidgetStateValue };

export type WidgetDatabase = Pick<AppState,
  'readWidgets' | 'readWidgetVersion' | 'readWidgetHtml' | 'readWidgetState' | 'saveWidget' | 'saveWidgetState' | 'deleteWidgets'>;

/** A refusal whose text the caller may show as is. */
export class WidgetRefusal extends Error {}

const refuse = (text: string): never => { throw new WidgetRefusal(text); };

export function editedHtml(html: string, edits: readonly WidgetEditOp[]): string {
  let next = html;
  edits.forEach((edit, index) => {
    const at = edit.old ? next.indexOf(edit.old) : -1;
    if (at < 0) refuse(`edit ${index + 1}: \`old\` is not in the HTML; nothing was written`);
    if (next.indexOf(edit.old, at + 1) >= 0) refuse(`edit ${index + 1}: \`old\` occurs more than once; nothing was written`);
    next = next.slice(0, at) + edit.new + next.slice(at + edit.old.length);
  });
  return next;
}

function checkedHtml(html: string): string {
  if (!html.trim()) refuse('the HTML is empty');
  if (Buffer.byteLength(html) > WIDGET_HTML_MAX) refuse('the HTML is larger than 1 MiB');
  return html;
}

export class WidgetStore {
  private readonly records = new Map<string, WidgetRecord>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<(change: WidgetChange) => void>();

  private constructor(
    private readonly db: WidgetDatabase,
    /** Whether the conversation is still open; a closed one takes no new widget. */
    private readonly alive: (sessionId: string) => boolean,
    private readonly now: () => number,
  ) {}

  static async open(db: WidgetDatabase, alive: (sessionId: string) => boolean, now: () => number = Date.now): Promise<WidgetStore> {
    const store = new WidgetStore(db, alive, now);
    for (const row of await db.readWidgets()) {
      const record = row as unknown as WidgetRecord;
      if (typeof record.id === 'string' && typeof record.sessionId === 'string') store.records.set(record.id, record);
    }
    return store;
  }

  onChange(listener: (change: WidgetChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  list(sessionId: string): WidgetRecord[] {
    return [...this.records.values()].filter((one) => one.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt).map((one) => structuredClone(one));
  }

  get(id: string): WidgetRecord | null {
    const record = this.records.get(id);
    return record ? structuredClone(record) : null;
  }

  create(sessionId: string, name: string, html: string): Promise<WidgetRecord> {
    return this.queued(sessionId, async () => {
      if (!this.alive(sessionId)) refuse('this conversation is closed');
      const title = name.replace(/\s+/gu, ' ').trim().slice(0, WIDGET_NAME_MAX);
      if (!title) refuse('a widget needs a name');
      checkedHtml(html);
      const at = this.now();
      const record: WidgetRecord = { id: `w${randomBytes(6).toString('hex')}`, sessionId, name: title, network: false, latest: 1, createdAt: at, updatedAt: at, errors: [] };
      await this.save(record, { number: 1, html });
      return structuredClone(record);
    });
  }

  /** The next version: the whole HTML, or exact replacements in the newest one (all or none). */
  write(id: string, input: { html: string } | { edits: readonly WidgetEditOp[] }): Promise<WidgetRecord> {
    return this.change(id, async (current) => {
      const html = checkedHtml('html' in input ? input.html : editedHtml(await this.html(id, current.latest), input.edits));
      const record = { ...current, latest: current.latest + 1, updatedAt: this.now(), errors: [] };
      await this.save(record, { number: record.latest, html });
      return structuredClone(record);
    });
  }

  async html(id: string, version?: number): Promise<string> {
    const record = this.require(id);
    const number = version ?? record.latest;
    if (number < 1 || number > record.latest) refuse(`this widget has versions 1 to ${record.latest}`);
    return await this.db.readWidgetHtml({ id, version: number }) ?? refuse('this version is no longer stored');
  }

  async state(id: string): Promise<{ revision: number; value: WidgetStateValue }> {
    this.require(id);
    const { revision, document } = await this.db.readWidgetState(id);
    return { revision, value: document ?? {} };
  }

  setPinned(id: string, pinned: boolean): Promise<void> {
    return this.change(id, (record) => this.save({ ...record, pinned }));
  }

  inspect(id: string, version?: number) {
    return this.change(id, async (current) => {
      const number = version ?? current.latest;
      const info = await this.db.readWidgetVersion({ id, version: number });
      if (number < 1 || number > current.latest || info.html === null) return refuse('this version is no longer stored');
      const live = await this.state(id);
      const readOnly = number !== current.latest;
      return {
        version: number, latest: current.latest, revision: live.revision, restoredFrom: info.restoredFrom,
        readOnly, snapshotAt: info.snapshot?.at ?? null, html: info.html,
        state: readOnly ? info.snapshot ?? { revision: 0, value: {} } : live,
      };
    });
  }

  restore(id: string, from: number, latest: number, revision: number, mode: 'snapshot' | 'keep' | 'empty', preview?: () => boolean) {
    return this.change(id, async (current) => {
      if (from >= latest || latest !== current.latest || (await this.state(id)).revision !== revision) return refuse('stale version');
      const html = await this.html(id, from);
      if (preview && !preview()) return refuse('stale version');
      const record = { ...current, latest: latest + 1, updatedAt: this.now(), errors: [] };
      await this.save(record, { number: record.latest, html, restore: { from, revision, mode } });
      return structuredClone(record);
    });
  }

  changeState(id: string, ops: readonly unknown[], guard?: (revision: number) => boolean): Promise<{ revision: number }> {
    return this.change(id, async () => {
      const { revision, value } = await this.state(id);
      if (guard && !guard(revision)) return refuse('stale version');
      let next: WidgetStateValue = {};
      try { next = applyWidgetOps(value, ops); } catch (error) { refuse(error instanceof Error ? error.message : String(error)); }
      if (Buffer.byteLength(JSON.stringify(next)) > WIDGET_STATE_MAX) refuse('the state would be larger than 1 MiB');
      const saved = await this.db.saveWidgetState({ id, revision, value: next });
      this.emit({ kind: 'state', id, revision: saved, value: next });
      return { revision: saved };
    });
  }

  // Validate behind any pending publish or state write, including when the person confirms a send.
  validate(id: string, version: number, revision: number, active: () => boolean) {
    return this.change(id, async (current) =>
      current.latest === version && (await this.state(id)).revision === revision && active());
  }

  /** Errors of an older version, a repeated text and everything past the first 20 are dropped. */
  reportError(id: string, version: number, source: string, text: string, active?: () => boolean): Promise<void> {
    return this.change(id, async (current) => {
      if (active && !active()) return;
      const shown = text.slice(0, WIDGET_ERROR_MAX);
      if (version !== current.latest || !shown.trim() || current.errors.length >= WIDGET_ERRORS_KEPT || current.errors.some((one) => one.text === shown)) return;
      await this.save({ ...current, errors: [...current.errors, { source: source.slice(0, 20), text: shown, at: this.now() }] });
    });
  }

  setNetwork(id: string, network: boolean): Promise<void> {
    // What the last setting blocked says nothing about the next one.
    return this.change(id, (current) => this.save({ ...current, network, errors: [] }));
  }

  remove(id: string): Promise<void> {
    return this.change(id, (current) => this.drop([current]));
  }

  removeSession(sessionId: string): Promise<void> {
    return this.queued(sessionId, () => this.drop([...this.records.values()].filter((one) => one.sessionId === sessionId)));
  }

  /** Widgets whose conversation went away while their removal could not be saved. */
  async sweep(): Promise<void> {
    const gone = new Set([...this.records.values()].map((one) => one.sessionId).filter((sessionId) => !this.alive(sessionId)));
    for (const sessionId of gone) await this.removeSession(sessionId);
  }

  async settled(): Promise<void> {
    await Promise.allSettled([...this.queues.values()]);
  }

  private async drop(records: WidgetRecord[]): Promise<void> {
    if (!records.length) return;
    await this.db.deleteWidgets(records.map((one) => one.id));
    for (const { id, sessionId } of records) {
      this.records.delete(id);
      this.emit({ kind: 'removed', id, sessionId });
    }
  }

  private require(id: string): WidgetRecord {
    return this.records.get(id) ?? refuse('no such widget');
  }

  private async save(record: WidgetRecord, version?: Parameters<WidgetDatabase['saveWidget']>[0]['version']): Promise<void> {
    await this.db.saveWidget({ id: record.id, record: record as unknown as Record<string, unknown>, ...(version ? { version } : {}) });
    this.records.set(record.id, record);
    this.emit({ kind: 'record', record: structuredClone(record) });
  }

  private emit(change: WidgetChange): void {
    for (const listener of [...this.listeners]) {
      try { listener(change); } catch (error) { console.warn('[widgets] listener failed', error); }
    }
  }

  private async change<T>(id: string, work: (current: WidgetRecord) => Promise<T>): Promise<T> {
    return this.queued(this.require(id).sessionId, () => work(this.require(id)));
  }

  // One queue per conversation, so closing it cannot race a widget still being made.
  private queued<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(sessionId) ?? Promise.resolve()).then(work, work);
    const settled = run.catch(() => undefined).finally(() => { if (this.queues.get(sessionId) === settled) this.queues.delete(sessionId); });
    this.queues.set(sessionId, settled);
    return run;
  }
}
