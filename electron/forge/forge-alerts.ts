// What is new about a linked pull request since the person last knew: a check that failed, or a review. The first look
// at a pull request only records how it is, and what was told once is kept, so neither old trouble nor a restart
// brings a reminder.

import type { ForgeAlert, ForgePullRequestSummary } from './forge-types.js';

export interface ForgeAlertStorage {
  readForgeAlerts(): Promise<Record<string, unknown> | null>;
  saveForgeAlerts(document: Record<string, unknown>): Promise<unknown>;
}

interface Known {
  headOid: string;
  /** Checks that already failed on this head, whether or not they were run again since. */
  failed: string[];
  threads: string[];
  changesRequested: boolean;
  /** When it was last looked at; the oldest are dropped. */
  seenAt: number;
  alert: { at: number; checks: string[]; threads: string[]; changesRequested: boolean } | null;
}

const MAX_KNOWN = 200;
const MAX_IDS = 300;
const DAY_MS = 86_400_000;

export class ForgeAlerts {
  private known = new Map<string, Known>();
  private saving: Promise<unknown> = Promise.resolve();

  constructor(private readonly storage: ForgeAlertStorage | undefined, private readonly now: () => number) {}

  async load(): Promise<void> {
    const pulls = (await this.storage?.readForgeAlerts())?.pulls;
    if (pulls && typeof pulls === 'object') this.known = new Map(Object.entries(pulls).filter((entry): entry is [string, Known] => isKnown(entry[1])));
  }

  of(key: string): ForgeAlert | null {
    const alert = this.known.get(key)?.alert;
    return alert ? { at: alert.at, checks: alert.checks, threads: alert.threads.length, changesRequested: alert.changesRequested } : null;
  }

  note(key: string, pr: ForgePullRequestSummary): void {
    const before = this.known.get(key);
    if (pr.state !== 'open') {
      if (this.known.delete(key)) this.save();
      return;
    }
    const sameHead = before?.headOid === pr.headOid;
    const now = this.now();
    const told = { failed: before && sameHead ? before.failed : [], threads: before?.threads ?? [] };
    // What the credential may not read right now stays as it was.
    const failing = pr.failedChecks ?? told.failed;
    const open = pr.openThreads ?? told.threads;
    const changesRequested = pr.reviewDecision === 'changes_requested';
    const next: Known = {
      headOid: pr.headOid, changesRequested, alert: null,
      failed: union(told.failed, failing), threads: union(told.threads, open).slice(-MAX_IDS),
      seenAt: before && now - before.seenAt < DAY_MS ? before.seenAt : now,
    };
    if (before) {
      const fresh = { checks: failing.filter(name => !told.failed.includes(name)), threads: open.filter(id => !told.threads.includes(id)) };
      const news = fresh.checks.length > 0 || fresh.threads.length > 0 || (changesRequested && !before.changesRequested);
      // Trouble that is over leaves the reminder; only something new gives it a new time.
      const checks = union(sameHead ? before.alert?.checks ?? [] : [], fresh.checks).filter(name => failing.includes(name));
      const threads = union(before.alert?.threads ?? [], fresh.threads).filter(id => open.includes(id));
      const asked = changesRequested && (!before.changesRequested || (before.alert?.changesRequested ?? false));
      if (checks.length || threads.length || asked) next.alert = { at: news || !before.alert ? now : before.alert.at, checks, threads, changesRequested: asked };
    }
    if (JSON.stringify(before) === JSON.stringify(next)) return;
    this.known.set(key, next);
    this.save();
  }

  private save(): void {
    if (this.known.size > MAX_KNOWN) {
      this.known = new Map([...this.known].sort(([, a], [, b]) => b.seenAt - a.seenAt).slice(0, MAX_KNOWN));
    }
    if (!this.storage) return;
    const { storage } = this;
    const document = { pulls: Object.fromEntries(this.known) };
    // In order, and a failed write must not stop the watch: the worst case is one repeated reminder.
    this.saving = this.saving.then(() => storage.saveForgeAlerts(document)).catch(() => {});
  }
}

const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];

function isKnown(value: unknown): value is Known {
  const { headOid, failed, threads, seenAt } = (value ?? {}) as Partial<Known>;
  return typeof headOid === 'string' && Array.isArray(failed) && Array.isArray(threads) && typeof seenAt === 'number';
}
