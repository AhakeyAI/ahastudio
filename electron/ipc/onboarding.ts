// Quick start state for the main window only: whether to open the guide, and how it ended.
import { webContents } from 'electron';
import { z } from 'zod';
import type { OnboardingHost } from '../onboarding.js';
import { handleSecure } from './validators.js';

export interface OnboardingIpcOptions {
  host: OnboardingHost;
  /** The main window only: the settings window and any other page never drive onboarding. */
  isMainWindow: (webContentsId: number) => boolean;
}

const reportSchema = z.object({ outcome: z.enum(['skipped', 'chat', 'workstream', 'terminal', 'dismissed']) }).strict();

export function registerOnboardingIpc(options: OnboardingIpcOptions): void {
  const authorize = (event: { sender: { id: number } }) => options.isMainWindow(event.sender.id);
  const authorizeError = 'Sender is not the main application window';
  handleSecure('onboarding:get', {
    schema: z.object({}).strict(), authorize, authorizeError,
    handler: () => ({ ok: true, ...options.host.takeInitialSnapshot() }),
  });
  handleSecure('onboarding:report', {
    stateWrite: true, schema: reportSchema, authorize, authorizeError,
    handler: async (input) => {
      try {
        const snapshot = await options.host.report(input.outcome);
        for (const wc of webContents.getAllWebContents()) {
          if (options.isMainWindow(wc.id)) wc.send('onboarding:changed', snapshot);
        }
        return { ok: true, ...snapshot };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
