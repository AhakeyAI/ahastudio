// Local program discovery and management for the settings page and launch menus: fixed actions only.
// The renderer sends a tool id and an action name; programs, arguments, URLs and file paths are all
// decided here (the person picks a program in a native dialog opened by this module).
import { BrowserWindow, clipboard, dialog, shell, webContents } from 'electron';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { LOCAL_CLI_IDS, LOCAL_TOOL_IDS, LOCAL_TOOLS, isLocalCliId, type LocalCliId, type LocalToolId } from '../local-tools/catalog.js';
import { CLI_ADAPTERS, TERMINAL_ACTIONS, maskEmail, summaryLabel, terminalArgs, type TerminalAction } from '../local-tools/cli-adapters.js';
import { ToolChecksService, programKey, type CheckKind, type ToolChecks, type ToolChecksOptions } from '../local-tools/cli-checks.js';
import { CliUpdatesService } from '../local-tools/cli-updates.js';
import { CLI_GUIDES, RUNTIME_GUIDES, guidePlatform, guideUrl, type GuideCommand } from '../local-tools/cli-guides.js';
import { safeCliEnvOverlay } from '../local-tools/cli-env.js';
import { cleanToolEnv } from '../local-tools/clean-env.js';
import { LINUX_TERMINALS, openCleanTerminal, type TerminalOpened, type TerminalRequest } from '../local-tools/clean-terminal.js';
import { summarizeEnvironment, type EnvironmentItem } from '../local-tools/environment.js';
import { isLaunchableFile } from '../local-tools/resolver.js';
import { localTools as defaultService, toolUses, type LocalToolStatus, type LocalToolsService, type ToolUses } from '../local-tools/service.js';
import type { CodexAccount, CodexRateLimits } from '../orchestration/codex-catalog.js';
import { catalogScope, type CatalogScope } from './ipc-schemas.js';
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
  accountChanged?: (id: LocalCliId) => void;
  isPersonSender: (webContentsId: number) => boolean;
  /** Desktop drivers by id, with whether each may orchestrate. */
  drivers: () => readonly { id: string; capabilities: { orchestration: boolean } }[];
  controlPlaneReady: () => boolean;
  service?: LocalToolsService;
  checks?: ToolChecksService;
  codexAuth?: ToolChecksOptions['codexAuth'];
  agySignedOut?: (scope: CatalogScope) => Promise<boolean>;
  reuseCodexStatus?: () => boolean;
  codexIdentity?: (programId: string) => string;
  providerEnv?: ToolChecksOptions['providerEnv'];
  updates?: CliUpdatesService;
  /** The default shell the terminal opens. */
  shellPath?: () => string | null;
  /** The agent MCP server file is in place. */
  mcpServerReady?: () => boolean;
  /** Folder for the clean terminal's short-lived launch script. */
  terminalScriptDir?: string;
  /** Fresh short-lived catalog for a single account/usage read, independent of session catalogs. */
  codexAccount?: () => { readAccount(): Promise<CodexAccount>; readRateLimits(): Promise<CodexRateLimits>; dispose?(): Promise<void> } | null;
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
  context: Pick<LocalToolsIpcOptions, 'drivers' | 'controlPlaneReady' | 'mcpServerReady'>,
): LocalToolSummary[] {
  const drivers = new Map(context.drivers().map((driver) => [driver.id, driver]));
  const node = tools.find((tool) => tool.id === 'node');
  const ready = context.controlPlaneReady();
  const mcpServerReady = context.mcpServerReady?.() ?? true;
  return tools.map((tool) => {
    if (tool.kind !== 'cli') return { ...tool, uses: null, supports: null };
    const driver = drivers.get(tool.id);
    const supports = { desktop: Boolean(driver), orchestration: Boolean(driver?.capabilities.orchestration) };
    if (!node) return { ...tool, uses: null, supports };
    return {
      ...tool,
      supports,
      uses: toolUses(tool, { hasDriver: Boolean(driver), canOrchestrate: Boolean(driver?.capabilities.orchestration), node, controlPlaneReady: ready, mcpServerReady }),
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
  open: '这是独立于 AhaStudio 的终端窗口。完成后可回到设置重新检查。',
  login: '请按 CLI 的提示在浏览器或终端中完成登录。完成后请回到设置查看登录状态。',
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
  const checks = options.checks ?? new ToolChecksService({ tools: service, codexAuth: options.codexAuth, providerEnv: options.providerEnv });
  const platform = options.platform ?? process.platform;
  const updates = options.updates ?? new CliUpdatesService({ platform });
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

  let lastMcpState: string | null = null;
  const environment = (snapshot: readonly ToolChecks[] = checks.snapshot(['git', 'node'])): EnvironmentItem[] => {
    const byId = new Map(snapshot.map((entry) => [entry.id, entry]));
    const versionOf = (id: 'git' | 'node') => byId.get(id)?.version ?? checks.snapshot([id])[0]!.version;
    const shellPath = options.shellPath?.() ?? null;
    const launchable = Boolean(shellPath && (isAbsolute(shellPath) ? isLaunchableFile(shellPath, platform) : service.findProgram(shellPath)));
    const controlPlaneReady = options.controlPlaneReady();
    const mcpServerReady = options.mcpServerReady?.() ?? true;
    const mcpState = `${controlPlaneReady}:${mcpServerReady}`;
    // A repaired or missing MCP file doesn't change any CLI paths. Refresh launchers too.
    if (lastMcpState !== null && lastMcpState !== mcpState) broadcast('local-tools:changed', summaries());
    lastMcpState = mcpState;
    return summarizeEnvironment({
      git: service.get('git'), node: service.get('node'),
      gitVersion: versionOf('git'), nodeVersion: versionOf('node'),
      shell: { path: shellPath, launchable },
      controlPlaneReady, mcpServerReady,
    });
  };

  handleSecure('local-tools:list', {
    schema: z.object({}).strict(), authorize, authorizeError,
    handler: () => ({ ok: true, tools: summaries() }),
  });
  handleSecure('local-tools:scan-clis', {
    schema: z.object({}).strict(), authorize, authorizeError,
    handler: () => {
      service.scheduleCliScan();
      return { ok: true };
    },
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

  let codexGeneration = 0;
  let codexInflight: { key: string; login: number; identity?: string; read: Promise<CodexAccountSummary> } | null = null;
  const invalidateAccount = (id: LocalCliId = 'codex') => {
    options.accountChanged?.(id);
    if (id !== 'codex') return;
    codexGeneration++;
    codexInflight = null;
  };

  handleSecure('local-tools:checks', {
    schema: z.object({
      ids: z.array(toolId).max(LOCAL_TOOL_IDS.length).optional(),
      kinds: z.array(checkKind).min(1).max(2).optional(),
      force: z.boolean().optional(),
      manual: z.boolean().optional(),
      pickerScope: catalogScope.optional(),
    }).strict(),
    authorize, authorizeError,
    handler: (input) => {
      const ids = (input.ids?.length ? input.ids : LOCAL_TOOL_IDS) as LocalToolId[];
      const manual = input.manual === true && ids.length === 1 && input.kinds?.length === 1 && input.kinds[0] === 'auth';
      if (manual || input.force) for (const id of ids) {
        // A general rescan never runs agy's manual login command. Its actual program,
        // version and environment transitions have independent invalidation paths.
        if (isLocalCliId(id) && (manual || (id !== 'codex' && id !== 'antigravity'))) invalidateAccount(id);
      }
      const kinds = (input.kinds ?? ['version', 'auth']) as CheckKind[];
      if (input.force && !input.ids && !input.kinds && options.reuseCodexStatus?.()) {
        // A generic scan can share the normal login TTL only with current file-backed proof.
        // An explicit login check, expired TTL or changed identity still advances the generation.
        checks.request(ids.filter(id => id !== 'codex'), kinds, { force: true });
        checks.request(['codex'], ['version'], { force: true });
        checks.request(['codex'], ['auth']);
      } else checks.request(ids, kinds, { force: input.force, manual });
      const snapshot = () => ({ ok: true, checks: checks.snapshot(), revision: checks.revision() });
      if (!input.pickerScope || !options.agySignedOut) return snapshot();
      return options.agySignedOut(input.pickerScope).then(agySignedOut => ({ ...snapshot(), agySignedOut }),
        () => snapshot());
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

  handleSecure('local-tools:updates', {
    schema: z.object({}).strict(), authorize, authorizeError,
    handler: () => ({ ok: true, updates: updates.snapshot() }),
  });

  handleSecure('local-tools:check-updates', {
    schema: z.object({
      ids: z.array(cliId).max(LOCAL_CLI_IDS.length).optional(),
      force: z.boolean().optional(),
    }).strict(),
    authorize, authorizeError,
    handler: async (input) => {
      const requested = (input.ids?.length ? input.ids : LOCAL_CLI_IDS) as LocalCliId[];
      const installed = requested.filter((id) => Boolean(service.get(id).path));
      if (installed.length === 0) return { ok: true, updates: updates.snapshot(requested) };
      const checkById = new Map(checks.snapshot(installed).map((entry) => [entry.id, entry]));
      const targets = installed.map((id) => ({
        id,
        installedVersion: checkById.get(id)?.version.version ?? null,
        path: service.get(id).path,
      }));
      await updates.check(targets, { force: input.force });
      return { ok: true, updates: updates.snapshot(LOCAL_CLI_IDS) };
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
      const env = cleanToolEnv(process.env, service.augmentedPath(), {}, false);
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
      const dependencyPath = status.nodeInterpreter || id === 'dsh' ? service.augmentedPath(status) : undefined;
      const dshSettings = id === 'dsh' ? service.dshSettings() : undefined;
      // Carry only the effective account directory, never export the CLI environment or credentials.
      const codexHome = platform === 'darwin' && id === 'codex' && action !== 'open'
        ? safeCliEnvOverlay(options.codexAuth?.env()).CODEX_HOME ?? process.env.CODEX_HOME ?? resolve(process.env.HOME || base.home, '.codex')
        : undefined;
      const opened = openTerminal({
        ...base, dependencyPath, dshSettings, codexHome,
        env: dependencyPath || codexHome !== undefined
          ? cleanToolEnv(process.env, dependencyPath ?? service.augmentedPath(), codexHome !== undefined ? { CODEX_HOME: codexHome } : dshSettings, false)
          : env,
        program: status.path, args, note: hint ? `${hint} ${NOTES.open}` : NOTES[action],
      });
      invalidateAccount(id);
      if (action === 'login' || action === 'switch-account' || action === 'logout') checks.forgetLogin(id);
      const openedKey = programKey(status);
      broadcast('local-tools:terminal', { id, action, state: opened.closed ? 'opened' : 'manual' });
      void opened.closed?.then(() => {
        invalidateAccount(id);
        broadcast('local-tools:terminal', { id, action, state: 'closed' });
        // A terminal closing never grants permission to run an online status command.
        if (programKey(service.get(id)) !== openedKey) return;
        checks.request([id], action === 'open' ? ['version', 'auth'] : ['auth'], { force: true });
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

  handleSecure('local-tools:codex-account', {
    schema: z.object({}).strict(), authorize, authorizeError,
    handler: async () => {
      const status = service.get('codex');
      const key = programKey(status);
      if (!status.launch || !key) return { ok: false, error: '没有可以启动的 Codex，无法读取账号信息。' };
      const generation = codexGeneration;
      const login = checks.codexRoomAuth().generation;
      const identity = options.codexIdentity?.(key);
      const readAccount = async (): Promise<CodexAccountSummary> => {
        const catalog = options.codexAccount?.();
        if (!catalog) throw new Error('当前环境无法读取 Codex 账号信息。');
        try {
          const [account, limits] = await Promise.allSettled([catalog.readAccount(), catalog.readRateLimits()]);
          const acc = account.status === 'fulfilled' ? account.value : null;
          return {
            account: acc && acc.type !== 'none'
              ? { type: acc.type, email: acc.email ? maskEmail(acc.email) : null, planType: summaryLabel(acc.planType), workspaceName: acc.workspaceName }
              : null,
            accountError: account.status === 'rejected' ? describeCodexError(account.reason, '账号信息') : null,
            limits: limits.status === 'fulfilled' ? limits.value : null,
            // API key sign-ins have no ChatGPT usage limits; that is not a sign-in problem.
            limitsError: limits.status === 'rejected'
              ? acc?.type === 'apiKey' ? '使用 API Key 时没有 ChatGPT 额度信息。' : describeCodexError(limits.reason, '额度')
              : null,
            checkedAt: Date.now(),
          };
        } finally {
          await catalog.dispose?.();
        }
      };
      // Two windows may share a read only while they refer to the same program and login.
      if (codexInflight?.key !== key || codexInflight.login !== login || codexInflight.identity !== identity) {
        codexInflight = { key, login, identity, read: readAccount() };
      }
      const pending = codexInflight;
      try {
        const summary = await pending.read;
        if (generation !== codexGeneration || login !== checks.codexRoomAuth().generation ||
            key !== programKey(service.get('codex')) || identity !== options.codexIdentity?.(key)) {
          return { ok: false, error: 'Codex 程序或登录状态已变更，请重新读取。' };
        }
        checks.setCodexSummary(summary.account?.email ?? null, summary.account?.planType ?? null);
        return { ok: true, summary };
      } finally {
        if (codexInflight === pending) codexInflight = null;
      }
    },
  });

  const offTools = service.onChange((tools) => {
    const codex = tools.find(tool => tool.id === 'codex');
    if (codexInflight && codex && codexInflight.key !== programKey(codex)) invalidateAccount();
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
