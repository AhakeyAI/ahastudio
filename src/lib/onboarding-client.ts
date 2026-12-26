import type { OnboardingReport, OnboardingSnapshot, VibeMeetApi } from '../types';

/**
 * Main-window view of the first-run state the main process keeps. The guide opens by itself only
 * when the host says so (`autoShow`); nothing in renderer storage can make it open.
 */

export type OnboardingBridge = NonNullable<VibeMeetApi['onboarding']>;

export interface OnboardingClientState {
  loaded: boolean;
  snapshot: OnboardingSnapshot;
}

const EMPTY: OnboardingClientState = { loaded: false, snapshot: { autoShow: false, status: null } };

export function createOnboardingClient(api: () => OnboardingBridge | undefined) {
  let state = EMPTY;
  let loading: Promise<OnboardingClientState> | null = null;
  let off: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const set = (snapshot: OnboardingSnapshot) => {
    state = { loaded: true, snapshot: { autoShow: snapshot.autoShow === true, status: snapshot.status ?? null } };
    for (const listener of [...listeners]) listener();
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => state,
    /** Reads the host state once; later calls return the same answer. */
    load(): Promise<OnboardingClientState> {
      if (state.loaded) return Promise.resolve(state);
      if (loading) return loading;
      const bridge = api();
      if (!bridge) {
        state = { ...state, loaded: true };
        return Promise.resolve(state);
      }
      off ??= bridge.onChanged((snapshot) => set(snapshot));
      loading = bridge.get().then(
        (result) => {
          if (result.ok) set(result);
          else state = { ...state, loaded: true };
          return state;
        },
        () => {
          state = { ...state, loaded: true };
          return state;
        },
      ).finally(() => { loading = null; });
      return loading;
    },
    /** Records how the guide ended; `dismissed` only stops it opening again in this run. */
    async report(outcome: OnboardingReport): Promise<void> {
      const bridge = api();
      // Never ask again in this window, whatever the host answers.
      set({ ...state.snapshot, autoShow: false });
      if (!bridge) return;
      try {
        const result = await bridge.report(outcome);
        if (result.ok) set(result);
      } catch {
        // The next start simply does not open the guide by itself; nothing to repair.
      }
    },
    /** Tests only. */
    dispose(): void {
      off?.();
      off = null;
      state = EMPTY;
    },
  };
}

export type OnboardingClient = ReturnType<typeof createOnboardingClient>;

export const onboardingClient: OnboardingClient = createOnboardingClient(() =>
  typeof window === 'undefined' ? undefined : window.vibeMeet?.onboarding,
);
