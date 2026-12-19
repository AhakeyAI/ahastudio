// Local program discovery for the settings page and launch menus: fixed actions only. The person
// picks a program in a native dialog opened here; the renderer sends nothing but a tool id.
import { BrowserWindow, dialog, webContents } from 'electron';
import { dirname } from 'node:path';
import { z } from 'zod';
import { LOCAL_TOOL_IDS, LOCAL_TOOLS, type LocalToolId } from '../local-tools/catalog.js';
import { localTools as defaultService, toolUses, type LocalToolStatus, type LocalToolsService, type ToolUses } from '../local-tools/service.js';
import { handleSecure } from './validators.js';

export interface LocalToolSummary extends LocalToolStatus {
  /** What a CLI can be used for right now; null for runtimes (Node.js, Git). */
  uses: ToolUses | null;
}

export interface LocalToolsIpcOptions {
  isPersonSender: (webContentsId: number) => boolean;
  /** Desktop drivers by id, with whether each may orchestrate. */
  drivers: () => readonly { id: string; capabilities: { orchestration: boolean } }[];
  controlPlaneReady: () => boolean;
  service?: LocalToolsService;
}

const toolId = z.enum(LOCAL_TOOL_IDS);

export function summarizeLocalTools(
  tools: readonly LocalToolStatus[],
  context: Pick<LocalToolsIpcOptions, 'drivers' | 'controlPlaneReady'>,
): LocalToolSummary[] {
  const drivers = new Map(context.drivers().map((driver) => [driver.id, driver]));
  const node = tools.find((tool) => tool.id === 'node');
  const ready = context.controlPlaneReady();
  return tools.map((tool) => {
    if (tool.kind !== 'cli' || !node) return { ...tool, uses: null };
    const driver = drivers.get(tool.id);
    return {
      ...tool,
      uses: toolUses(tool, { hasDriver: Boolean(driver), canOrchestrate: Boolean(driver?.capabilities.orchestration), node, controlPlaneReady: ready }),
    };
  });
}

export function registerLocalToolsIpc(options: LocalToolsIpcOptions): { dispose(): void } {
  const service = options.service ?? defaultService;
  const authorize = (event: Electron.IpcMainInvokeEvent) => options.isPersonSender(event.sender.id);
  const authorizeError = 'Sender is not an authorized application window';
  const summaries = (tools: readonly LocalToolStatus[] = service.list()) => summarizeLocalTools(tools, options);

  handleSecure('local-tools:list', {
    schema: z.object({}).strict(), authorize, authorizeError,
    handler: () => ({ ok: true, tools: summaries() }),
  });
  handleSecure('local-tools:refresh', {
    schema: z.object({ ids: z.array(toolId).max(LOCAL_TOOL_IDS.length).optional() }).strict(), authorize, authorizeError,
    handler: async (input) => ({ ok: true, tools: summaries(await service.refresh(input.ids as LocalToolId[] | undefined)) }),
  });
  handleSecure('local-tools:choose', {
    stateWrite: true, schema: z.object({ id: toolId }).strict(), authorize, authorizeError,
    handler: async (input, event) => {
      const id = input.id as LocalToolId;
      const current = service.get(id);
      const owner = BrowserWindow.fromWebContents(event.sender);
      const dialogOptions: Electron.OpenDialogOptions = {
        title: `选择 ${LOCAL_TOOLS[id].label} 程序`,
        properties: ['openFile', 'dontAddToRecent'],
        ...(current.chosenPath ?? current.path ? { defaultPath: dirname((current.chosenPath ?? current.path)!) } : {}),
        ...(process.platform === 'win32' ? { filters: [{ name: '程序', extensions: ['exe', 'cmd', 'bat', 'com'] }] } : {}),
      };
      const picked = owner ? await dialog.showOpenDialog(owner, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
      if (picked.canceled || picked.filePaths.length === 0) return { ok: true, canceled: true, tools: summaries() };
      await service.choose(id, picked.filePaths[0]!);
      return { ok: true, canceled: false, tools: summaries() };
    },
  });
  handleSecure('local-tools:reset', {
    stateWrite: true, schema: z.object({ id: toolId }).strict(), authorize, authorizeError,
    handler: async (input) => {
      await service.reset(input.id as LocalToolId);
      return { ok: true, tools: summaries() };
    },
  });

  const off = service.onChange((tools) => {
    const payload = summaries(tools);
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.isDestroyed() && options.isPersonSender(wc.id)) wc.send('local-tools:changed', payload);
    }
  });
  return { dispose: off };
}
