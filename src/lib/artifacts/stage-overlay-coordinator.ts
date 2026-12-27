import type { ArtifactRect } from '../../types';

export class StageOverlayCoordinator {
  private holds = new Set<symbol>();
  private listeners = new Set<(hidden: boolean) => void>();
  private rect?: Readonly<ArtifactRect>;
  get stageRect() {
    return this.rect;
  }
  publish(rect: ArtifactRect) {
    this.rect = Object.freeze(rect);
    void window.vibeMeet?.artifactView?.setStageRect({ rect });
  }
  subscribe(cb: (hidden: boolean) => void) {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }
  private notify(hidden: boolean) {
    if (typeof window !== 'undefined') void window.vibeMeet?.artifactView?.setOverlayHidden({ hidden });
    for (const cb of this.listeners) cb(hidden);
  }
  acquireHide(reason: string) {
    const key = Symbol(reason);
    this.holds.add(key);
    if (this.holds.size === 1) this.notify(true);
    return () => {
      if (this.holds.delete(key) && !this.holds.size) this.notify(false);
    };
  }
}
export const stageOverlayCoordinator = new StageOverlayCoordinator();

export function observeRect(el: HTMLElement, send: (rect: ArtifactRect) => void) {
  let previous = '';
  const sync = () => {
    const r = el.getBoundingClientRect();
    const rect = {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
    const key = JSON.stringify(rect);
    if (key !== previous) {
      previous = key;
      send(rect);
    }
  };
  const observer = new ResizeObserver(sync);
  observer.observe(el);
  window.addEventListener('resize', sync);
  window.addEventListener('pointerup', sync, true);
  window.addEventListener('transitionend', sync, true);
  sync();
  return () => {
    observer.disconnect();
    window.removeEventListener('resize', sync);
    window.removeEventListener('pointerup', sync, true);
    window.removeEventListener('transitionend', sync, true);
  };
}
