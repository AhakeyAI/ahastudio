// Which pull request belongs to which conversation or Workstream, and what GitHub last said about it. Only the
// reference is stored; titles and states live in memory.

import { ForgeAlerts, type ForgeAlertStorage } from './forge-alerts.js';
import { toFailure, type ForgeService } from './forge-service.js';
import {
  ForgeError, GITHUB_HOST, type ForgeFailure, type ForgeLinkOwner, type ForgeLinks, type ForgePullRequestRef, type ForgePullRequestSummary,
} from './forge-types.js';

/** `off`: the person took the link away, so the branch does not bring it back. */
type Link = ForgePullRequestRef | { off: true };

export interface ForgeLinkStorage {
  readForgeLinks(): Promise<{ owner: string; link: Record<string, unknown> }[]>;
  saveForgeLink(input: { owner: string; link: Record<string, unknown> | null }): Promise<unknown>;
}

export interface ForgeWatchDeps {
  storage: ForgeLinkStorage;
  alerts?: ForgeAlertStorage;
  service: Pick<ForgeService, 'pullRequest' | 'pullRequestSummary' | 'branchStatus'>;
  /** The conversation is open, or the Workstream exists. */
  exists(owner: ForgeLinkOwner): boolean;
  /** Open conversations; only `plain` ones, which coordinate no Workstream, are linked by their branch. */
  conversations(): readonly { id: string; cwd: string; plain: boolean }[];
  /** The checkout holding `cwd`, and whether it is a linked worktree; null when it is none. */
  checkout(cwd: string): Promise<Checkout | null>;
  /** The app has the focus and there is a network. */
  awake(): boolean;
  changed(links: ForgeLinks): void;
  now?(): number;
}

const RUNNING_MS = 25_000;
const VIEWED_MS = 90_000;
const BACKGROUND_MS = 180_000;
/** Staging a file also counts as a Git change; that alone must not ask GitHub every time. */
const NUDGE_MS = 10_000;
const RECHECK_FOLDER_MS = 60_000;
const PARALLEL = 4;

interface Checkout { root: string; linked: boolean }
interface Answer {
  at: number;
  ref: ForgePullRequestRef | null;
  pullRequest: ForgePullRequestSummary | null;
  failure: ForgeFailure | null;
  /** Something may have changed since: read it again as soon as `NUDGE_MS` allows. */
  again?: true;
}
interface Subject { key: string; owners: ForgeLinkOwner[]; explicit: boolean; read(): Promise<ForgePullRequestSummary | null> }

export class ForgeWatch {
  private readonly links = new Map<ForgeLinkOwner, Link>();
  private readonly answers = new Map<string, Answer>();
  private readonly checkouts = new Map<string, { at: number; checkout: Checkout | null }>();
  private derived: { id: string; cwd: string }[] = [];
  private viewed: ForgeLinkOwner | null = null;
  private running: Promise<void> | null = null;
  private last = '{}';
  private epoch = 0;
  private readonly alerts: ForgeAlerts;

  constructor(private readonly deps: ForgeWatchDeps) {
    this.alerts = new ForgeAlerts(deps.alerts, () => this.now());
  }

  /** Also removes what an interrupted deletion left behind. */
  async load(): Promise<void> {
    await this.alerts.load();
    for (const { owner, link } of await this.deps.storage.readForgeLinks()) {
      // Linked while this was reading: the newer choice stands.
      if (!isOwner(owner) || this.links.has(owner)) continue;
      const read = readLink(link);
      if (read && this.deps.exists(owner)) this.links.set(owner, read);
      else await this.deps.storage.saveForgeLink({ owner, link: null });
    }
  }

  async link(owner: ForgeLinkOwner, { repo, number, headRepo, headBranch }: ForgePullRequestRef): Promise<void> {
    const link = { repo: { host: repo.host, path: repo.path }, number, headRepo, headBranch };
    await this.save(owner, link);
    const answer = this.answers.get(keyOf(link));
    if (answer) answer.again = true;
    this.publish();
    void this.tick();
  }

  /** The person's choice; the pull request is looked up first, so a link never points nowhere. */
  async linkByNumber(owner: ForgeLinkOwner, repo: string, number: number): Promise<void> {
    const { summary } = await this.deps.service.pullRequest(repo, number);
    this.answers.set(keyOf(summary), { at: this.now(), ref: summary, pullRequest: summary, failure: null });
    this.alerts.note(keyOf(summary), summary);
    await this.link(owner, summary);
  }

  /** The person's choice: it also keeps the branch from linking the same conversation again. */
  async unlink(owner: ForgeLinkOwner): Promise<void> {
    await this.save(owner, { off: true });
    this.publish();
  }

  /** The conversation or Workstream is gone. */
  async forget(owner: ForgeLinkOwner): Promise<void> {
    const others = this.derived.filter(({ id }) => owner !== `session:${id}`);
    const derived = others.length !== this.derived.length;
    this.derived = others;
    const linked = this.links.delete(owner);
    if (linked || derived) this.publish();
    if (linked) await this.deps.storage.saveForgeLink({ owner, link: null });
  }

  /** The pull request a Workstream or conversation was linked to on purpose. */
  reference(owner: ForgeLinkOwner): ForgePullRequestRef | null {
    const link = this.links.get(owner);
    return link && !('off' in link) ? link : null;
  }

  view(owner: ForgeLinkOwner | null): void {
    if (this.viewed === owner) return;
    this.viewed = owner;
    void this.tick();
  }

  /** Something happened that may have changed the viewed pull request: a push, a commit, a switched branch. */
  nudge(): void {
    for (const subject of this.subjects()) {
      const answer = this.answers.get(subject.key);
      if (answer && this.isViewed(subject)) answer.again = true;
    }
    void this.tick();
  }

  /** Another view just read this pull request; a linked row must not contradict it. */
  seen(pullRequest: ForgePullRequestSummary): void {
    for (const answer of this.answers.values()) {
      if (!answer.ref || keyOf(answer.ref) !== keyOf(pullRequest)) continue;
      Object.assign(answer, { at: this.now(), pullRequest, failure: null });
      this.alerts.note(keyOf(pullRequest), pullRequest);
    }
    this.publish();
  }

  /** Another account may see other things. */
  reset(): void {
    this.epoch += 1;
    this.answers.clear();
    this.publish();
    void this.tick();
  }

  /** Reads what is due. Overlapping calls share one round, so a slow answer never piles up requests. */
  tick(): Promise<void> {
    this.running ??= this.round().finally(() => { this.running = null; });
    return this.running;
  }

  snapshot(): ForgeLinks {
    const result: ForgeLinks = {};
    for (const { key, owners, explicit } of this.subjects()) {
      const answer = this.answers.get(key);
      for (const owner of owners) {
        const link = this.links.get(owner);
        const ref = link && !('off' in link) ? link : answer?.ref;
        if (ref) result[owner] = {
          repo: ref.repo.path, number: ref.number, explicit,
          pullRequest: answer?.pullRequest ?? null, failure: answer?.failure ?? null, alert: this.alerts.of(keyOf(ref)),
        };
      }
    }
    return result;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async save(owner: ForgeLinkOwner, link: Link): Promise<void> {
    if (!this.deps.exists(owner)) throw new ForgeError('not_found', '这个对话已经不存在');
    await this.deps.storage.saveForgeLink({ owner, link: { ...link } });
    // Deleted while it was being saved: the deletion found nothing to remove yet.
    if (!this.deps.exists(owner)) await this.deps.storage.saveForgeLink({ owner, link: null });
    else this.links.set(owner, link);
  }

  private isViewed({ owners }: Subject): boolean {
    return this.viewed !== null && owners.includes(this.viewed);
  }

  private subjects(): Subject[] {
    const explicit = new Map<string, Subject>();
    for (const [owner, link] of this.links) {
      if ('off' in link) continue;
      const key = keyOf(link);
      const known = explicit.get(key);
      if (known) known.owners.push(owner);
      else explicit.set(key, { key, owners: [owner], explicit: true, read: () => this.deps.service.pullRequestSummary(link) });
    }
    const derived = this.derived.filter(({ id }) => !this.links.has(`session:${id}`)).map(({ id, cwd }): Subject => ({
      key: `cwd:${cwd}`, owners: [`session:${id}`], explicit: false,
      read: async () => {
        const status = await this.deps.service.branchStatus(cwd);
        if (status.kind === 'failed') throw new ForgeError(status.failure.code, status.failure.message, status.failure);
        return status.kind === 'pull-request' ? status.pullRequest : null;
      },
    }));
    return [...explicit.values(), ...derived];
  }

  private due(subject: Subject): boolean {
    const answer = this.answers.get(subject.key);
    if (!answer) return true;
    const { pullRequest: pr, failure } = answer;
    // Merged or closed is the end for a link; a branch may still move on to new work.
    if (subject.explicit && pr && pr.state !== 'open') return false;
    if (failure?.retryAt && failure.retryAt > this.now()) return false;
    const age = this.now() - answer.at;
    if (answer.again) return age >= NUDGE_MS;
    if (!this.isViewed(subject)) return (failure !== null || pr?.state === 'open') && age >= BACKGROUND_MS;
    return age >= (!failure && pr?.state === 'open' && pr.checks.state === 'pending' ? RUNNING_MS : VIEWED_MS);
  }

  private async round(): Promise<void> {
    if (!this.deps.awake()) return;
    this.derived = await this.aloneInWorktree();
    const queue = this.subjects().filter(subject => this.due(subject));
    // What the person looks at comes first.
    queue.sort((a, b) => Number(this.isViewed(b)) - Number(this.isViewed(a)));
    const { epoch } = this;
    const worker = async () => {
      for (let subject = queue.shift(); subject; subject = queue.shift()) {
        const at = this.now();
        const before = this.answers.get(subject.key);
        // Cleared before asking: what changes while GitHub answers is read again.
        delete before?.again;
        let answer: Answer;
        try {
          const pullRequest = await subject.read();
          answer = { at, ref: pullRequest, pullRequest, failure: null };
        } catch (error) {
          // The last known state stays visible while GitHub cannot be reached.
          answer = { at, ref: before?.ref ?? null, pullRequest: before?.pullRequest ?? null, failure: toFailure(error) };
        }
        if (epoch !== this.epoch) return;
        if (before?.again) answer.again = true;
        this.answers.set(subject.key, answer);
        if (answer.pullRequest && !answer.failure) this.alerts.note(keyOf(answer.pullRequest), answer.pullRequest);
        this.publish();
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    this.publish();
  }

  /**
   * Conversations that are the only one in a linked worktree: there the branch says which pull request is theirs.
   * In a shared folder or the main checkout it does not, since a conversation records no branch.
   */
  private async aloneInWorktree(): Promise<{ id: string; cwd: string }[]> {
    const placed = await Promise.all(this.deps.conversations().map(async (one) => ({ ...one, checkout: await this.checkoutOf(one.cwd) })));
    return placed.filter(({ checkout, id, plain }) => plain && checkout?.linked && !placed.some(other => other.id !== id && other.checkout?.root === checkout.root))
      .map(({ id, cwd }) => ({ id, cwd }));
  }

  private async checkoutOf(cwd: string): Promise<Checkout | null> {
    const known = this.checkouts.get(cwd);
    if (known && this.now() - known.at < RECHECK_FOLDER_MS) return known.checkout;
    const checkout = await this.deps.checkout(cwd).catch(() => null);
    this.checkouts.set(cwd, { at: this.now(), checkout });
    return checkout;
  }

  private publish(): void {
    const links = this.snapshot();
    const text = JSON.stringify(links);
    if (text === this.last) return;
    this.last = text;
    this.deps.changed(links);
  }
}

const isOwner = (value: string): value is ForgeLinkOwner => /^(?:session|workstream):./.test(value);
const keyOf = ({ repo, number }: ForgePullRequestRef) => `${repo.host}/${repo.path.toLowerCase()}#${number}`;

function readLink(value: Record<string, unknown>): Link | null {
  if (value.off === true) return { off: true };
  const { repo, number, headRepo, headBranch } = value as Partial<ForgePullRequestRef>;
  if (repo?.host !== GITHUB_HOST || typeof repo.path !== 'string' || !Number.isInteger(number) || typeof headRepo !== 'string' || typeof headBranch !== 'string') return null;
  return { repo: { host: repo.host, path: repo.path }, number: number!, headRepo, headBranch };
}
