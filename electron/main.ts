import { verificationRepoKey } from './orchestration/verification-config.js';
import { normalizePermissionPolicy } from './orchestration/permission-policy.js';
import { app, BrowserWindow, dialog, nativeTheme, protocol, screen, session, shell } from 'electron';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgentHookServer,
  formatAdditionalContextHookStdout,
  formatPostToolContextHookStdout,
  supportsPostToolContextInjection,
} from './agent/agent-hook-server.js';
import { AgentHookInstaller } from './agent/agent-hook-installer.js';
import {
  AGENT_MCP_CLI_IDS,
  AgentMcpInstaller,
  type AgentMcpCliId,
} from './agent/agent-mcp-installer.js';
import { AgentStatusStore } from './agent/agent-status-store.js';
import { coordinatorInstructions } from './orchestration/coordinator-prompt.js';
import { registerAgentIpc } from './ipc/agent.js';
import { registerAgentHooksIpc } from './ipc/agent-hooks.js';
import { registerAgentMcpIpc } from './ipc/agent-mcp.js';
import { registerAsrIpc } from './ipc/asr.js';
import type { IpcContext } from './ipc/context.js';
import { registerDesktopIpc } from './ipc/desktop.js';
import { registerDialogIpc } from './ipc/dialog.js';
import { registerGitIpc } from './ipc/git.js';
import { registerSettingsIpc } from './ipc/settings.js';
import { registerSettingsWindowIpc } from './ipc/settings-window.js';
import { registerShellPtyIpc } from './ipc/shell-pty.js';
import { isOrchestrationCliId, resolveMcpLaunchArgs } from './local-cli.js';
import { registerWorkspaceFsIpc } from './ipc/workspace-fs.js';
import { getPtyHost } from './pty-host.js';
import {
  buildRendererSecurityHeaders,
  resolveAppAssetPath,
  themeBackgroundColor,
} from './renderer-security.js';
import {
  getSettings,
  normalizeOrchestrationSettings,
} from './store.js';
import { getDefaultWorkspaceStateStore } from './persistence/workspace-state-store.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const APP_ROOT = resolve(__dirname, '..');
const DIST_DIR = join(APP_ROOT, 'dist');
const PRELOAD_PATH = join(__dirname, 'preload.cjs');
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL;
const DEV_ORIGIN = DEV_SERVER_URL ? new URL(DEV_SERVER_URL).origin : null;

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: false,
    },
  },
]);

if (process.platform === 'linux') {
  app.disableHardwareAcceleration();
}

try {
  const marker = join(app.getPath('userData'), '.gpu-init-marker');
  if (existsSync(marker)) {
    app.disableHardwareAcceleration();
  }
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(marker, String(Date.now()), 'utf8');
  app.once('browser-window-created', () => {
    setTimeout(() => {
      try { unlinkSync(marker); } catch { /* ignore */ }
    }, 5000).unref();
  });
} catch { /* non-fatal */ }

/** Only report simple user-level defaults; never expose the configuration document or place these hints in launch arguments. */
function localWorkerDefaults(): Record<string, { model?: string; effort?: string }> {
  const defaults: Record<string, { model?: string; effort?: string }> = {};
  function read(path: string): string {
    const stat = statSync(path);
    return stat.isFile() && stat.size <= 256 * 1024 ? readFileSync(path, 'utf8') : '';
  }
  const option = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][\w./:-]{0,127}$/.test(value) ? value : undefined;
  try {
    const toml = read(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'));
    const root = toml.split(/^\s*\[/m, 1)[0];
    defaults.codex = {
      model: option(/^model\s*=\s*["']([^"']+)["']/m.exec(root)?.[1]),
      effort: option(/^model_reasoning_effort\s*=\s*["']([^"']+)["']/m.exec(root)?.[1]),
    };
  } catch { /* Missing or unreadable configuration leaves the CLI default unknown. */ }
  try {
    const config = JSON.parse(read(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')));
    defaults.claude = { model: option(config.model), effort: option(config.effortLevel) };
  } catch { /* The roster is still available without local settings. */ }
  return defaults;
}

let mainWindow: BrowserWindow | null = null;
let currentCwd: string | undefined;
let agentHookServer: AgentHookServer | null = null;
let disposeAgentIpc: (() => void) | null = null;
let disposeAgentHooks: (() => void) | null = null;
let disposeAgentMcp: (() => void) | null = null;
let disposeOrchestration: (() => void) | null = null;
let stopCodexWorkersOnQuit: (() => Promise<void> | null) | null = null;
let waitingForCodexShutdown = false;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function isTrustedRendererUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin === 'app://bundle') return true;
    if (DEV_ORIGIN && parsed.origin === DEV_ORIGIN) return true;
  } catch { /* invalid URL -> untrusted */ }
  return false;
}

function registerAppProtocol(): void {
  const securityHeaders = buildRendererSecurityHeaders({
    isDev: Boolean(DEV_SERVER_URL),
    devServerUrl: DEV_SERVER_URL,
  });

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (!isTrustedRendererUrl(details.url)) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        ...securityHeaders,
      },
    });
  });

  protocol.handle('app', async (request) => {
    const resolved = resolveAppAssetPath(DIST_DIR, request.url);
    if (!resolved) {
      return new Response('Forbidden', { status: 403 });
    }
    let body: Buffer<ArrayBuffer>;
    try {
      body = await readFile(resolved);
    } catch {
      return new Response('Not found', { status: 404 });
    }
    const mime = MIME_TYPES[extname(resolved).toLowerCase()] ?? 'application/octet-stream';
    const headers = new Headers({ 'content-type': mime });
    for (const [k, vals] of Object.entries(securityHeaders)) {
      if (vals.length > 0) headers.set(k, vals.join(', '));
    }
    return new Response(body, { status: 200, headers });
  });
}

function installSecurityGuards(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (isTrustedRendererUrl(targetUrl)) return;
    event.preventDefault();
  });
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 720,
    minHeight: 520,
    title: 'AhaStation Local CLI',
    backgroundColor: themeBackgroundColor(nativeTheme.shouldUseDarkColors),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  installSecurityGuards(win);
  mainWindow = win;

  const onThemeUpdated = () => {
    if (!win.isDestroyed()) {
      win.setBackgroundColor(themeBackgroundColor(nativeTheme.shouldUseDarkColors));
    }
  };
  nativeTheme.on('updated', onThemeUpdated);

  win.on('closed', () => {
    nativeTheme.removeListener('updated', onThemeUpdated);
    if (mainWindow === win) mainWindow = null;
  });

  if (DEV_SERVER_URL) {
    void win.loadURL(DEV_SERVER_URL);
  } else {
    void win.loadURL('app://bundle/index.html');
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (app.isReady()) {
      createWindow();
    }
  });
}

app.whenReady().then(async () => {
  registerAppProtocol();

  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    if (
      permission === 'media' ||
      permission === 'clipboard-read' ||
      permission === 'clipboard-sanitized-write'
    ) {
      return isTrustedRendererUrl(requestingOrigin);
    }
    return false;
  });

  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    if (permission === 'media') {
      callback(isTrustedRendererUrl(wc.getURL()));
      return;
    }
    callback(false);
  });

  const agentStatusStore = new AgentStatusStore();
  agentHookServer = new AgentHookServer(agentStatusStore);
  try {
    agentHookServer.setPaneKeyFile(join(app.getPath('userData'), 'orchestration-pane.key'));
  } catch (error) {
    console.warn('[orchestration] could not retain pane identities across restarts:', error);
  }
  agentHookServer.setEndpointFile(join(app.getPath('userData'), 'agent-hook-endpoint.json'));
  let defaultMcpServerSourcePath: string | undefined;
  try {
    const {
      createOrchestrationBinShim,
      resolveDefaultOrchestrationMcpServerPath,
    } = await import('./orchestration/orchestration-bin-shim.js');
    defaultMcpServerSourcePath = resolveDefaultOrchestrationMcpServerPath();
    const binShim = createOrchestrationBinShim({
      binDir: join(app.getPath('userData'), 'orchestration-bin'),
    });
    agentHookServer.setOrchestrationBinShim(binShim);
  } catch (error) {
    console.warn('[orchestration] failed to initialize CLI bin shim:', error);
  }

  const mcpInstaller = new AgentMcpInstaller(
    defaultMcpServerSourcePath ? { serverSourcePath: defaultMcpServerSourcePath } : undefined,
  );
  let claudeMcpConfigPath: string | undefined;
  try {
    mcpInstaller.refreshServerIfInstalled();
    claudeMcpConfigPath = mcpInstaller.ensureClaudeMcpConfigFile();
  } catch (error) {
    console.warn('[agent-mcp] failed to prepare MCP launch config:', error);
  }
  const resolveActiveMcpServerPath = (): string | undefined => {
    if (existsSync(mcpInstaller.serverPath)) return mcpInstaller.serverPath;
    if (defaultMcpServerSourcePath && existsSync(defaultMcpServerSourcePath)) {
      return defaultMcpServerSourcePath;
    }
    return existsSync(mcpInstaller.sourcePath) ? mcpInstaller.sourcePath : undefined;
  };

  try {
    await agentHookServer.start();
  } catch (error) {
    console.warn('[agent-hooks] loopback server failed to start:', error);
  }

  const ipcCtx: IpcContext = {
    liveWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
    getCurrentCwd: () => currentCwd,
    daemon: {
      dataDir: join(app.getPath('userData'), 'terminal-daemon'),
      runtimePath: process.execPath,
    },
    userDataDir: () => app.getPath('userData'),
    agentStatusStore,
    agentHookEnv: (ptyId) => agentHookServer?.envForPane(ptyId) ?? { AHA_TERMINAL_ID: ptyId },
    mcpLaunchArgsForCli: (cliId) => {
      const serverPath = resolveActiveMcpServerPath();
      if (!serverPath) return [];
      if (cliId === 'claude') {
        try {
          claudeMcpConfigPath = mcpInstaller.ensureClaudeMcpConfigFile();
        } catch {
          /* fall back to previously written config if present */
        }
        return claudeMcpConfigPath && existsSync(claudeMcpConfigPath)
          ? resolveMcpLaunchArgs(cliId, { claudeMcpConfigPath })
          : [];
      }
      if (cliId === 'codex') {
        return resolveMcpLaunchArgs(cliId, { mcpServerPath: serverPath });
      }
      return [];
    },
  };

  const shellPtyCtrl = registerShellPtyIpc(ipcCtx);
  disposeAgentIpc = registerAgentIpc(ipcCtx, {
    store: agentStatusStore,
    hookServer: agentHookServer,
    sendInput: shellPtyCtrl.sendInput,
  }).dispose;

  const { OrchestrationStore } = await import('./orchestration/orchestration-store.js');
  const { OrchestrationService } = await import('./orchestration/orchestration-service.js');
  const { ACTIVE_DISPATCH_STATUSES } = await import(
    './orchestration/orchestration-lifecycle-graph.js'
  );
  const { buildAgentRoster, selectAgentForTask } = await import(
    './orchestration/agent-roster.js'
  );
  const { dispatchOrchestrationHttpAction } = await import(
    './orchestration/orchestration-http-router.js'
  );
  const { dispatchCompanionHttpAction } = await import(
    './orchestration/companion-cli-router.js'
  );
  const { syncBundledOrchestrationSkills } = await import(
    './orchestration/orchestration-skill-sync.js'
  );
  const { registerOrchestrationIpc } = await import('./ipc/orchestration.js');

  let installedSkillDirs: { provider: string; skillDir: string }[] = [];
  try {
    const skillSync = syncBundledOrchestrationSkills();
    installedSkillDirs = skillSync.installedSkillDirs;
    if (skillSync.failedTargets.length) console.warn('[orchestration] skill sync failed for:', skillSync.failedTargets);
    if (skillSync.updatesAvailable.length > 0) {
      console.info('[orchestration] kept edited skill files that have a newer bundled version:', skillSync.updatesAvailable);
    }
  } catch (error) {
    console.warn('[orchestration] failed to sync bundled orchestration skills:', error);
  }
  // Points each Coordinator at the playbooks its own CLI loads, falling back to the shared skill root.
  const playbookDirFor = (provider?: string): string | undefined => {
    const dir = installedSkillDirs.find((entry) => entry.provider === provider)?.skillDir
      ?? installedSkillDirs.find((entry) => entry.provider === 'shared')?.skillDir;
    return dir ? join(dir, 'playbooks') : undefined;
  };

  const resolveFallbackCwd = (): string | undefined =>
    currentCwd ?? shellPtyCtrl.tracker.listTerminals()[0]?.cwd;

  const hookInstaller = new AgentHookInstaller();
  const mcpCliIdSet = new Set<string>(AGENT_MCP_CLI_IDS);
  const { coordinatorApprovedMcpTools, enabledCodexPilot, launchCodexPilot, workerApprovedMcpTools } =
    await import('./orchestration/codex-app-server-pilot.js');
  const { DriverRegistry, nativeDriverEntries, launchHeadlessWorkerDriver, headlessWorkerCommand } =
    await import('./agent-drivers/driver-registry.js');
  const { resolveAgentCommand } = await import('./agent-drivers/agent-process.js');
  const { resolveBinaryFromPath } = await import('./bin-resolve.js');
  // The Aha MCP server over stdio for one caller's credentials, the way the Codex pilot starts it.
  const ahaMcpServer = (env: Record<string, string>) => {
    const serverPath = resolveActiveMcpServerPath();
    const node = resolveBinaryFromPath('node');
    if (!serverPath || !node) throw new Error('Aha MCP Server is unavailable');
    return { command: node, args: [serverPath], env };
  };
  const orchestrationStore = OrchestrationStore.forUserDataDir(() => app.getPath('userData'));
  let cachedCodexModels = (): string[] => [];
  const orchestrationService = new OrchestrationService({
    store: orchestrationStore,
    agentStatusStore,
    writePty: shellPtyCtrl.sendInput,
    spawnWorkerPty: async ({ cliId, cwd, extraArgs }) => {
      if (!cliId || !isOrchestrationCliId(cliId)) {
        throw new Error(`Worker CLI must be an agent CLI: ${cliId ?? '(none)'}`);
      }
      // The dispatch prompt is typed as soon as this resolves; let the agent UI start first.
      return shellPtyCtrl.createPty({
        cliId,
        cwd,
        extraArgs,
        appearance: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
        waitForReady: { quietMs: 1_500, maxMs: 20_000 },
      });
    },
    codexPilot: {
      enabled: () => enabledCodexPilot(
        process.platform,
        normalizeOrchestrationSettings(getSettings().orchestration).codexAppServerPilot ?? false,
        process.env.AHA_CODEX_APP_SERVER_PILOT,
      ),
      launch: (workerId, cwd, events, options) => {
        const mcpServerPath = resolveActiveMcpServerPath();
        if (!agentHookServer || !mcpServerPath) throw new Error('Aha MCP Server is unavailable');
        return launchCodexPilot({
          cwd, events,
          mcp: {
            serverPath: mcpServerPath, env: agentHookServer.envForWorker(workerId),
            approvedTools: workerApprovedMcpTools(options),
          },
        });
      },
    },
    headlessWorkers: {
      available: (cliId) => resolveAgentCommand(headlessWorkerCommand(cliId)) !== null,
      launch: (cliId, workerId, cwd, events, { policy, allowSubWorkers, resumeSessionId }) => {
        if (!agentHookServer) throw new Error('Aha MCP Server is unavailable');
        return launchHeadlessWorkerDriver(cliId, cwd, events, {
          policy, allowSubWorkers, mcp: ahaMcpServer(agentHookServer.envForWorker(workerId)),
          ...(resumeSessionId ? { resumeSessionId } : {}),
        });
      },
    },
    closeWorkerPty: (ptyId) => shellPtyCtrl.closePty(ptyId),
    isPtyAlive: shellPtyCtrl.isPtyAlive,
    isAgentCliId: isOrchestrationCliId,
    terminalTracker: shellPtyCtrl.tracker,
    getDefaultCwd: resolveFallbackCwd,
    getReviewPolicy: () => normalizeOrchestrationSettings(getSettings().orchestration).reviewPolicy,
    getAutoPublish: () => normalizeOrchestrationSettings(getSettings().orchestration).autoPublish === true,
    getVerificationConfig: (repoRootPath) =>
      normalizeOrchestrationSettings(getSettings().orchestration).verification?.[verificationRepoKey(repoRootPath)] ?? null,
    confirmPublication: async (details, signal) => {
      const parent = ipcCtx.liveWindow();
      if (!parent || parent.isDestroyed() || signal?.aborted) return false;
      const result = await dialog.showMessageBox(parent, {
        type: 'question', title: '确认合入主工作区', message: '允许此次 Git 合入？',
        detail: [
          'Run：' + details.runId, details.dispatchId && '派发：' + details.dispatchId,
          '模式：' + details.mode, '源快照：' + details.sourceOid,
          '目标分支：' + details.targetRef, '当前 HEAD：' + details.targetHead,
        ].filter(Boolean).join('\n'),
        buttons: ['取消', '确认合入'], defaultId: 0, cancelId: 0, signal,
      });
      return !signal?.aborted && result.response === 1;
    },
    getPermissionPolicy: () =>
      normalizePermissionPolicy(normalizeOrchestrationSettings(getSettings().orchestration).permissionPolicy),
    getConfirmMode: () =>
      normalizeOrchestrationSettings(getSettings().orchestration).confirmBeforeDispatch,
    getDefaultWorktree: () =>
      normalizeOrchestrationSettings(getSettings().orchestration).defaultWorktree,
    getPeerMessagingMode: () =>
      normalizeOrchestrationSettings(getSettings().orchestration).peerMessagingMode,
    stallWatchdogIntervalMs: 10_000,
    headlessWorkerDormancyMs: 5 * 60_000,
    headlessWorkerDormancySweepMs: 30_000,
    stallThresholdMs: 25_000,
    isMcpEnabledForCli: (cliId) => {
      if (!mcpCliIdSet.has(cliId)) return false;
      try {
        const state = mcpInstaller.status(cliId as AgentMcpCliId).state;
        return state === 'launch-managed' || state === 'installed';
      } catch {
        return false;
      }
    },
    listCodingAgents: (opts) => {
      const settings = normalizeOrchestrationSettings(getSettings().orchestration);
      let hookStatuses: ReturnType<AgentHookInstaller['listStatus']> = [];
      try {
        hookStatuses = hookInstaller.listStatus();
      } catch {
        /* ignore unreadable hook config */
      }
      let mcpStatuses: ReturnType<AgentMcpInstaller['listStatus']> = [];
      try {
        mcpStatuses = mcpInstaller.listStatus();
      } catch {
        /* ignore unreadable MCP config */
      }

      const idlePanes: Array<{ ptyId: string; cliId: string; cwd: string | null }> = [];
      if (opts?.includeIdlePanes !== false) {
        const busyPanes = new Set<string>();
        for (const dispatch of orchestrationStore.listDispatches()) {
          if (!ACTIVE_DISPATCH_STATUSES.has(dispatch.status)) continue;
          if (dispatch.assigneePaneId) busyPanes.add(dispatch.assigneePaneId);
          if (dispatch.assigneeHandle) busyPanes.add(dispatch.assigneeHandle);
        }
        for (const pane of agentStatusStore.list()) {
          if (opts?.callerPaneId && pane.ptyId === opts.callerPaneId) continue;
          if (!shellPtyCtrl.isPtyAlive(pane.ptyId)) continue;
          if (!pane.agentId || !isOrchestrationCliId(pane.agentId)) continue;
          if (pane.state !== 'idle' && pane.state !== 'done') continue;
          if (busyPanes.has(pane.ptyId)) continue;
          const boundRun = orchestrationStore.getCurrentRunForConsumer(pane.ptyId);
          if (boundRun && boundRun.coordinatorPaneId === pane.ptyId) continue;
          idlePanes.push({
            ptyId: pane.ptyId,
            cliId: pane.agentId,
            cwd: shellPtyCtrl.tracker.getTerminal(pane.ptyId)?.cwd ?? null,
          });
        }
      }

      return buildAgentRoster({
        cliDefaults: localWorkerDefaults(),
        codexModels: cachedCodexModels(),
        settings,
        hookStatuses,
        mcpStatuses,
        idlePanes,
      });
    },
    selectAgentForTask: (opts) => selectAgentForTask(opts),
    turnStartObserveTimeoutMs: 2_000,
    startConfirmationTimeoutMs: 60_000,
    heartbeatTimeoutMs: 300_000,
    staleWarningTimeoutMs: 900_000,
    staleSweepIntervalMs: 15_000,
  });
  ipcCtx.orchestrationService = orchestrationService;
  agentHookServer.setOrchestrationHandler((action, payload, context) =>
    dispatchOrchestrationHttpAction(orchestrationService, action, payload, context)
  );
  agentHookServer.setPermissionHookInterceptor((req) =>
    orchestrationService.handlePermissionHookRequest(req)
  );
  agentHookServer.setPostToolInterceptor((req) => {
    if (!supportsPostToolContextInjection(req.provider, req.eventName)) {
      return null;
    }
    const text = orchestrationService.consumeMidTurnBoardInjections(req.ptyId);
    if (!text) return null;
    const hookStdout = formatPostToolContextHookStdout(req.provider, req.eventName, text);
    return hookStdout ? { hookStdout } : null;
  });
  agentHookServer.setUserPromptInterceptor((req) => {
    orchestrationService.recordUserPromptTurn(req.ptyId, 'hook');
    if (!orchestrationService.isPaneOrchestrationMode(req.ptyId)) {
      return null;
    }
    const mcpCtx = orchestrationService.getMcpContextForPane(req.ptyId);
    if (mcpCtx.role === 'worker' && !mcpCtx.canDelegate) {
      return null;
    }
    const hookStdout = formatAdditionalContextHookStdout(
      req.provider,
      req.eventName,
      coordinatorInstructions({ ...mcpCtx, playbookDir: playbookDirFor(req.provider) }),
    );
    return hookStdout ? { hookStdout } : null;
  });
  agentHookServer.setCompanionHandler((namespace, action, payload, context) =>
    dispatchCompanionHttpAction(
      {
        terminalTracker: shellPtyCtrl.tracker,
        agentStatusStore,
        writePty: shellPtyCtrl.sendInput,
        createPty: (opts) => shellPtyCtrl.createPty({
          ...opts,
          appearance: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
        }),
        closePty: shellPtyCtrl.closePty,
        getDefaultCwd: resolveFallbackCwd,
        orchestrationService: () => orchestrationService,
        onWorktreeTerminalSpawned: (ev) => {
          ipcCtx.liveWindow()?.webContents.send('orchestration:pane-spawned', {
            ptyId: ev.ptyId,
            runId: '',
            taskId: ev.branch ?? 'worktree',
            cwd: ev.cwd,
            worktreePath: ev.cwd,
            branch: ev.branch,
            cliId: ev.cliId,
          });
        },
      },
      namespace,
      action,
      payload,
      context
    )
  );
  const orchestrationIpc = registerOrchestrationIpc(ipcCtx);

  // Swarm 2.0 (docs/swarm-v2-architecture.md): its own state file, HTTP endpoint and MCP server,
  // parallel to the v1 OrchestrationService above and never routed through it.
  const { SwarmStore } = await import('./swarm/swarm-store.js');
  const { SwarmService } = await import('./swarm/swarm-service.js');
  const { SwarmHttpServer } = await import('./swarm/swarm-http.js');
  const { createSwarmDriverLauncher } = await import('./swarm/swarm-drivers.js');
  const { SWARM_TOOL_NAMES } = await import('./swarm/swarm-permissions.js');
  const { SwarmCoordinatorBridge, buildSwarmCoordinatorInstructions, buildSwarmLobbyInstructions } = await import('./swarm/swarm-coordinator.js');
  const swarmSettings = () => normalizeOrchestrationSettings(getSettings().orchestration);
  // Late-bound: the main conversations live in AgentSessionManager, created further down.
  let swarmSessionHost: {
    turn: (sessionId: string) => { origin: 'person' | 'system'; startedAt: number; prompt: string } | null;
    start: (sessionId: string, input: { mode: 'swarm' | 'teamwork'; objective: string; title?: string }) => Promise<{ swarmId: string }>;
  } | null = null;
  const { registerSwarmIpc } = await import('./ipc/swarm.js');
  // External node cannot read inside app.asar, so the stateless MCP server runs from userData.
  const swarmMcpServerPath = (() => {
    const source = join(__dirname, 'swarm', 'swarm-mcp-server.cjs');
    try {
      const target = join(app.getPath('userData'), 'swarm', 'swarm-mcp-server.cjs');
      const text = readFileSync(source, 'utf8');
      if (!existsSync(target) || readFileSync(target, 'utf8') !== text) {
        mkdirSync(join(app.getPath('userData'), 'swarm'), { recursive: true });
        writeFileSync(target, text, 'utf8');
      }
      return target;
    } catch (error) {
      console.warn('[swarm] failed to stage the Swarm MCP server:', error);
      return source;
    }
  })();
  const SWARM_CLIS = ['codex', 'claude', 'antigravity', 'grok'] as const;
  let swarmCliCache: { at: number; clis: string[] } | null = null;
  const swarmAvailableClis = (): string[] => {
    if (swarmCliCache && Date.now() - swarmCliCache.at < 30_000) return swarmCliCache.clis;
    const clis = SWARM_CLIS.filter((cli) => resolveAgentCommand(cli === 'codex' ? 'codex' : headlessWorkerCommand(cli)) !== null);
    swarmCliCache = { at: Date.now(), clis };
    return clis;
  };
  const swarmChangeListeners = new Set<(swarmId: string, reason: string) => void>();
  const swarmTimelineListeners = new Set<(change: import('./orchestration/worker-timeline.js').WorkerTimelineChange) => void>();
  let swarmBridge: InstanceType<typeof SwarmCoordinatorBridge> | null = null;
  const swarmStore = new SwarmStore(() => join(app.getPath('userData'), 'swarm-state.json'));
  let swarmHttp: InstanceType<typeof SwarmHttpServer>;
  const swarmService = new SwarmService({
    store: swarmStore,
    launchDriver: createSwarmDriverLauncher({ mcpServerPath: swarmMcpServerPath, nodePath: resolveBinaryFromPath('node') ?? 'node' }),
    endpointUrl: () => swarmHttp.url,
    getVerificationConfig: (repoRootPath) =>
      normalizeOrchestrationSettings(getSettings().orchestration).verification?.[verificationRepoKey(repoRootPath)] ?? null,
    availableClis: swarmAvailableClis,
    autoPublish: () => normalizeOrchestrationSettings(getSettings().orchestration).autoPublish === true,
    onChanged: (swarmId, reason) => {
      swarmBridge?.notify(swarmId);
      for (const listener of swarmChangeListeners) listener(swarmId, reason);
    },
    onMemberTimeline: (change) => {
      for (const listener of swarmTimelineListeners) listener(change);
    },
    coordinatorTurn: (sessionId) => swarmSessionHost?.turn(sessionId) ?? null,
    startFromLobby: (sessionId, input) => {
      if (!swarmSessionHost) throw new Error('Swarm 当前不可用');
      return swarmSessionHost.start(sessionId, input);
    },
    autoCleanup: () => swarmSettings().swarmAutoCleanup !== false,
  });
  swarmHttp = new SwarmHttpServer(swarmService);
  let swarmEndpointReady = false;
  try {
    await swarmHttp.listen();
    await swarmService.start();
    swarmEndpointReady = true;
  } catch (error) {
    console.warn('[swarm] failed to start the Swarm endpoint:', error);
  }
  // One token per main conversation: lobby until a Swarm binds it, then that Swarm's coordinator.
  const swarmCoordinatorMcp = (sessionId: string) => {
    const node = resolveBinaryFromPath('node');
    if (!node) throw new Error('Swarm MCP Server needs node on PATH');
    const credentials = swarmService.sessionCredentials(sessionId);
    return {
      serverPath: swarmMcpServerPath, command: node, args: [swarmMcpServerPath],
      env: { AHA_SWARM_URL: credentials.url, AHA_SWARM_TOKEN: credentials.token },
      requiredTool: 'start_swarm', approvedTools: ['start_swarm', ...SWARM_TOOL_NAMES], secrets: [credentials.token],
    };
  };
  const swarmIdleSweep = setInterval(() => {
    void swarmService.stopIdleMembers(15 * 60_000).catch((error) => console.warn('[swarm] idle sweep failed:', error));
  }, 60_000);
  swarmIdleSweep.unref?.();
  const { AgentSessionManager } = await import('./orchestration/agent-session-manager.js');
  const { registerAgentSessionsIpc } = await import('./ipc/agent-sessions.js');
  const { driverCapabilities } = await import('./agent-drivers/driver-capabilities.js');
  // Codex keeps its own app-server pilot (catalog, history, orchestration); the rest are ACP or Pi.
  const driverRegistry = new DriverRegistry([
    {
      id: 'codex', label: 'Codex', command: 'codex', capabilities: driverCapabilities('codex'),
      launch: (sessionId, cwd, events, { orchestration, policy, swarmId, swarmLobby }) => {
        if (swarmId || swarmLobby) {
          const { serverPath, env, requiredTool, approvedTools, secrets } = swarmCoordinatorMcp(sessionId);
          return launchCodexPilot({ cwd, events, mcp: { serverPath, env, requiredTool, approvedTools, secrets } });
        }
        if (!orchestration) return launchCodexPilot({ cwd, events });
        const mcpServerPath = resolveActiveMcpServerPath();
        if (!agentHookServer || !mcpServerPath) throw new Error('Aha MCP Server is unavailable');
        return launchCodexPilot({
          cwd, events,
          mcp: {
            serverPath: mcpServerPath, env: agentHookServer.envForSession(sessionId),
            requiredTool: 'delegate_task', approvedTools: coordinatorApprovedMcpTools(policy),
          },
        });
      },
    },
    ...nativeDriverEntries({
      coordinatorMcp: (sessionId, options) => {
        if (options?.swarmId || options?.swarmLobby) {
          const { command, args, env, requiredTool, approvedTools, secrets } = swarmCoordinatorMcp(sessionId);
          return { command, args, env, requiredTool, approvedTools, secrets };
        }
        if (!agentHookServer) throw new Error('Aha MCP Server is unavailable');
        return ahaMcpServer(agentHookServer.envForSession(sessionId));
      },
    }),
  ]);
  const agentSessions = new AgentSessionManager({
    launch: (sessionId, cwd, events, options) => driverRegistry.launch(sessionId, cwd, events, options),
    coordinatorInstructions: (sessionId, { policy, provider }) =>
      coordinatorInstructions({
        ...orchestrationService.getMcpContextForPane(sessionId),
        playbookDir: playbookDirFor(provider),
        session: { policy },
      }),
    onCoordinatorEnded: (sessionId) => orchestrationService.endSessionCoordinator(sessionId),
    onUserTurn: (sessionId) => orchestrationService.recordUserPromptTurn(sessionId, 'session'),
    onCoordinatorIdle: (sessionId) => orchestrationService.sessionCoordinatorIdle(sessionId),
    swarmInstructions: (_sessionId, swarmId) =>
      buildSwarmCoordinatorInstructions(swarmService.requireSession(swarmId), swarmAvailableClis()),
    onSwarmCoordinatorIdle: (sessionId) => swarmBridge?.sessionIdle(sessionId),
    // Only mount lobby MCP when the local Swarm endpoint and node are actually available, so a
    // failed Swarm startup never breaks plain conversations.
    swarmLobby: () => swarmEndpointReady && Boolean(resolveBinaryFromPath('node')) && swarmSettings().swarmAutoTeam !== false,
    swarmLobbyInstructions: () => buildSwarmLobbyInstructions(swarmAvailableClis()),
    storageFile: () => join(app.getPath('userData'), 'agent-sessions.json'),
  });
  orchestrationService.setSessionCoordinators({
    get: (id) => agentSessions.coordinatorState(id),
    wake: (id, prompt) => agentSessions.wake(id, prompt),
    requestApproval: (id, request, signal) => agentSessions.requestCoordinatorApproval(id, request, signal),
  });
  swarmBridge = new SwarmCoordinatorBridge({
    service: swarmService,
    isIdle: (sessionId) => agentSessions.swarmCoordinatorIdle(sessionId),
    wake: (sessionId, prompt) => agentSessions.wakeSwarm(sessionId, prompt),
  });
  /** Creates a Swarm for a main conversation and binds the conversation as its coordinator. */
  const createBoundSwarm = async (sessionId: string, input: { mode: 'swarm' | 'teamwork'; objective: string; title?: string }, opts: { midTurn: boolean }) => {
    const info = agentSessions.list().find((entry) => entry.id === sessionId);
    if (!info) throw new Error('会话不存在');
    if (!info.capabilities.orchestration) throw new Error('当前会话驱动不支持作为 Swarm 协调者');
    if (!opts.midTurn && (info.status === 'running' || info.status === 'starting')) throw new Error('请等本轮结束后再启动 Swarm');
    const firstLine = input.objective.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? input.objective;
    const swarm = await swarmService.createSwarm({
      title: (input.title ?? firstLine).slice(0, 60), objective: input.objective, repoPath: info.cwd, mode: input.mode, coordinatorSessionId: sessionId,
      memberCeiling: { policy: info.policy, network: info.network },
    });
    // A conversation coordinates one Swarm at a time; its earlier Swarm keeps running unbound.
    for (const other of swarmService.store.listSessions()) {
      if (other.id !== swarm.id && other.coordinatorSessionId === sessionId) swarmService.bindCoordinatorSession(other.id, null);
    }
    // Mid-turn (start_swarm from a lobby) the process already has the tools; only the binding changes.
    const bound = await agentSessions.setSwarm(sessionId, swarm.id);
    if (!bound.ok) {
      swarmService.bindCoordinatorSession(swarm.id, null);
      throw new Error(bound.error);
    }
    return swarm;
  };
  swarmSessionHost = {
    turn: (sessionId) => agentSessions.activeTurnOrigin(sessionId),
    start: async (sessionId, input) => ({ swarmId: (await createBoundSwarm(sessionId, input, { midTurn: true })).id }),
  };
  const swarmIpc = registerSwarmIpc(ipcCtx, {
    service: swarmService,
    start: async ({ sessionId, mode, objective }) => {
      const swarm = await createBoundSwarm(sessionId, { mode, objective }, { midTurn: false });
      const delivery = await agentSessions.send(sessionId, { text: `/${mode} ${objective}` });
      if (delivery.status === 'not_accepted') throw new Error(`Swarm 已创建，但协调者没有收到启动消息：${delivery.reason}`);
      return { swarmId: swarm.id };
    },
    unbind: async (sessionId) => {
      const bound = await agentSessions.setSwarm(sessionId, null);
      if (!bound.ok) throw new Error(bound.error);
      for (const other of swarmService.store.listSessions()) {
        if (other.coordinatorSessionId === sessionId) swarmService.bindCoordinatorSession(other.id, null);
      }
    },
    onMemberTimeline: (listener) => {
      swarmTimelineListeners.add(listener);
      return () => swarmTimelineListeners.delete(listener);
    },
    onChanged: (listener) => {
      swarmChangeListeners.add(listener);
      return () => swarmChangeListeners.delete(listener);
    },
  });
  // Members follow the coordinator conversation's tier: switching it to 自动 frees them too.
  const offSwarmCeiling = agentSessions.onSessionsChanged((sessions) => {
    for (const info of sessions) {
      if (!info.swarmId || !swarmService.store.getSession(info.swarmId)) continue;
      swarmService.setMemberCeiling(info.swarmId, { policy: info.policy, network: info.network });
    }
  });
  const { CodexCatalog } = await import('./orchestration/codex-catalog.js');
  const noSessionEvents = {
    onTurnStarted: () => {}, onTurnCompleted: () => {}, onExit: () => {},
    onRequest: async () => ({ decision: 'decline' as const }),
  };
  // A separate app-server without a conversation, so catalogs never touch a session's thread.
  const codexCatalog = new CodexCatalog(() => launchCodexPilot({ cwd: app.getPath('home'), events: noSessionEvents }));
  cachedCodexModels = () => codexCatalog.cachedModelIds();
  const { inspectCodexRuntime, resolveRuntimeCwd } = await import('./orchestration/codex-runtime-diagnostics.js');
  const agentSessionsIpc = registerAgentSessionsIpc(ipcCtx, agentSessions, {
    catalog: codexCatalog,
    drivers: driverRegistry,
    runtimeCwd: () => resolveRuntimeCwd(getDefaultWorkspaceStateStore(() => app.getPath('userData')), app.getPath('home')),
    inspectRuntime: async (cwd, probe) => {
      return inspectCodexRuntime(cwd, probe, () => launchCodexPilot({ cwd, events: noSessionEvents, diagnostics: true }));
    },
    revealRuntimeConfig: () => {
      const file = join(process.env.CODEX_HOME || join(app.getPath('home'), '.codex'), 'config.toml');
      shell.showItemInFolder(file);
    },
    attachmentsDir: () => join(app.getPath('userData'), 'agent-session-attachments'),
    terminal: {
      // Main opens the pane with the resume arguments it built, so the renderer never supplies argv.
      open: ({ cliId, args, cwd }) => shellPtyCtrl.createPty({
        terminalId: `handoff-${randomUUID().replace(/-/g, '').slice(0, 12)}`, cliId, cwd, extraArgs: args,
        appearance: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
      }),
      isAlive: shellPtyCtrl.isPtyAlive,
    },
  });
  const offPtyExit = shellPtyCtrl.onPtyExit((ptyId) => {
    orchestrationService.markPtyExited(ptyId);
  });
  stopCodexWorkersOnQuit = () => {
    // Always disposed so the final state is saved; sessions resume on the next launch.
    const sessions = agentSessions.dispose();
    const workers = orchestrationService.hasCodexWorkers()
      ? orchestrationService.stopCodexWorkers().then(() => orchestrationService.waitForPendingWrites())
      : null;
    clearInterval(swarmIdleSweep);
    swarmBridge?.dispose();
    const swarm = swarmService.dispose().then(() => swarmHttp.close()).then(() => swarmStore.flushDurable()).catch((error) => {
      console.warn('[swarm] shutdown did not complete:', error);
    });
    return Promise.all([sessions, workers, swarm, codexCatalog.dispose()]).then(() => undefined);
  };
  disposeOrchestration = () => {
    offPtyExit();
    agentSessionsIpc.dispose();
    offSwarmCeiling();
    swarmIpc.dispose();
    orchestrationIpc.dispose();
    orchestrationService.dispose();
  };
  disposeAgentHooks = registerAgentHooksIpc().dispose;
  disposeAgentMcp = registerAgentMcpIpc(mcpInstaller).dispose;
  registerGitIpc(ipcCtx);
  registerWorkspaceFsIpc(ipcCtx);
  registerDialogIpc(ipcCtx);
  registerAsrIpc();
  registerSettingsIpc();
  registerSettingsWindowIpc();
  registerDesktopIpc();

  const broadcastDisplayChanged = () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('display:changed');
      }
    }
  };
  screen.on('display-metrics-changed', broadcastDisplayChanged);
  screen.on('display-added', broadcastDisplayChanged);
  screen.on('display-removed', broadcastDisplayChanged);

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', (event) => {
  if (waitingForCodexShutdown) {
    event.preventDefault();
    return;
  }
  const close = stopCodexWorkersOnQuit?.();
  stopCodexWorkersOnQuit = null;
  if (close) {
    event.preventDefault();
    waitingForCodexShutdown = true;
    void close.catch((error) => {
      console.warn('[orchestration] Codex shutdown did not complete:', error);
    }).finally(() => {
      waitingForCodexShutdown = false;
      app.quit();
    });
    return;
  }
  try {
    disposeOrchestration?.();
    disposeOrchestration = null;
  } catch { /* ignore */ }
  try {
    disposeAgentHooks?.();
    disposeAgentHooks = null;
  } catch { /* ignore */ }
  try {
    disposeAgentMcp?.();
    disposeAgentMcp = null;
  } catch { /* ignore */ }
  try {
    disposeAgentIpc?.();
    disposeAgentIpc = null;
  } catch { /* ignore */ }
  try {
    void agentHookServer?.stop();
    agentHookServer = null;
  } catch { /* ignore */ }
  try {
    getPtyHost().killAll();
  } catch { /* ignore */ }
  try {
    getDefaultWorkspaceStateStore(() => app.getPath('userData')).flushSync();
  } catch (error) {
    console.error('[workspace-state] flush on quit failed:', error);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
