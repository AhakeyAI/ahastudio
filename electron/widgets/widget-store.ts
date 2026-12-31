// HTML widgets of the person's conversations and Workstreams: every version kept, one JSON state, the newest version's
// errors. A conversation's widget goes with it; a Workstream's stays until the Workstream or the person removes it.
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
  /** The conversation it was made in, kept as a reference; null for one made in a Workstream's panel. */
  sessionId: string | null;
  name: string;
  /** The person allowed https requests for this widget. */
  network: boolean;
  /** An agent changed it since the person allowed the network: off until they allow it again. */
  networkPaused?: boolean;
  latest: number;
  createdAt: number;
  updatedAt: number;
  /** What the newest version hit where it was shown; a new version clears it. */
  errors: WidgetError[];
  /** Absent on records of conversations, also those saved before Workstream widgets existed. */
  scope?: 'session' | 'workstream';
  workstreamId?: string | null;
  /** Shown open in the Workstream's panel; otherwise only listed there. */
  pinned?: boolean;
  /** The widget may read its Workstream's snapshot and shared documents. */
  workspaceRead?: boolean;
}

export type WorkstreamWidget = WidgetRecord & { scope: 'workstream'; workstreamId: string };

export const isWorkstreamWidget = (record: WidgetRecord): record is WorkstreamWidget =>
  record.scope === 'workstream' && typeof record.workstreamId === 'string';

export interface WidgetEditOp { old: string; new: string }
export type WidgetChange =
  | { kind: 'record'; record: WidgetRecord }
  | { kind: 'removed'; id: string; sessionId: string | null }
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

/** The person allowed the network for the content they saw, not for the next version. */
const withoutNetwork = (current: WidgetRecord) => (current.network ? { network: false, networkPaused: true } : {});

export class WidgetStore {
  private readonly records = new Map<string, WidgetRecord>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(change: WidgetChange) => void>();

  private constructor(
    private readonly db: WidgetDatabase,
    /** Whether the conversation is still open; a closed one takes no new widget. */
    private readonly alive: (sessionId: string) => boolean,
    /** Whether the Workstream still exists; archived ones do. */
    private readonly workstreamAlive: (workstreamId: string) => boolean,
    private readonly now: () => number,
  ) {}

  static async open(
    db: WidgetDatabase, alive: (sessionId: string) => boolean, workstreamAlive: (workstreamId: string) => boolean = () => true, now: () => number = Date.now,
  ): Promise<WidgetStore> {
    const store = new WidgetStore(db, alive, workstreamAlive, now);
    for (const row of await db.readWidgets()) {
      const record = row as unknown as WidgetRecord;
      if (typeof record.id === 'string' && (typeof record.sessionId === 'string' || isWorkstreamWidget(record))) store.records.set(record.id, record);
    }
    return store;
  }

  onChange(listener: (change: WidgetChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** The widgets made in a conversation, also those since kept by its Workstream. */
  list(sessionId: string): WidgetRecord[] {
    return this.select((one) => one.sessionId === sessionId);
  }

  listWorkstream(workstreamId: string): WorkstreamWidget[] {
    return this.select((one): one is WorkstreamWidget => isWorkstreamWidget(one) && one.workstreamId === workstreamId);
  }

  get(id: string): WidgetRecord | null {
    const record = this.records.get(id);
    return record ? structuredClone(record) : null;
  }

  create(sessionId: string, name: string, html: string): Promise<WidgetRecord> {
    return this.queued(async () => {
      if (!this.alive(sessionId)) refuse('this conversation is closed');
      return this.add(name, html, { sessionId });
    });
  }

  /** A widget the Workstream keeps from the start, pinned in its panel. */
  createForWorkstream(
    workstreamId: string, name: string, html: string, options: { sessionId?: string | null; workspaceRead?: boolean } = {},
  ): Promise<WidgetRecord> {
    return this.queued(async () => {
      const sessionId = options.sessionId ?? null;
      if (sessionId !== null && !this.alive(sessionId)) refuse('this conversation is closed');
      if (!this.workstreamAlive(workstreamId)) refuse('no such Workstream');
      return this.add(name, html, { sessionId, scope: 'workstream', workstreamId, pinned: true, workspaceRead: options.workspaceRead ?? false });
    });
  }

  /** Hands a conversation's widget to its Workstream, with every version and its state; it gains no access by that. */
  promoteToWorkstream(id: string, workstreamId: string): Promise<WidgetRecord> {
    return this.change(id, async (current) => {
      if (isWorkstreamWidget(current) && current.workstreamId !== workstreamId) refuse('this widget belongs to another Workstream');
      if (!this.workstreamAlive(workstreamId)) refuse('no such Workstream');
      const record: WidgetRecord = { ...current, scope: 'workstream', workstreamId, pinned: true, workspaceRead: current.workspaceRead ?? false };
      await this.save(record);
      return structuredClone(record);
    });
  }

  /**
   * An agent's next version: the whole HTML, or exact replacements in the newest one (all or none). The person allowed the
   * network for what they saw, so the new version starts without it.
   */
  write(id: string, input: { html: string } | { edits: readonly WidgetEditOp[] }): Promise<WidgetRecord> {
    return this.change(id, async (current) => {
      const html = checkedHtml('html' in input ? input.html : editedHtml(await this.html(id, current.latest), input.edits));
      const record: WidgetRecord = {
        ...current, latest: current.latest + 1, updatedAt: this.now(), errors: [], ...withoutNetwork(current),
      };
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

  /** Pinned beside its conversation; a widget a Workstream keeps is pinned in that Workstream's panel instead. */
  setCanvasPinned(id: string, pinned: boolean): Promise<void> {
    return this.change(id, (current) => this.save({ ...(isWorkstreamWidget(current) ? refuse('kept by its Workstream') : current), pinned }));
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
      const record: WidgetRecord = { ...current, latest: latest + 1, updatedAt: this.now(), errors: [], ...withoutNetwork(current) };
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
    return this.change(id, ({ networkPaused: _answered, ...current }) => this.save({ ...current, network, errors: [] }));
  }

  setPinned(id: string, pinned: boolean): Promise<void> {
    return this.change(id, (current) => this.save({ ...this.ofWorkstream(current), pinned }));
  }

  setWorkspaceRead(id: string, workspaceRead: boolean): Promise<void> {
    // The frame loads again with or without `aha.workspace`: older errors say nothing about that.
    return this.change(id, (current) => this.save({ ...this.ofWorkstream(current), workspaceRead, errors: [] }));
  }

  remove(id: string): Promise<void> {
    return this.change(id, (current) => this.drop([current]));
  }

  removeSession(sessionId: string): Promise<void> {
    return this.queued(() => this.drop([...this.records.values()].filter((one) => !isWorkstreamWidget(one) && one.sessionId === sessionId)));
  }

  removeWorkstream(workstreamId: string): Promise<void> {
    return this.queued(() => this.drop([...this.records.values()].filter((one) => isWorkstreamWidget(one) && one.workstreamId === workstreamId)));
  }

  /** Widgets whose conversation or Workstream went away while their removal could not be saved. */
  async sweep(): Promise<void> {
    await this.queued(() => this.drop([...this.records.values()].filter((one) =>
      isWorkstreamWidget(one) ? !this.workstreamAlive(one.workstreamId) : one.sessionId === null || !this.alive(one.sessionId))));
  }

  async settled(): Promise<void> {
    await this.queue;
  }

  private select<T extends WidgetRecord>(matches: ((one: WidgetRecord) => boolean) | ((one: WidgetRecord) => one is T)): T[] {
    return ([...this.records.values()].filter(matches) as T[]).sort((a, b) => a.createdAt - b.createdAt).map((one) => structuredClone(one));
  }

  private async add(name: string, html: string, owner: Pick<WidgetRecord, 'sessionId' | 'scope' | 'workstreamId' | 'pinned' | 'workspaceRead'>): Promise<WidgetRecord> {
    const title = name.replace(/\s+/gu, ' ').trim().slice(0, WIDGET_NAME_MAX);
    if (!title) refuse('a widget needs a name');
    checkedHtml(html);
    const at = this.now();
    // Lists are in the order widgets were made; two made in the same millisecond would change places after a restart.
    const createdAt = [...this.records.values()].reduce((last, one) => Math.max(last, one.createdAt + 1), at);
    const record: WidgetRecord = { id: `w${randomBytes(6).toString('hex')}`, name: title, network: false, latest: 1, createdAt, updatedAt: at, errors: [], ...owner };
    await this.save(record, { number: 1, html });
    return structuredClone(record);
  }

  private ofWorkstream(record: WidgetRecord): WidgetRecord {
    return isWorkstreamWidget(record) ? record : refuse('this widget is not kept by a Workstream');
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
    this.require(id);
    return this.queued(() => work(this.require(id)));
  }

  // One queue for all: a widget changes owner, so closing a conversation or deleting a Workstream must not race one
  // still being made or handed over.
  private queued<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
