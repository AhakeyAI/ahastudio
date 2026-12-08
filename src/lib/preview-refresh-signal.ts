// App-wide "Git / files may have changed" signal shared by the right-panel preview and main-stage
// preview tabs, so a stage tab refreshes with the panel without polling on its own. It only moves
// when a status read actually changed (silent polls that found nothing new never bump it).

type Listener = () => void;

let value = 0;
const listeners = new Set<Listener>();

export const previewRefreshSignal = {
  get: (): number => value,
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  bump(): void {
    value += 1;
    for (const listener of listeners) listener();
  },
};
