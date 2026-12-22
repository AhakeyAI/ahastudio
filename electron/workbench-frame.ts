import type { BrowserWindow, WebContentsView } from 'electron';

// Optional in-process mount for the development room. No renderer-facing registration.
type FrameFactory = (preload: string) => { window: BrowserWindow; view: WebContentsView };
export let workbenchFrame: FrameFactory | undefined;
interface RoomLifecycle {
  prepare(ports: { projectMemory(cwd: string): Promise<string[]>; codexStatus(): string }): Promise<void>;
  drain(): Promise<void>;
}
export let roomLifecycle: RoomLifecycle | undefined;
export function mountWorkbench(factory: FrameFactory, lifecycle:RoomLifecycle): void {
  if (workbenchFrame) throw new Error('A workbench is already mounted');
  workbenchFrame = factory;
  roomLifecycle = lifecycle;
}
