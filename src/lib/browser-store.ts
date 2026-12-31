// Native pages paint above the renderer. A released modal must not revive a previous tab.
let hidden = 0;
const listeners = new Set<() => void>();
export const browserHidden = () => hidden > 0;
export function watchBrowserVisibility(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function requestHideBrowser() {
  hidden++;
  listeners.forEach((fn) => fn());
  let released = false;
  return () => {
    if (released) return;
    released = true;
    hidden--;
    listeners.forEach((fn) => fn());
  };
}
