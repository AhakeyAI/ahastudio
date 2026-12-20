import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { z } from 'zod';
import { PendingTasks } from '../shared/pending-tasks.js';

const stateWrites = new PendingTasks();
let stopping = false;
const closing = { ok: false, error: '应用正在退出' };

export function stopStateIpc() {
  stopping = true;
  return stateWrites.settled();
}

export function handleStateWrite<T>(channel: string, handler: (event: IpcMainInvokeEvent, input: T) => Promise<unknown>) {
  ipcMain.handle(channel, (event, input) => stopping ? closing : stateWrites.track(handler(event, input)));
}

export type SenderPolicy = (event: IpcMainInvokeEvent) => boolean | { ok: boolean; error?: string };

/** Local commands must never be forwarded, including board messages addressed to @members. */
export function assertForwardableMessage(text: string): void {
  if (/^\s*(?:@#?[\w.-]+[\s,，:：]+)*\/brain\b/iu.test(text)) {
    throw new Error('项目记忆命令只能在会话输入框本地执行');
  }
}

export function mainWindowSenderPolicy(getMainWindowId: () => number | null): SenderPolicy {
  return (event) => {
    const id = getMainWindowId();
    return id !== null && event.sender.id === id;
  };
}

export function handleSecure<T extends z.ZodTypeAny>(
  channel: string,
  opts: {
    stateWrite?: boolean;
    authorize?: SenderPolicy;
    authorizeError?: string;
    schema?: T;
    handler: (input: z.infer<T>, event: IpcMainInvokeEvent) => unknown | Promise<unknown>;
  },
): void {
  const handle = opts.stateWrite ? handleStateWrite : ipcMain.handle.bind(ipcMain);
  handle(channel, async (event: IpcMainInvokeEvent, rawInput: unknown) => {
    if (stopping) return closing;
    if (opts.authorize) {
      const verdict = opts.authorize(event);
      const allowed = typeof verdict === 'boolean' ? verdict : verdict.ok;
      if (!allowed) {
        return {
          ok: false,
          error:
            (typeof verdict === 'object' && verdict.error) ||
            opts.authorizeError ||
            'Unauthorized IPC sender',
        };
      }
    }
    try {
      if (opts.schema) {
        const normalizedInput = rawInput === undefined ? {} : rawInput;
        const parsed = opts.schema.safeParse(normalizedInput);
        if (!parsed.success) {
          return { ok: false, error: 'Invalid IPC payload' };
        }
        return await opts.handler(parsed.data, event);
      }
      return await opts.handler(rawInput as z.infer<T>, event);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}
