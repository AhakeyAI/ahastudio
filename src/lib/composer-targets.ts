// Registry of the composer each open conversation tab shows, so app-level input (voice dictation)
// can reach the active tab's composer without threading refs through the workspace tree.

export interface ComposerTarget {
  /** Appends text to the draft and focuses the composer; never sends. */
  append(text: string): void;
}

const targets = new Map<string, ComposerTarget>();

export const composerTargets = {
  register(windowId: string, target: ComposerTarget): () => void {
    targets.set(windowId, target);
    return () => {
      if (targets.get(windowId) === target) targets.delete(windowId);
    };
  },
  get(windowId: string): ComposerTarget | undefined {
    return targets.get(windowId);
  },
};
