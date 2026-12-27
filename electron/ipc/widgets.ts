import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type { WidgetFrames } from '../widgets/widget-frames.js';
import { WIDGET_ERROR_MAX, WIDGET_PRESENCE_MAX } from '../widgets/widget-frame.js';
import { WIDGET_NAME_MAX, WidgetRefusal, type WidgetRecord, type WidgetStore } from '../widgets/widget-store.js';
import { WIDGET_DOC_PATH_MAX } from '../widgets/widget-workspace.js';
import { fromTopFrame, isStateIpcStopping, IPC_REJECTION_MESSAGES, trackStateWrite } from './validators.js';

export interface WidgetsIpcDeps {
  isPersonSender(id: number): boolean;
  enabled(): boolean;
  store: WidgetStore;
  frames: WidgetFrames;
  /** Puts a widget the person made into the conversation's timeline. */
  shown(sessionId: string, widget: { id: string; name: string; version: number }): void;
  /** The Workstream an open conversation belongs to, or null. */
  workstreamOf(sessionId: string): string | null;
}

const id = z.string().regex(/^w[0-9a-f]{12}$/);
const frame = z.string().regex(/^f\d{1,12}$/);
const sessionId = z.string().min(1).max(200);
const workstreamId = z.string().regex(/^ws_[a-z0-9]{6,32}$/);
const theme = z.strictObject({
  dark: z.boolean(),
  vars: z.record(z.string().regex(/^--aha-[a-z0-9-]{1,40}$/), z.string().max(300)).refine((vars) => Object.keys(vars).length <= 40),
});

const REFUSALS: [RegExp, string][] = [
  [/^no such widget/, '这个组件已经不在了'],
  [/^off$/, '生成式界面已在设置中关闭'],
  [/^no such Workstream/, '这个 Workstream 已经不在了'],
  [/another Workstream/, '这个组件属于另一个 Workstream'],
  [/not kept by a Workstream/, '这个组件还没有固定到 Workstream'],
  [/no Workstream to keep/, '这个对话不属于任何 Workstream'],
  [/may not read its Workstream/, '这个组件没有读取工作区的权限'],
  [/conversation is closed/, '这个对话已经关闭'],
  [/HTML is empty/, 'HTML 是空的'],
  [/HTML is larger/, 'HTML 超过了 1 MB'],
  [/needs a name/, '请填写名称'],
  [/versions 1 to|no longer stored/, '这个版本不在了'],
  [/state would be larger/, '组件保存的内容超过了 1 MB'],
];

/** Only the person's own window reaches these; the widget's frame talks to that window by `postMessage`. */
export function registerWidgetsIpc(deps: WidgetsIpcDeps): () => void {
  const { store, frames } = deps;
  const names: string[] = [];
  function on<A>(name: string, args: z.ZodType<A>, run: (input: A) => unknown, write = false): void {
    names.push(name);
    ipcMain.handle(name, async (event: IpcMainInvokeEvent, raw: unknown) => {
      if (!fromTopFrame(event) || !deps.isPersonSender(event.sender.id)) return { ok: false, error: IPC_REJECTION_MESSAGES.unauthorized };
      if (write && isStateIpcStopping()) return { ok: false, error: IPC_REJECTION_MESSAGES.stopping };
      const parsed = args.safeParse(raw);
      if (!parsed.success) return { ok: false, error: IPC_REJECTION_MESSAGES.invalid };
      try {
        const work = async () => run(parsed.data);
        return { ok: true, value: await (write ? trackStateWrite(work) : work()) };
      } catch (error) {
        if (!(error instanceof WidgetRefusal)) console.warn('[widgets]', name, error);
        const detail = error instanceof WidgetRefusal ? error.message : '';
        return { ok: false, error: REFUSALS.find(([pattern]) => pattern.test(detail))?.[1] ?? '操作未完成，请重试', ...(detail ? { detail } : {}) };
      }
    });
  }

  on('widgets:list', z.union([z.strictObject({ sessionId }), z.strictObject({ workstreamId })]), (input) =>
    ('workstreamId' in input ? store.listWorkstream(input.workstreamId) : store.list(input.sessionId)));
  on('widgets:get', z.strictObject({ id }), (input) => store.get(input.id));
  on('widgets:source', z.strictObject({ id, version: z.number().int().min(1).optional() }), (input) => store.html(input.id, input.version));
  const content = { name: z.string().max(WIDGET_NAME_MAX), html: z.string().max(2 * 1024 * 1024) };
  on('widgets:create', z.union([
    z.strictObject({ sessionId, ...content }), z.strictObject({ workstreamId, ...content, workspaceRead: z.boolean().optional() }),
  ]), async (input) => {
    if (!deps.enabled()) throw new WidgetRefusal('off');
    if ('workstreamId' in input) return store.createForWorkstream(input.workstreamId, input.name, input.html, { workspaceRead: input.workspaceRead });
    const record: WidgetRecord = await store.create(input.sessionId, input.name, input.html);
    deps.shown(input.sessionId, { id: record.id, name: record.name, version: record.latest });
    return record;
  }, true);
  on('widgets:remove', z.strictObject({ id }), (input) => store.remove(input.id), true);
  // The Workstream is the one the widget's own conversation belongs to, never one the page names.
  on('widgets:promote', z.strictObject({ id }), (input) => {
    const record = store.get(input.id);
    if (!record) throw new WidgetRefusal('no such widget');
    const owner = record.sessionId === null ? null : deps.workstreamOf(record.sessionId);
    if (!owner) throw new WidgetRefusal('this conversation has no Workstream to keep the widget');
    return store.promoteToWorkstream(record.id, owner);
  }, true);
  on('widgets:set-pinned', z.strictObject({ id, on: z.boolean() }), (input) => store.setPinned(input.id, input.on), true);
  on('widgets:set-workspace-read', z.strictObject({ id, on: z.boolean() }), (input) => store.setWorkspaceRead(input.id, input.on), true);
  on('widgets:set-network', z.strictObject({ id, on: z.boolean() }), (input) => store.setNetwork(input.id, input.on), true);

  on('widgets:open', z.strictObject({ id, version: z.number().int().min(1).optional(), place: z.enum(['inline', 'dialog', 'panel']), theme }), async (input) => {
    const state = await store.state(input.id);
    const opened = frames.open({ id: input.id, place: input.place, theme: input.theme, ...(input.version ? { version: input.version } : {}) });
    return { ...opened, state, windows: frames.windows(input.id) };
  });
  on('widgets:update', z.strictObject({
    frame, visible: z.boolean().optional(), width: z.number().int().min(0).max(20_000).optional(), height: z.number().int().min(0).max(100_000).optional(),
    ready: z.literal(true).optional(), value: z.string().max(WIDGET_PRESENCE_MAX).optional(),
  }), ({ frame: one, value, ...patch }) => frames.update(one, { ...patch, ...(value === undefined ? {} : { value: JSON.parse(value) as unknown }) }));
  on('widgets:close', z.strictObject({ frame }), (input) => frames.close(input.frame));
  on('widgets:change', z.strictObject({ frame, ops: z.array(z.unknown()).min(1).max(10_000) }), (input) => {
    const owner = frames.owner(input.frame);
    if (!owner) throw new WidgetRefusal('no such widget window');
    return store.changeState(owner.widgetId, input.ops);
  }, true);
  on('widgets:workspace', z.strictObject({ frame, watch: z.boolean() }), (input) => frames.workspace(input.frame, input.watch));
  on('widgets:workspace-doc', z.strictObject({ frame, path: z.string().max(WIDGET_DOC_PATH_MAX) }), (input) => frames.workspaceDoc(input.frame, input.path));
  on('widgets:error', z.strictObject({ frame, source: z.string().max(20), text: z.string().max(WIDGET_ERROR_MAX) }), (input) => {
    const owner = frames.owner(input.frame);
    return owner ? store.reportError(owner.widgetId, owner.version, input.source, input.text) : undefined;
  }, true);
  on('widgets:answer', z.strictObject({
    frame, call: z.string().max(40), ok: z.boolean(), json: z.string().max(1024 * 1024).optional(), error: z.string().max(WIDGET_ERROR_MAX).optional(),
  }), (input) => frames.answer(input.frame, input.call, input.ok ? { ok: true, ...(input.json === undefined ? {} : { json: input.json }) } : { ok: false, error: input.error ?? 'failed' }));

  return () => { for (const name of names) ipcMain.removeHandler(name); };
}
