import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import {
  VersionedSnapshotRepository,
  type SnapshotPersistenceHealth,
} from '../persistence/versioned-snapshot-repository.js';
import type { SwarmMember, SwarmPersistedState, SwarmPost, SwarmSession } from './swarm-types.js';

export const SWARM_STATE_FILENAME = 'swarm-state.json';
export const SWARM_STATE_VERSION = 1;
/** Newest posts kept per Swarm; older ones fall off the board snapshot. */
export const MAX_POSTS_PER_SWARM = 2_000;

export function swarmId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * What the Swarm (mesh) protocol needs from storage. Callers mutate the returned live records inside
 * `runMutation` and `await flushDurable()` before crash-sensitive side effects (I4). Two backends:
 * `SwarmStore` (one `swarm-state.json`: standalone use, tests, `workstreamsEnabled: false`) and the
 * Workstream mesh store (P2), where a Swarm lives in its owning Workstream's records.
 */
export interface SwarmRepository {
  load(): string | null;
  /** The whole store refuses writes (newer-version snapshot). */
  isReadOnly(): boolean;
  /** This Swarm refuses writes (its owner opened read-only). */
  isSessionReadOnly(swarmId: string): boolean;
  getPersistenceHealth(): SnapshotPersistenceHealth;
  runMutation<T>(fn: () => T): T;
  flushDurable(): Promise<void>;
  close(): void;
  getSession(id: string): SwarmSession | undefined;
  listSessions(): SwarmSession[];
  insertSession(session: SwarmSession): void;
  removeSession(id: string): boolean;
  getMember(id: string): SwarmMember | undefined;
  listMembers(swarmId: string): SwarmMember[];
  findMember(swarmId: string, name: string): SwarmMember | undefined;
  insertMember(member: SwarmMember): void;
  listPosts(swarmId: string): readonly SwarmPost[];
  getPost(swarmId: string, seq: number): SwarmPost | undefined;
  appendPost(session: SwarmSession, post: Omit<SwarmPost, 'seq' | 'swarmId' | 'createdAt'>): SwarmPost;
  /** The Workstream that owns a Swarm (null without Workstreams). */
  ownerOf(swarmId: string): string | null;
  sessionsOwnedBy(workstreamId: string): SwarmSession[];
  /** The Workstream is about to be removed: drop its Swarms from memory and stop writing them. */
  forgetWorkstream(workstreamId: string): Promise<void>;
}

/**
 * Swarm 2.0 state in one `swarm-state.json` (never `orchestration-state.json`), on the shared
 * crash-safe snapshot kernel. With Workstreams on, Swarms live in their owning Workstream instead
 * (`WorkstreamMeshStore`) and this file is only imported once, read-only. Callers mutate the returned live records inside `runMutation` and
 * `await flushDurable()` before crash-sensitive side effects (I4).
 */
export class SwarmStore implements SwarmRepository {
  private readonly sessions = new Map<string, SwarmSession>();
  private readonly members = new Map<string, SwarmMember>();
  private readonly posts = new Map<string, SwarmPost[]>();
  private readonly repo: VersionedSnapshotRepository<SwarmPersistedState>;

  constructor(resolveFile?: () => string, private readonly now: () => number = () => Date.now()) {
    this.repo = new VersionedSnapshotRepository<SwarmPersistedState>({
      resolveFile,
      version: SWARM_STATE_VERSION,
      exportSnapshot: () => this.exportState(),
      resetState: () => this.reset(),
      logPrefix: '[swarm]',
      migrationLabel: 'swarm state',
      unreadableMessage: 'Swarm snapshot and its backups are unreadable; original files preserved',
    });
  }

  static forUserDataDir(userDataDir: () => string): SwarmStore {
    return new SwarmStore(() => join(userDataDir(), SWARM_STATE_FILENAME));
  }

  /**
   * Loads the snapshot. No agent process survives a restart, so live members become `stopped`;
   * one that was mid-turn is flagged `lastOutcomeUnknown` and is never re-sent automatically.
   * Pre-D7 snapshots are normalized in memory: a `landing` phase falls back to `executing` and
   * one-shot blind reviewers are retired; landing / verification fields simply never load.
   */
  load(): string | null {
    const notice = this.repo.load((parsed) => {
      this.reset();
      for (const s of parsed.sessions ?? []) {
        const session = s as SwarmSession & { phase?: string };
        if ((session.phase as string) === 'landing') session.phase = 'executing';
        this.sessions.set(s.id, session);
      }
      for (const m of parsed.members ?? []) {
        const member = m as SwarmMember & { roleKind?: string; state?: string; authorCliHistory?: unknown };
        // Retired field of older snapshots (cross-CLI author history): dropped on load.
        delete member.authorCliHistory;
        if ((member.roleKind as string) === 'blind-reviewer' && member.state !== 'killed') {
          member.state = 'killed';
          member.killedAt = member.killedAt ?? member.updatedAt;
        }
        this.members.set(m.id, member);
      }
      for (const p of parsed.posts ?? []) {
        const list = this.posts.get(p.swarmId) ?? [];
        list.push(p);
        this.posts.set(p.swarmId, list);
      }
    });
    if (this.repo.isReadOnly()) return notice;
    const at = new Date(this.now()).toISOString();
    this.repo.runMutation(() => {
      for (const member of this.members.values()) {
        if (member.remoteTaskId) continue;
        if (member.state === 'working') {
          member.lastOutcomeUnknown = true;
          member.lastError = '应用在本轮进行中退出，结果未知；请先核对改动再决定续做。';
        }
        if (member.state === 'working' || member.state === 'waiting') {
          member.state = 'stopped';
          member.updatedAt = at;
          this.repo.persist();
        }
      }
    });
    return notice;
  }

  private reset(): void {
    this.sessions.clear();
    this.members.clear();
    this.posts.clear();
  }

  private exportState(): SwarmPersistedState {
    return {
      version: SWARM_STATE_VERSION,
      sessions: [...this.sessions.values()],
      members: [...this.members.values()],
      posts: [...this.posts.values()].flat(),
    };
  }

  isReadOnly(): boolean {
    return this.repo.isReadOnly();
  }

  isSessionReadOnly(_swarmId: string): boolean {
    return this.repo.isReadOnly();
  }

  ownerOf(_swarmId: string): string | null {
    return null;
  }

  sessionsOwnedBy(_workstreamId: string): SwarmSession[] {
    return [];
  }

  async forgetWorkstream(_workstreamId: string): Promise<void> {}

  getPersistenceHealth(): SnapshotPersistenceHealth {
    return this.repo.getPersistenceHealth();
  }

  /** Runs a synchronous batch of edits to live records and schedules one snapshot write. */
  runMutation<T>(fn: () => T): T {
    if (this.repo.isReadOnly()) {
      throw new OrchestrationError('state_read_only', 'Swarm 状态为只读（快照来自更新版本或无法读取），不能修改。');
    }
    return this.repo.runMutation(() => {
      const result = fn();
      this.repo.persist();
      return result;
    });
  }

  flushDurable(): Promise<void> {
    return this.repo.flushDurable();
  }

  close(): void {
    this.repo.close();
  }

  getSession(id: string): SwarmSession | undefined {
    return this.sessions.get(id);
  }

  listSessions(): SwarmSession[] {
    return [...this.sessions.values()];
  }

  insertSession(session: SwarmSession): void {
    this.runMutation(() => this.sessions.set(session.id, session));
  }

  /** Drops a Swarm session with its members and posts (the caller retired every member first). */
  removeSession(id: string): boolean {
    if (!this.sessions.has(id)) return false;
    this.runMutation(() => {
      this.sessions.delete(id);
      for (const [memberId, member] of this.members) {
        if (member.swarmId === id) this.members.delete(memberId);
      }
      this.posts.delete(id);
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
    this.repo.persist();
    return record;
  }
}
