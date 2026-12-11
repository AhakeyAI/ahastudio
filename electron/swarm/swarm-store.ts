import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import {
  VersionedSnapshotRepository,
  type SnapshotPersistenceHealth,
} from '../persistence/versioned-snapshot-repository.js';
import type { SwarmMember, SwarmPersistedState, SwarmPost, SwarmSession } from './swarm-types.js';

export const SWARM_STATE_FILENAME = 'swarm-state.json';
export const SWARM_STATE_VERSION = 1;
/** Per-Workstream Swarm state inside the Workstream's own directory (U4). */
export const WORKSTREAM_SWARMS_FILENAME = 'swarms.json';
/** Written once the legacy `swarm-state.json` was imported, so it is never imported twice. */
export const SWARM_LEGACY_IMPORT_MARKER = 'swarm-legacy-import.json';
/** Newest posts kept per Swarm; older ones fall off the board snapshot. */
export const MAX_POSTS_PER_SWARM = 2_000;

export function swarmId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** Where Swarm state lives when every Swarm belongs to a Workstream (U4). */
export interface SwarmWorkstreamPlacement {
  /** `<userData>/workstreams` (holds the legacy-import marker). */
  rootDir: () => string;
  workstreamDir: (workstreamId: string) => string;
  workstreamIds: () => readonly string[];
  /** A newer-version Workstream: its Swarms open read-only and are never written (I10). */
  isWorkstreamReadOnly: (workstreamId: string) => boolean;
  /** The Workstream that owns a new (or legacy-imported) Swarm; null refuses it. */
  ownerFor: (session: SwarmSession) => string | null;
  /** The pre-U4 `<userData>/swarm-state.json`, imported read-only once and never written or deleted. */
  legacyFile?: () => string;
}

interface Bucket {
  key: string;
  repo: VersionedSnapshotRepository<SwarmPersistedState>;
  sessionIds: Set<string>;
  readOnly: boolean;
}

const SINGLE_BUCKET = '';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/**
 * Swarm 2.0 state on the shared crash-safe snapshot kernel. Callers mutate the returned live records
 * inside `runMutation` and `await flushDurable()` before crash-sensitive side effects (I4).
 *
 * Two layouts behind one API: a single file (standalone use, tests, `workstreamsEnabled: false`), or
 * (U4) one `swarms.json` inside each owning Workstream's directory, so a Swarm is archived, deleted
 * and opened read-only together with the Workstream it belongs to.
 */
export class SwarmStore {
  private readonly sessions = new Map<string, SwarmSession>();
  private readonly members = new Map<string, SwarmMember>();
  private readonly posts = new Map<string, SwarmPost[]>();
  private readonly buckets = new Map<string, Bucket>();
  /** Swarm id → bucket key. */
  private readonly owners = new Map<string, string>();
  private readonly placement: SwarmWorkstreamPlacement | null;
  private mutationDepth = 0;

  constructor(resolveFile?: () => string, private readonly now: () => number = () => Date.now(), placement?: SwarmWorkstreamPlacement) {
    this.placement = placement ?? null;
    if (!this.placement) this.buckets.set(SINGLE_BUCKET, this.openBucket(SINGLE_BUCKET, resolveFile, '[swarm]'));
  }

  static forUserDataDir(userDataDir: () => string): SwarmStore {
    return new SwarmStore(() => join(userDataDir(), SWARM_STATE_FILENAME));
  }

  /** Swarm state stored per owning Workstream (U4). */
  static inWorkstreams(placement: SwarmWorkstreamPlacement, now: () => number = () => Date.now()): SwarmStore {
    return new SwarmStore(undefined, now, placement);
  }

  private openBucket(key: string, resolveFile: (() => string) | undefined, logPrefix: string): Bucket {
    const bucket: Bucket = { key, sessionIds: new Set(), readOnly: false, repo: null as unknown as Bucket['repo'] };
    bucket.repo = new VersionedSnapshotRepository<SwarmPersistedState>({
      resolveFile,
      version: SWARM_STATE_VERSION,
      exportSnapshot: () => this.exportBucket(bucket),
      resetState: () => this.dropBucketRecords(bucket),
      logPrefix,
      migrationLabel: 'swarm state',
      unreadableMessage: 'Swarm snapshot and its backups are unreadable; original files preserved',
      ...(key === SINGLE_BUCKET ? {} : { backupDirName: 'swarms-backups', backupFilePrefix: 'swarms-' }),
    });
    return bucket;
  }

  private dropBucketRecords(bucket: Bucket): void {
    for (const id of bucket.sessionIds) {
      this.sessions.delete(id);
      this.posts.delete(id);
      this.owners.delete(id);
      for (const [memberId, member] of this.members) {
        if (member.swarmId === id) this.members.delete(memberId);
      }
    }
    bucket.sessionIds.clear();
  }

  private exportBucket(bucket: Bucket): SwarmPersistedState {
    const ids = bucket.sessionIds;
    return {
      version: SWARM_STATE_VERSION,
      sessions: [...ids].map((id) => this.sessions.get(id)!).filter(Boolean),
      members: [...this.members.values()].filter((m) => ids.has(m.swarmId)),
      posts: [...ids].flatMap((id) => this.posts.get(id) ?? []),
    };
  }

  /** Adds snapshot records to `bucket`, normalizing pre-D7 snapshots in memory. */
  private hydrate(bucket: Bucket, parsed: Partial<SwarmPersistedState>, only?: (session: SwarmSession) => boolean): void {
    const accepted = new Set<string>();
    for (const s of parsed.sessions ?? []) {
      const session = s as SwarmSession & { phase?: string };
      if (!session || typeof session.id !== 'string' || this.sessions.has(session.id) || (only && !only(session))) continue;
      if ((session.phase as string) === 'landing') session.phase = 'executing';
      this.sessions.set(session.id, session);
      this.owners.set(session.id, bucket.key);
      bucket.sessionIds.add(session.id);
      accepted.add(session.id);
    }
    for (const m of parsed.members ?? []) {
      const member = m as SwarmMember & { roleKind?: string; state?: string; authorCliHistory?: unknown };
      if (!member || !accepted.has(member.swarmId)) continue;
      // Retired field of older snapshots (cross-CLI author history): dropped on load.
      delete member.authorCliHistory;
      if ((member.roleKind as string) === 'blind-reviewer' && member.state !== 'killed') {
        member.state = 'killed';
        member.killedAt = member.killedAt ?? member.updatedAt;
      }
      this.members.set(member.id, member);
    }
    for (const p of parsed.posts ?? []) {
      if (!p || !accepted.has(p.swarmId)) continue;
      const list = this.posts.get(p.swarmId) ?? [];
      list.push(p);
      this.posts.set(p.swarmId, list);
    }
  }

  /**
   * No agent process survives a restart, so live members become `stopped`; one that was mid-turn is
   * flagged `lastOutcomeUnknown` and is never re-sent automatically.
   */
  private recoverAfterRestart(bucket: Bucket): void {
    if (bucket.readOnly) return;
    const at = new Date(this.now()).toISOString();
    bucket.repo.runMutation(() => {
      for (const member of this.members.values()) {
        if (!bucket.sessionIds.has(member.swarmId)) continue;
        if (member.state === 'working') {
          member.lastOutcomeUnknown = true;
          member.lastError = '应用在本轮进行中退出，结果未知；请先核对改动再决定续做。';
        }
        if (member.state === 'working' || member.state === 'waiting') {
          member.state = 'stopped';
          member.updatedAt = at;
          bucket.repo.persist();
        }
      }
    });
  }

  private freezeBucket(bucket: Bucket): void {
    for (const id of bucket.sessionIds) {
      deepFreeze(this.sessions.get(id));
      deepFreeze(this.posts.get(id));
      for (const member of this.members.values()) if (member.swarmId === id) deepFreeze(member);
    }
  }

  /**
   * Loads the snapshot(s). Per-Workstream layout: every Workstream's `swarms.json` (read-only for a
   * newer-version Workstream), then a one-time read-only import of the legacy `swarm-state.json`.
   * Pre-D7 snapshots are normalized in memory: a `landing` phase falls back to `executing` and
   * one-shot blind reviewers are retired; landing / verification fields simply never load.
   */
  load(): string | null {
    if (!this.placement) {
      const bucket = this.buckets.get(SINGLE_BUCKET)!;
      const notice = bucket.repo.load((parsed) => {
        this.dropBucketRecords(bucket);
        this.hydrate(bucket, parsed);
      });
      bucket.readOnly = bucket.repo.isReadOnly();
      this.recoverAfterRestart(bucket);
      return notice;
    }
    const notices: string[] = [];
    for (const workstreamId of this.placement.workstreamIds()) {
      const notice = this.loadWorkstream(workstreamId);
      if (notice) notices.push(notice);
    }
    const imported = this.importLegacy();
    if (imported) notices.push(imported);
    return notices.length ? notices.join('\n') : null;
  }

  private bucketFor(workstreamId: string): Bucket {
    let bucket = this.buckets.get(workstreamId);
    if (!bucket) {
      const dir = this.placement!.workstreamDir(workstreamId);
      bucket = this.openBucket(workstreamId, () => join(dir, WORKSTREAM_SWARMS_FILENAME), `[swarm ${workstreamId}]`);
      bucket.readOnly = this.placement!.isWorkstreamReadOnly(workstreamId);
      this.buckets.set(workstreamId, bucket);
    }
    return bucket;
  }

  /** Loads one Workstream's Swarms (also for a Workstream created or restored after startup). */
  loadWorkstream(workstreamId: string): string | null {
    if (!this.placement || this.buckets.has(workstreamId)) return null;
    const bucket = this.bucketFor(workstreamId);
    const notice = bucket.repo.load((parsed) => {
      this.dropBucketRecords(bucket);
      this.hydrate(bucket, parsed);
    }, { readOnly: bucket.readOnly });
    bucket.readOnly = bucket.readOnly || bucket.repo.isReadOnly();
    if (bucket.readOnly) this.freezeBucket(bucket);
    else this.recoverAfterRestart(bucket);
    return notice;
  }

  /** The legacy single file is read through a view-only repository: it is never written, moved or deleted. */
  private importLegacy(): string | null {
    const placement = this.placement!;
    const legacy = placement.legacyFile?.();
    const marker = join(placement.rootDir(), SWARM_LEGACY_IMPORT_MARKER);
    if (!legacy || !existsSync(legacy) || existsSync(marker)) return null;
    const scratch: Bucket = { key: '<legacy>', sessionIds: new Set(), readOnly: true, repo: null as unknown as Bucket['repo'] };
    let parsedState: Partial<SwarmPersistedState> | null = null;
    scratch.repo = new VersionedSnapshotRepository<SwarmPersistedState>({
      resolveFile: () => legacy,
      version: SWARM_STATE_VERSION,
      exportSnapshot: () => ({ version: SWARM_STATE_VERSION, sessions: [], members: [], posts: [] }),
      resetState: () => { parsedState = null; },
      logPrefix: '[swarm legacy import]',
      migrationLabel: 'swarm state',
      unreadableMessage: 'Legacy swarm-state.json and its backups are unreadable; original files preserved',
    });
    const notice = scratch.repo.load((parsed) => { parsedState = parsed; }, { readOnly: true });
    scratch.repo.close();
    if (!parsedState) return notice;
    const state = parsedState as Partial<SwarmPersistedState>;
    const importedIds: string[] = [];
    const skipped: string[] = [];
    for (const raw of state.sessions ?? []) {
      if (!raw || typeof raw.id !== 'string' || this.sessions.has(raw.id)) continue;
      const owner = placement.ownerFor(raw);
      if (!owner || placement.isWorkstreamReadOnly(owner)) {
        skipped.push(raw.id);
        continue;
      }
      const bucket = this.bucketFor(owner);
      this.hydrate(bucket, { sessions: [raw], members: state.members ?? [], posts: state.posts ?? [] }, (s) => s.id === raw.id);
      importedIds.push(raw.id);
    }
    for (const bucket of this.buckets.values()) {
      if ([...bucket.sessionIds].some((id) => importedIds.includes(id))) this.recoverAfterRestart(bucket);
    }
    try {
      mkdirSync(placement.rootDir(), { recursive: true });
      writeFileSync(marker, `${JSON.stringify({ importedAt: new Date(this.now()).toISOString(), source: legacy, sessions: importedIds, skipped }, null, 2)}\n`, 'utf8');
    } catch (error) {
      console.warn('[swarm] could not record the legacy import:', error);
    }
    const summary = `Imported ${importedIds.length} Swarm(s) from the legacy ${SWARM_STATE_FILENAME} (left untouched)${skipped.length ? `; ${skipped.length} without a writable owner were skipped` : ''}.`;
    return notice ? `${notice}\n${summary}` : summary;
  }

  /** The Workstream that owns `swarmId` (null in the single-file layout). */
  ownerOf(swarmIdValue: string): string | null {
    const key = this.owners.get(swarmIdValue);
    return key && key !== SINGLE_BUCKET ? key : null;
  }

  /** Swarms owned by a Workstream. */
  sessionsOwnedBy(workstreamId: string): SwarmSession[] {
    return [...(this.buckets.get(workstreamId)?.sessionIds ?? [])].map((id) => this.sessions.get(id)!).filter(Boolean);
  }

  /**
   * The Workstream directory is about to be removed: its Swarms leave memory and its bucket stops
   * writing (a pending write is awaited so it cannot recreate the folder).
   */
  async forgetWorkstream(workstreamId: string): Promise<void> {
    const bucket = this.buckets.get(workstreamId);
    if (!bucket) return;
    this.buckets.delete(workstreamId);
    this.dropBucketRecords(bucket);
    await bucket.repo.discard();
  }

  /** Whole-store read-only (single-file layout); per-Workstream Swarms use `isSessionReadOnly`. */
  isReadOnly(): boolean {
    return !this.placement && this.buckets.get(SINGLE_BUCKET)!.readOnly;
  }

  isSessionReadOnly(swarmIdValue: string): boolean {
    const key = this.owners.get(swarmIdValue);
    return key !== undefined && Boolean(this.buckets.get(key)?.readOnly);
  }

  getPersistenceHealth(): SnapshotPersistenceHealth {
    const healths = [...this.buckets.values()].map((b) => b.repo.getPersistenceHealth());
    return healths.find((h) => h.status !== 'ok') ?? healths[0] ?? { status: 'ok', detail: null, supportedVersion: SWARM_STATE_VERSION, since: null };
  }

  private readOnlyError(): OrchestrationError {
    return new OrchestrationError('state_read_only', 'Swarm 状态为只读（快照来自更新版本或无法读取），不能修改。');
  }

  /** Runs a synchronous batch of edits to live records and schedules one snapshot write per bucket. */
  runMutation<T>(fn: () => T): T {
    if (this.isReadOnly()) throw this.readOnlyError();
    this.mutationDepth += 1;
    let result: T;
    try {
      result = fn();
    } catch (error) {
      // Records of a read-only (newer-version) Workstream are frozen: writing one is refused (I10).
      if (error instanceof TypeError && [...this.buckets.values()].some((b) => b.readOnly)) throw this.readOnlyError();
      throw error;
    } finally {
      this.mutationDepth -= 1;
      if (this.mutationDepth === 0) this.persistAll();
    }
    return result;
  }

  private persistAll(): void {
    for (const bucket of this.buckets.values()) if (!bucket.readOnly) bucket.repo.persist();
  }

  async flushDurable(): Promise<void> {
    await Promise.all([...this.buckets.values()].filter((b) => !b.readOnly || !this.placement).map((b) => b.repo.flushDurable()));
  }

  close(): void {
    for (const bucket of this.buckets.values()) bucket.repo.close();
  }

  getSession(id: string): SwarmSession | undefined {
    return this.sessions.get(id);
  }

  listSessions(): SwarmSession[] {
    return [...this.sessions.values()];
  }

  insertSession(session: SwarmSession): void {
    let bucket = this.buckets.get(SINGLE_BUCKET);
    if (this.placement) {
      const owner = this.placement.ownerFor(session);
      // Only an existing Workstream may own it: a removed one's folder must never be recreated.
      if (!owner || !this.placement.workstreamIds().includes(owner)) throw new OrchestrationError('operation_rejected', '没有可写的 Workstream 承接这个 Swarm。');
      if (!this.buckets.has(owner)) this.loadWorkstream(owner);
      bucket = this.bucketFor(owner);
      if (bucket.readOnly) throw this.readOnlyError();
    }
    this.runMutation(() => {
      this.sessions.set(session.id, session);
      this.owners.set(session.id, bucket!.key);
      bucket!.sessionIds.add(session.id);
    });
  }

  /** Drops a Swarm session with its members and posts (the caller retired every member first). */
  removeSession(id: string): boolean {
    if (!this.sessions.has(id)) return false;
    if (this.isSessionReadOnly(id)) throw this.readOnlyError();
    this.runMutation(() => {
      this.sessions.delete(id);
      for (const [memberId, member] of this.members) {
        if (member.swarmId === id) this.members.delete(memberId);
      }
      this.posts.delete(id);
      const key = this.owners.get(id);
      if (key !== undefined) this.buckets.get(key)?.sessionIds.delete(id);
      this.owners.delete(id);
    });
    return true;
  }

  getMember(id: string): SwarmMember | undefined {
    return this.members.get(id);
  }

  listMembers(swarmId: string): SwarmMember[] {
    return [...this.members.values()].filter((m) => m.swarmId === swarmId);
  }

  /** The live (not killed) member with this name. */
  findMember(swarmId: string, name: string): SwarmMember | undefined {
    return this.listMembers(swarmId).find((m) => m.name === name && m.state !== 'killed');
  }

  insertMember(member: SwarmMember): void {
    if (this.isSessionReadOnly(member.swarmId)) throw this.readOnlyError();
    this.runMutation(() => this.members.set(member.id, member));
  }

  listPosts(swarmId: string): readonly SwarmPost[] {
    return this.posts.get(swarmId) ?? [];
  }

  getPost(swarmId: string, seq: number): SwarmPost | undefined {
    return this.listPosts(swarmId).find((p) => p.seq === seq);
  }

  /** Appends a post with the next `#seq`; call inside `runMutation`. */
  appendPost(session: SwarmSession, post: Omit<SwarmPost, 'seq' | 'swarmId' | 'createdAt'>): SwarmPost {
    if (this.isSessionReadOnly(session.id)) throw this.readOnlyError();
    const record: SwarmPost = {
      ...post,
      seq: session.nextSeq,
      swarmId: session.id,
      createdAt: new Date(this.now()).toISOString(),
    };
    session.nextSeq += 1;
    const list = this.posts.get(session.id) ?? [];
    list.push(record);
    if (list.length > MAX_POSTS_PER_SWARM) list.splice(0, list.length - MAX_POSTS_PER_SWARM);
    this.posts.set(session.id, list);
    if (this.mutationDepth === 0) this.persistAll();
    return record;
  }
}
