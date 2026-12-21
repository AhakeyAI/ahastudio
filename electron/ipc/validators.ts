import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import type { z } from 'zod';
import { PendingTasks } from '../shared/pending-tasks.js';
import { IPC_CHANNELS, IPC_REJECTION_MESSAGES, type HardenedChannel, type IpcChannelSpec, type IpcRejection } from './ipc-schemas.js';

export { IPC_REJECTION_MESSAGES, type IpcRejection } from './ipc-schemas.js';

const stateWrites = new PendingTasks();
let stopping = false;
const closing = { ok: false, error: '应用正在退出' };

export function stopStateIpc() {
  stopping = true;
  return stateWrites.settled();
}

/** True once shutdown fenced state-writing IPC. */
export function isStateIpcStopping(): boolean {
  return stopping;
}

/** Shutdown waits for writes accepted through this before it closes the stores. */
export function trackStateWrite<T>(work: () => Promise<T>): Promise<T> {
  return stateWrites.track(Promise.resolve().then(work));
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

/** The sender's webContents id, or null when the event has none (synthetic events, destroyed senders). */
export function senderIdOf(event: unknown): number | null {
  try {
    const id = (event as { sender?: { id?: unknown } } | null | undefined)?.sender?.id;
    return typeof id === 'number' && Number.isInteger(id) ? id : null;
  } catch {
    return null;
  }
}

/** Only a window's top frame speaks for the person; a subframe never does. */
export function fromTopFrame(event: unknown): boolean {
  try {
    const record = event as { senderFrame?: unknown; sender?: { mainFrame?: unknown } } | null | undefined;
    const frame = record?.senderFrame;
    const main = record?.sender?.mainFrame;
    return !frame || !main || frame === main;
  } catch {
    return false;
  }
}

export function mainWindowSenderPolicy(getMainWindowId: () => number | null): SenderPolicy {
  return (event) => {
    const id = getMainWindowId();
    return id !== null && senderIdOf(event) === id && fromTopFrame(event);
  };
}

/** The main window or the standalone settings window. */
export function appWindowSenderPolicy(isAppWindow: (webContentsId: number) => boolean): SenderPolicy {
  return (event) => {
    const id = senderIdOf(event);
    return id !== null && fromTopFrame(event) && isAppWindow(id);
  };
}

const denyAll: SenderPolicy = () => false;

function allowed(policy: SenderPolicy, event: IpcMainInvokeEvent): boolean {
  try {
    const verdict = policy(event);
    return typeof verdict === 'boolean' ? verdict : verdict.ok;
  } catch {
    return false;
  }
}

function trimTrailingUndefined(args: unknown[]): unknown[] {
  const out = [...args];
  while (out.length > 0 && out[out.length - 1] === undefined) out.pop();
  return out;
}

type Verdict<A> = { ok: true; args: A } | { ok: false; reason: IpcRejection };

function admit<A extends unknown[]>(event: IpcMainInvokeEvent, raw: unknown[], spec: { authorize: SenderPolicy; args: z.ZodType<A>; write?: boolean }): Verdict<A> {
  if (!allowed(spec.authorize, event)) return { ok: false, reason: 'unauthorized' };
  if (spec.write && stopping) return { ok: false, reason: 'stopping' };
  const parsed = spec.args.safeParse(trimTrailingUndefined(raw));
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  return { ok: true, args: parsed.data };
}

export interface AuthorizedHandlerSpec<A extends unknown[]> {
  authorize: SenderPolicy;
  args: z.ZodType<A>;
  write?: boolean;
  reject: (reason: IpcRejection, error: string) => unknown;
  handler: (event: IpcMainInvokeEvent, ...args: A) => unknown;
}

/**
 * `ipcMain.handle` with a sender check, a strict argument schema and, for writes, the shutdown
 * fence. A refused call returns `reject(...)`, which keeps the channel's normal return shape.
 */
export function handleAuthorized<A extends unknown[]>(channel: string, spec: AuthorizedHandlerSpec<A>): void {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...raw: unknown[]) => {
    const verdict = admit(event, raw, spec);
    if (!verdict.ok) return spec.reject(verdict.reason, IPC_REJECTION_MESSAGES[verdict.reason]);
    if (!spec.write) return spec.handler(event, ...verdict.args);
    return stateWrites.track(Promise.resolve().then(() => spec.handler(event, ...verdict.args)));
  });
}

/** `ipcMain.on` with the same checks; refused messages are dropped. */
export function onAuthorized<A extends unknown[]>(
  channel: string,
  spec: Omit<AuthorizedHandlerSpec<A>, 'reject' | 'handler'> & { listener: (event: IpcMainEvent, ...args: A) => void },
): void {
  ipcMain.on(channel, (event: IpcMainEvent, ...raw: unknown[]) => {
    const verdict = admit(event as unknown as IpcMainInvokeEvent, raw, spec);
    if (verdict.ok) spec.listener(event, ...verdict.args);
  });
}

/**
 * Binds a sender policy to the shared channel table, so a module registers a hardened channel by
 * name alone. Modules that must stay free of runtime imports (e.g. for isolated tests) receive a
 * guard instead of importing this file.
 */
export interface IpcGuard {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handle(channel: HardenedChannel, handler: (event: IpcMainInvokeEvent, ...args: any[]) => unknown, reject?: IpcChannelSpec['reject']): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(channel: HardenedChannel, listener: (event: IpcMainEvent, ...args: any[]) => void): void;
}

export function createIpcGuard(authorize: SenderPolicy | undefined): IpcGuard {
  const policy = authorize ?? denyAll;
  return {
    handle(channel, handler, reject) {
      const spec: IpcChannelSpec = IPC_CHANNELS[channel];
      handleAuthorized(channel, { authorize: policy, args: spec.args, write: spec.write, reject: reject ?? spec.reject, handler });
    },
    on(channel, listener) {
      const spec: IpcChannelSpec = IPC_CHANNELS[channel];
      onAuthorized(channel, { authorize: policy, args: spec.args, listener });
    },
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
