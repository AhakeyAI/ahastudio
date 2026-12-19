// First-run quick start state. Whether the guide opens by itself comes only from the main process:
// this run created the Profile (the person chose a new workspace and the directory was empty). The
// outcome is kept in the V3 settings document so a later start never forces the guide again.

export type OnboardingStatus = 'pending' | 'skipped' | 'completed';
export type OnboardingOutcome = 'skipped' | 'chat' | 'workstream' | 'terminal';
/** Outcomes the renderer may report; `dismissed` closes the guide for this run without recording anything. */
export type OnboardingReport = OnboardingOutcome | 'dismissed';

export interface OnboardingRecord {
  status: OnboardingStatus;
  /** When the status last changed (ms since epoch). */
  at: number;
  /** How the guide ended: the first work it started, or skipped. */
  outcome?: OnboardingOutcome;
}

export interface OnboardingSnapshot {
  /** Open the guide without being asked: only right after this run created the Profile. */
  autoShow: boolean;
  /** Null for Profiles that never went through the guide (opened, restored, other builds): treated as done. */
  status: OnboardingStatus | null;
}

const STATUSES: readonly OnboardingStatus[] = ['pending', 'skipped', 'completed'];
const OUTCOMES: readonly OnboardingOutcome[] = ['skipped', 'chat', 'workstream', 'terminal'];

/** Reads a stored record; anything malformed is dropped rather than guessed at. */
export function normalizeOnboardingRecord(value: unknown): OnboardingRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!STATUSES.includes(raw.status as OnboardingStatus)) return null;
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) && raw.at >= 0 ? raw.at : 0;
  const outcome = OUTCOMES.includes(raw.outcome as OnboardingOutcome) ? raw.outcome as OnboardingOutcome : undefined;
  return { status: raw.status as OnboardingStatus, at, ...(outcome ? { outcome } : {}) };
}

export interface OnboardingHostDeps {
  read: () => unknown;
  write: (record: OnboardingRecord) => Promise<unknown>;
  now?: () => number;
}

/**
 * Per-run onboarding host. `profileCreated` is called once from the Profile start result; nothing
 * else (project count, history, tabs, renderer storage) can make the guide open by itself.
 */
export function createOnboardingHost(deps: OnboardingHostDeps) {
  const now = deps.now ?? Date.now;
  let createdThisRun = false;
  let dismissedThisRun = false;
  let queue: Promise<unknown> = Promise.resolve();
  const status = () => normalizeOnboardingRecord(deps.read())?.status ?? null;
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.then(() => undefined, () => undefined);
    return next;
  };
  const snapshot = (): OnboardingSnapshot => {
    const current = status();
    return { autoShow: createdThisRun && !dismissedThisRun && current === 'pending', status: current };
  };

  return {
    /** Called once, after the settings of a Profile this run created are installed. */
    profileCreated(): Promise<void> {
      createdThisRun = true;
      return serial(async () => {
        if (status() !== null) return;
        await deps.write({ status: 'pending', at: now() });
      });
    },
    snapshot,
    /** Only the authorized main window consumes the one-shot invitation. */
    takeInitialSnapshot(): OnboardingSnapshot {
      const initial = snapshot();
      if (initial.autoShow) dismissedThisRun = true;
      return initial;
    },
    /**
     * Records how the guide ended. Completion is reported only after the work it started succeeded;
     * a skip ends it too. Nothing overwrites an earlier completion, and a dismissal records nothing.
     */
    report(report: OnboardingReport): Promise<OnboardingSnapshot> {
      dismissedThisRun = true;
      if (report === 'dismissed') return Promise.resolve(snapshot());
      return serial(async () => {
        const current = status();
        if (current === 'completed' || (report === 'skipped' && current === 'skipped')) return snapshot();
        await deps.write({ status: report === 'skipped' ? 'skipped' : 'completed', at: now(), outcome: report });
        return snapshot();
      });
    },
  };
}

export type OnboardingHost = ReturnType<typeof createOnboardingHost>;
