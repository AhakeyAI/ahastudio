import { app, nativeImage, Notification, type BrowserWindow } from 'electron';
import { z } from 'zod';
import type { IpcContext } from './context.js';
import { handleSecure, mainWindowSenderPolicy } from './validators.js';

const PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

export const activitySetBadgeSchema = z
  .object({
    count: z.number().int().min(0).max(100_000),
    /** Windows taskbar overlay drawn by the renderer; Windows has no numeric app badge. */
    overlay: z.string().max(64_000).regex(PNG_DATA_URL_RE).optional(),
  })
  .strict();

export const activityNotifySchema = z
  .object({
    title: z.string().min(1).max(200),
    body: z.string().max(500),
    itemId: z.string().min(1).max(400),
  })
  .strict();

const isForeground = (win: BrowserWindow | null) => Boolean(win && win.isFocused() && !win.isMinimized());

/**
 * The activity center's reach outside the window: the to-do count on the taskbar / dock and a system
 * notification for new requests while the window is in the background. Clicking the notification
 * brings the window back and opens the center on that request.
 */
export function registerActivityIpc(ctx: {liveWindow: () => BrowserWindow | null; renderer?: IpcContext["liveWindow"]}): { dispose: () => void } {
  const renderer = ctx.renderer ?? ctx.liveWindow;
  const authorize = mainWindowSenderPolicy(() => renderer()?.webContents.id ?? null);
  const authorizeError = 'Sender is not the main window';
  let lastCount = 0;
  const flashWired = new WeakSet<BrowserWindow>();
  // Electron drops click handlers of notifications that were garbage-collected while shown.
  const shown = new Set<Notification>();

  handleSecure('activity:set-badge', {
    schema: activitySetBadgeSchema,
    authorize,
    authorizeError,
    handler: ({ count, overlay }) => {
      const win = ctx.liveWindow();
      try {
        if (process.platform !== 'win32') app.setBadgeCount(count);
        else if (win) {
          const icon = count > 0 && overlay ? nativeImage.createFromDataURL(overlay) : null;
          win.setOverlayIcon(icon && !icon.isEmpty() ? icon : null, count > 0 ? `${count} 项待处理` : '');
        }
        if (win && count > lastCount && !isForeground(win)) {
          if (!flashWired.has(win)) {
            flashWired.add(win);
            win.on('focus', () => win.flashFrame(false));
          }
          win.flashFrame(true);
        }
        if (win && count === 0) win.flashFrame(false);
      } catch {
        // Badges are best effort: some Linux desktops have no launcher badge.
      }
      lastCount = count;
      return { ok: true };
    },
  });

  handleSecure('activity:notify', {
    schema: activityNotifySchema,
    authorize,
    authorizeError,
    handler: ({ title, body, itemId }) => {
      if (process.env.AHA_BACKGROUND_LAUNCH === '1') return { ok: true, shown: false };
      if (isForeground(ctx.liveWindow()) || !Notification.isSupported()) return { ok: true, shown: false };
      const notification = new Notification({ title, body, silent: false });
      shown.add(notification);
      const forget = () => shown.delete(notification);
      notification.on('close', forget);
      notification.on('failed', forget);
      notification.on('click', () => {
        forget();
        const live = ctx.liveWindow();
        if (!live) return;
        if (live.isMinimized()) live.restore();
        live.show();
        live.focus();
        renderer()?.webContents.send('activity:open-item', { itemId });
      });
      notification.show();
      return { ok: true, shown: true };
    },
  });

  return {
    dispose: () => {
      for (const notification of shown) notification.close();
      shown.clear();
    },
  };
}
