import type { BrowserWindow, WebContentsView } from 'electron';

// Optional in-process mount for the development room. No renderer-facing registration.
type FrameFactory = (preload: string) => { window: BrowserWindow; view: WebContentsView };
export let workbenchFrame: FrameFactory | undefined;
export function mountWorkbench(factory: FrameFactory): void {
  if (workbenchFrame) throw new Error('A workbench is already mounted');
  workbenchFrame = factory;
}
