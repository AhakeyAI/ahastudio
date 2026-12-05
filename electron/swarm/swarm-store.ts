import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { OrchestrationError, type OrchestrationVerificationRecord } from '../orchestration/orchestration-types.js';
import type {
  VerificationCreateInput,
  VerificationStore,
  VerificationUpdatePatch,
} from '../orchestration/verification-service.js';
import {
  VersionedSnapshotRepository,
  type SnapshotPersistenceHealth,
} from '../persistence/versioned-snapshot-repository.js';
import type { SwarmMember, SwarmPersistedState, SwarmPost, SwarmSession } from './swarm-types.js';

export const SWARM_STATE_FILENAME = 'swarm-state.json';
export const SWARM_STATE_VERSION = 1;
/** Newest posts kept per Swarm; older ones fall off the board snapshot. */
export const MAX_POSTS_PER_SWARM = 2_000;
const MAX_VERIFICATIONS_PER_SWARM = 50;

export function swarmId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function cloneVerification(record: OrchestrationVerificationRecord): OrchestrationVerificationRecord {
  return { ...record, results: record.results.map((r) => ({ ...r })) };
}

/**
 * Swarm 2.0 state in its own `swarm-state.json` (never `orchestration-state.json`), on the shared
 * crash-safe snapshot kernel. Callers mutate the returned live records inside `runMutation` and
 * `await flushDurable()` before crash-sensitive side effects (I4).
 */
export class SwarmStore implements VerificationStore {
  private readonly sessions = new Map<string, SwarmSession>();
  private readonly members = new Map<string, SwarmMember>();
  private readonly posts = new Map<string, SwarmPost[]>();
  private readonly verifications = new Map<string, OrchestrationVerificationRecord>();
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
   */
  load(): string | null {
    const notice = this.repo.load((parsed) => {
      this.reset();
      for (const s of parsed.sessions ?? []) this.sessions.set(s.id, s);
      for (const m of parsed.members ?? []) this.members.set(m.id, m);
      for (const p of parsed.posts ?? []) {
        const list = this.posts.get(p.swarmId) ?? [];
        list.push(p);
        this.posts.set(p.swarmId, list);
      }
      for (const v of parsed.verifications ?? []) this.verifications.set(v.id, v);
    });
    if (this.repo.isReadOnly()) return notice;
    const at = new Date(this.now()).toISOString();
    this.repo.runMutation(() => {
      for (const member of this.members.values()) {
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
    this.verifications.clear();
  }

  private exportState(): SwarmPersistedState {
    return {
      version: SWARM_STATE_VERSION,
      sessions: [...this.sessions.values()],
      members: [...this.members.values()],
      posts: [...this.posts.values()].flat(),
      verifications: [...this.verifications.values()],
    };
  }

  isReadOnly(): boolean {
    return this.repo.isReadOnly();
  }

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

  // VerificationStore (host verification kernel) ------------------------------------------------

  listVerifications(filter: { runId?: string; dispatchId?: string; scope?: OrchestrationVerificationRecord['scope'] } = {}): OrchestrationVerificationRecord[] {
    return [...this.verifications.values()]
      .filter((v) => (!filter.runId || v.runId === filter.runId) &&
        (!filter.dispatchId || v.dispatchId === filter.dispatchId) &&
        (!filter.scope || v.scope === filter.scope))
      .map(cloneVerification);
  }

  getVerification(id: string): OrchestrationVerificationRecord | undefined {
    const record = this.verifications.get(id);
    return record ? cloneVerification(record) : undefined;
  }

  createVerification(input: VerificationCreateInput): OrchestrationVerificationRecord {
    const record: OrchestrationVerificationRecord = {
      ...input,
      id: swarmId('sver'),
      status: 'queued',
      results: [],
      createdAt: new Date(this.now()).toISOString(),
      startedAt: null,
      endedAt: null,
      announcedAt: null,
      hostId: 'local',
    };
    this.runMutation(() => {
      this.verifications.set(record.id, record);
      const settled = [...this.verifications.values()]
        .filter((v) => v.runId === record.runId && v.status !== 'queued' && v.status !== 'running')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const old of settled.slice(0, Math.max(0, settled.length - MAX_VERIFICATIONS_PER_SWARM))) {
        this.verifications.delete(old.id);
      }
    });
    return cloneVerification(record);
  }

  updateVerification(id: string, patch: VerificationUpdatePatch): OrchestrationVerificationRecord | undefined {
    const current = this.verifications.get(id);
    if (!current) return undefined;
    const next = { ...current } as OrchestrationVerificationRecord & Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (key === 'error' && value === null) delete next.error;
      else next[key] = key === 'results' ? (value as OrchestrationVerificationRecord['results']).map((r) => ({ ...r })) : value;
    }
    this.runMutation(() => this.verifications.set(id, next));
    return cloneVerification(next);
  }
}
