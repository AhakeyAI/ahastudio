import { randomUUID } from 'node:crypto';
import type { SwarmMember, SwarmPost, SwarmSession } from './swarm-types.js';
/** Bounded protocol working set only; the complete history stays in board_events. */
export const MAX_POSTS_PER_SWARM = 2_000;

export function swarmId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export interface SwarmRepository {
  load(): string | null;
  /** The whole store refuses writes (closed or fenced after a write failure). */
  isReadOnly(): boolean;
  /** This Swarm refuses writes (its owner opened read-only). */
  isSessionReadOnly(swarmId: string): boolean;
  runMutation<T>(fn: () => T): T;
  flushDurable(): Promise<void>;
  settleForRead?(): Promise<void>;
  close(): void;
  getSession(id: string): SwarmSession | undefined;
  listSessions(): SwarmSession[];
  insertSession(session: SwarmSession, ownerId?: string): void;
  canDispatch(id: string): boolean;
  removeSession(id: string): boolean;
  getMember(id: string): SwarmMember | undefined;
  listMembers(swarmId: string): SwarmMember[];
  findMember(swarmId: string, name: string): SwarmMember | undefined;
  insertMember(member: SwarmMember): void;
  listPosts(swarmId: string): readonly SwarmPost[];
  getPost(swarmId: string, seq: number): SwarmPost | undefined;
  appendPost(session: SwarmSession, post: Omit<SwarmPost, 'seq' | 'swarmId' | 'createdAt'>): SwarmPost;
  /** The Workstream that owns a Swarm, or null if unowned or unknown (always null in the base SwarmStore). */
  ownerOf(swarmId: string): string | null;
  sessionsOwnedBy(workstreamId: string): SwarmSession[];
  /** The Workstream is about to be removed: drop its Swarms from memory and stop writing them. */
  forgetWorkstream(workstreamId: string): Promise<void>;
}

/** Driver-facing working set. Production injects the runtime.db-backed subclass. */
export class SwarmStore implements SwarmRepository {
  protected readonly sessions = new Map<string, SwarmSession>();
  protected readonly members = new Map<string, SwarmMember>();
  protected readonly posts = new Map<string, SwarmPost[]>();
  constructor(protected readonly now: () => number = Date.now) {}
  load(): string | null { return null; }
  isReadOnly(): boolean { return false; }
  isSessionReadOnly(_id: string): boolean { return this.isReadOnly(); }
  canDispatch(id: string): boolean { return this.sessions.has(id) && !this.isSessionReadOnly(id); }
  ownerOf(_swarmId: string): string | null {
    return null;
  }

  sessionsOwnedBy(_workstreamId: string): SwarmSession[] {
    return [];
  }

  async forgetWorkstream(_workstreamId: string): Promise<void> {}

  runMutation<T>(fn: () => T): T { return fn(); }
  async flushDurable(): Promise<void> {}
  async settleForRead(): Promise<void> {}
  close(): void {}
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
    return record;
  }
}
