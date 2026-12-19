// Local program discovery and management for the settings page and launch menus: fixed actions only.
// The renderer sends a tool id and an action name; programs, arguments, URLs and file paths are all
// decided here (the person picks a program in a native dialog opened by this module).
import { BrowserWindow, clipboard, dialog, shell, webContents } from 'electron';
import { homedir } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { z } from 'zod';
import { LOCAL_CLI_IDS, LOCAL_TOOL_IDS, LOCAL_TOOLS, isLocalCliId, type LocalCliId, type LocalToolId } from '../local-tools/catalog.js';
import { CLI_ADAPTERS, TERMINAL_ACTIONS, maskEmail, terminalArgs, type TerminalAction } from '../local-tools/cli-adapters.js';
import { ToolChecksService, type CheckKind, type ToolChecks } from '../local-tools/cli-checks.js';
import { CLI_GUIDES, RUNTIME_GUIDES, guidePlatform, guideUrl, type GuideCommand } from '../local-tools/cli-guides.js';
import { cleanToolEnv } from '../local-tools/clean-env.js';
import { LINUX_TERMINALS, openCleanTerminal, type TerminalOpened, type TerminalRequest } from '../local-tools/clean-terminal.js';
import { summarizeEnvironment, type EnvironmentItem } from '../local-tools/environment.js';
import { isLaunchableFile } from '../local-tools/resolver.js';
import { localTools as defaultService, toolUses, type LocalToolStatus, type LocalToolsService, type ToolUses } from '../local-tools/service.js';
import type { CodexAccount, CodexRateLimits } from '../orchestration/codex-catalog.js';
import { handleSecure } from './validators.js';

export interface LocalToolSummary extends LocalToolStatus {
  /** What a CLI can be used for right now; null for runtimes (Node.js, Git). */
  uses: ToolUses | null;
  /** What AhaStudio supports for this CLI at all, regardless of the local install; null for runtimes. */
  supports: { desktop: boolean; orchestration: boolean } | null;
}

/** Static, per-platform facts about a CLI for the settings page: guides and offered actions. */
export interface LocalCliMeta {
  id: LocalCliId;
  docsUrl: string;
  installUrl: string;
  updateUrl: string | null;
  install: GuideCommand[];
  update: GuideCommand[];
  guideNote: string | null;
  terminalActions: TerminalAction[];
  loginHint: string | null;
  accountModel: 'single' | 'providers';
  appUsage: boolean;
}

export interface CodexAccountSummary {
  account: { type: CodexAccount['type']; email: string | null; planType: string | null; workspaceName: string | null } | null;
  accountError: string | null;
  limits: CodexRateLimits | null;
  limitsError: string | null;
  checkedAt: number;
}

export interface LocalToolsIpcOptions {
  isPersonSender: (webContentsId: number) => boolean;
  /** Desktop drivers by id, with whether each may orchestrate. */
  drivers: () => readonly { id: string; capabilities: { orchestration: boolean } }[];
  controlPlaneReady: () => boolean;
  service?: LocalToolsService;
  checks?: ToolChecksService;
  /** The default shell the terminal opens. */
  shellPath?: () => string | null;
  /** The agent MCP server file is in place. */
  mcpServerReady?: () => boolean;
  /** Folder for the clean terminal's short-lived launch script. */
  terminalScriptDir?: string;
  /** Codex account and usage through its app-server; absent where no catalog runs. */
  codexAccount?: () => { readAccount(): Promise<CodexAccount>; readRateLimits(): Promise<CodexRateLimits> } | null;
  /** Test seams. */
  openTerminal?: (request: TerminalRequest) => TerminalOpened;
  openExternal?: (url: string) => Promise<void>;
  writeClipboard?: (text: string) => void;
  platform?: NodeJS.Platform;
  home?: () => string;
}

const toolId = z.enum(LOCAL_TOOL_IDS);
const cliId = z.enum(LOCAL_CLI_IDS);
const checkKind = z.enum(['version', 'auth']);

export function summarizeLocalTools(
  tools: readonly LocalToolStatus[],
  context: Pick<LocalToolsIpcOptions, 'drivers' | 'controlPlaneReady'>,
): LocalToolSummary[] {
  const drivers = new Map(context.drivers().map((driver) => [driver.id, driver]));
  const node = tools.find((tool) => tool.id === 'node');
  const ready = context.controlPlaneReady();
  return tools.map((tool) => {
    if (tool.kind !== 'cli') return { ...tool, uses: null, supports: null };
    const driver = drivers.get(tool.id);
    const supports = { desktop: Boolean(driver), orchestration: Boolean(driver?.capabilities.orchestration) };
    if (!node) return { ...tool, uses: null, supports };
    return {
      ...tool,
      supports,
      uses: toolUses(tool, { hasDriver: Boolean(driver), canOrchestrate: Boolean(driver?.capabilities.orchestration), node, controlPlaneReady: ready }),
    };
  });
}

export function localCliMeta(platform: NodeJS.Platform = process.platform): LocalCliMeta[] {
  const os = guidePlatform(platform);
  return LOCAL_CLI_IDS.map((id) => {
    const guide = CLI_GUIDES[id];
    const adapter = CLI_ADAPTERS[id];
    return {
      id, docsUrl: guide.docsUrl, installUrl: guide.installUrl, updateUrl: guide.updateUrl,
      install: [...guide.install[os]], update: [...guide.update], guideNote: guide.note,
      terminalActions: TERMINAL_ACTIONS.filter((action) => terminalArgs(id, action) !== null),
      loginHint: adapter.loginHint, accountModel: adapter.accountModel, appUsage: adapter.appUsage,
    };
  });
}

const NOTES: Record<TerminalAction, string> = {
  open: '这是独立于 AhaStudio 的终端窗口。完成后关闭窗口，AhaStudio 会重新检查。',
  login: '请按 CLI 的提示在浏览器或终端中完成登录。完成后关闭窗口，AhaStudio 会重新检查登录状态。',
  logout: '正在退出登录。这会影响本机所有使用该 CLI 的程序。完成后关闭窗口。',
  'switch-account': '请按 CLI 的提示登录要切换到的账号，原账号会被替换。完成后关闭窗口。',
  usage: '额度由 CLI 直接查询并显示在此窗口，AhaStudio 不会保存。查看后关闭窗口。',
};

function networkLike(message: string): boolean {
  return /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|fetch failed|timed? ?out|超时/i.test(message);
}

function describeCodexError(error: unknown, what: string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (networkLike(message)) return `网络不可用或超时，暂时无法读取${what}。`;
  if (/not found|没有找到|ENOENT|无法启动/i.test(message)) return `无法启动 Codex，暂时无法读取${what}。`;
  return `Codex 没有返回${what}。`;
}

export function registerLocalToolsIpc(options: LocalToolsIpcOptions): { dispose(): void; checks: ToolChecksService } {
  const service = options.service ?? defaultService;
  const ownsChecks = !options.checks;
  const checks = options.checks ?? new ToolChecksService({ tools: service });
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir;
  const authorize = (event: Electron.IpcMainInvokeEvent) => options.isPersonSender(event.sender.id);
  const authorizeError = 'Sender is not an authorized application window';
  const summaries = (tools: readonly LocalToolStatus[] = service.list()) => summarizeLocalTools(tools, options);
  const openExternal = options.openExternal ?? ((url: string) => shell.openExternal(url));
  const writeClipboard = options.writeClipboard ?? ((value: string) => clipboard.writeText(value));
  const openTerminal = options.openTerminal ?? ((request: TerminalRequest) => openCleanTerminal(request, {
    platform,
    comspec: process.env.ComSpec ?? process.env.COMSPEC ?? 'C:\\Windows\\System32\\cmd.exe',
    powershell: platform === 'win32' ? service.findProgram('pwsh') ?? service.findProgram('powershell') : null,
    linuxTerminals: platform === 'linux'
      ? LINUX_TERMINALS.flatMap((command) => {
        const path = service.findProgram(command);
        return path ? [{ command, path }] : [];
      })
      : [],
  }));

  const broadcast = (channel: string, payload: unknown) => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.isDestroyed() && options.isPersonSender(wc.id)) wc.send(channel, payload);
    }
  };

  const environment = (snapshot: readonly ToolChecks[] = checks.snapshot(['git', 'node'])): EnvironmentItem[] => {
    const byId = new Map(snapshot.map((entry) => [entry.id, entry]));
    const versionOf = (id: 'git' | 'node') => byId.get(id)?.version ?? checks.snapshot([id])[0]!.version;
    const shellPath = options.shellPath?.() ?? null;
    const launchable = Boolean(shellPath && (isAbsolute(shellPath) ? isLaunchableFile(shellPath, platform) : service.findProgram(shellPath)));
    return summarizeEnvironment({
      git: service.get('git'), node: service.get('node'),
      gitVersion: versionOf('git'), nodeVersion: versionOf('node'),
      shell: { path: shellPath, launchable },
      controlPlaneReady: options.controlPlaneReady(),
      mcpServerReady: options.mcpServerReady?.() ?? true,
    });
  };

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

  handleSecure('local-tools:meta', {
    schema: z.object({}).strict(), authorize, authorizeError,
    handler: () => ({
      ok: true, platform: guidePlatform(platform), clis: localCliMeta(platform),
      runtimes: { git: RUNTIME_GUIDES.git, node: RUNTIME_GUIDES.node },
    }),
  });

  handleSecure('local-tools:checks', {
    schema: z.object({
      ids: z.array(toolId).max(LOCAL_TOOL_IDS.length).optional(),
      kinds: z.array(checkKind).min(1).max(2).optional(),
      force: z.boolean().optional(),
      manual: z.boolean().optional(),
    }).strict(),
    authorize, authorizeError,
    handler: (input) => {
      const ids = (input.ids?.length ? input.ids : LOCAL_TOOL_IDS) as LocalToolId[];
      checks.request(ids, (input.kinds ?? ['version', 'auth']) as CheckKind[], { force: input.force, manual: input.manual });
      return { ok: true, checks: checks.snapshot(), revision: checks.revision() };
    },
  });

  handleSecure('local-tools:environment', {
    schema: z.object({ refresh: z.boolean().optional() }).strict(), authorize, authorizeError,
    handler: async (input) => {
      if (input.refresh) await service.refresh(['git', 'node']);
      checks.request(['git', 'node'], ['version'], { force: input.refresh });
      return { ok: true, environment: environment(), revision: checks.revision() };
    },
  });

  handleSecure('local-tools:open-terminal', {
    schema: z.object({
      id: z.union([cliId, z.literal('shell')]),
      action: z.enum(TERMINAL_ACTIONS as unknown as [TerminalAction, ...TerminalAction[]]),
      /** Sign-out and account switches affect other programs; the page asks the person first. */
      confirmed: z.boolean().optional(),
    }).strict(),
    authorize, authorizeError,
    handler: (input) => {
      const action = input.action as TerminalAction;
      if ((action === 'logout' || action === 'switch-account') && input.confirmed !== true) {
        return { ok: false, error: '退出登录和切换账号需要先确认。' };
      }
      const env = cleanToolEnv(process.env, service.augmentedPath());
      const base = { env, home: home(), scriptDir: options.terminalScriptDir ?? `${home()}/.ahastudio-terminal` };
      if (input.id === 'shell') {
        if (action !== 'open') return { ok: false, error: '不支持的终端操作' };
        const opened = openTerminal({ ...base, program: null, args: [], note: '可以在这里粘贴并运行官方安装命令。安装完成后回到 AhaStudio 点「重新检测」。' });
        void opened.closed?.then(() => service.refresh());
        return { ok: true, tracksClose: opened.closed !== null };
      }
      const id = input.id as LocalCliId;
      const args = terminalArgs(id, action);
      if (!args) return { ok: false, error: `${LOCAL_TOOLS[id].label} 不支持这个操作。` };
      const status = service.get(id, { fresh: true });
      // A missing chosen program is never replaced by another copy on PATH.
      if (!status.path) return { ok: false, error: status.problemText ?? `没有找到 ${LOCAL_TOOLS[id].label}。` };
      const hint = action === 'open' ? CLI_ADAPTERS[id].loginHint : null;
      const opened = openTerminal({ ...base, program: status.path, args, note: hint ? `${hint} ${NOTES.open}` : NOTES[action] });
      broadcast('local-tools:terminal', { id, action, state: 'opened' });
      void opened.closed?.then(() => {
        broadcast('local-tools:terminal', { id, action, state: 'closed' });
        // The window closing is not success: it only triggers a fresh look.
        checks.request([id], action === 'open' ? ['version', 'auth'] : ['auth'], { force: true, manual: true });
      });
      return { ok: true, tracksClose: opened.closed !== null };
    },
  });

  handleSecure('local-tools:open-guide', {
    schema: z.union([
      z.object({ id: cliId, link: z.enum(['docs', 'install', 'update']) }).strict(),
      z.object({ id: z.enum(['git', 'node']), link: z.literal('install') }).strict(),
    ]),
    authorize, authorizeError,
    handler: async (input) => {
      const url = isLocalCliId(input.id) ? guideUrl(input.id, input.link) : RUNTIME_GUIDES[input.id as 'git' | 'node'].url;
      if (!url) return { ok: false, error: '没有可打开的官方说明。' };
      await openExternal(url);
      return { ok: true };
    },
  });

  handleSecure('local-tools:copy', {
    schema: z.union([
      z.object({ id: toolId, what: z.literal('path') }).strict(),
      z.object({ id: cliId, what: z.enum(['install', 'update']), index: z.number().int().min(0).max(10) }).strict(),
    ]),
    authorize, authorizeError,
    handler: (input) => {
      let value: string | null = null;
      if (input.what === 'path') {
        const status = service.get(input.id as LocalToolId);
        value = status.path ?? status.chosenPath;
      } else {
        const guide = CLI_GUIDES[input.id as LocalCliId];
        const list = input.what === 'install' ? guide.install[guidePlatform(platform)] : guide.update;
        value = list[input.index]?.command ?? null;
      }
      if (!value) return { ok: false, error: '没有可复制的内容。' };
      writeClipboard(value);
      return { ok: true };
    },
  });

  let codexInflight: Promise<CodexAccountSummary> | null = null;
  handleSecure('local-tools:codex-account', {
    schema: z.object({}).strict(), authorize, authorizeError,
    handler: async () => {
      const catalog = options.codexAccount?.() ?? null;
      if (!catalog) return { ok: false, error: '当前环境无法读取 Codex 账号信息。' };
      if (!service.get('codex').launch) return { ok: false, error: '没有可以启动的 Codex，无法读取账号信息。' };
      codexInflight ??= (async (): Promise<CodexAccountSummary> => {
        const [account, limits] = await Promise.allSettled([catalog.readAccount(), catalog.readRateLimits()]);
        const acc = account.status === 'fulfilled' ? account.value : null;
        return {
          account: acc && acc.type !== 'none'
            ? { type: acc.type, email: acc.email ? maskEmail(acc.email) : null, planType: acc.planType, workspaceName: acc.workspaceName }
            : null,
          accountError: account.status === 'rejected' ? describeCodexError(account.reason, '账号信息') : null,
          limits: limits.status === 'fulfilled' ? limits.value : null,
          // API key sign-ins have no ChatGPT usage limits; that is not a sign-in problem.
          limitsError: limits.status === 'rejected'
            ? acc?.type === 'apiKey' ? '使用 API Key 时没有 ChatGPT 额度信息。' : describeCodexError(limits.reason, '额度')
            : null,
          checkedAt: Date.now(),
        };
      })().finally(() => {
        codexInflight = null;
      });
      return { ok: true, summary: await codexInflight };
    },
  });

  const offTools = service.onChange((tools) => {
    broadcast('local-tools:changed', summaries(tools));
  });
  const offChecks = checks.onChange((snapshot, revision) => {
    broadcast('local-tools:checks-changed', { checks: snapshot, environment: environment(snapshot), revision });
  });
  return {
    checks,
    dispose: () => {
      offTools();
      offChecks();
      if (ownsChecks) checks.dispose();
    },
  };
}
