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
import { onOrchestrationSettingsChanged, registerSettingsIpc } from './ipc/settings.js';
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

  // Workstreams platform (docs/workstreams-plan-a-architecture.md, W2a): its own `<userData>/workstreams/`
  // store, loopback endpoint and stateless MCP server. `workstreamsEnabled: false` keeps plain S2.
  const workstreamsEnabled = swarmSettings().workstreamsEnabled !== false;
  const { WorkstreamStore } = await import('./workstream/workstream-store.js');
  const { WorkstreamService } = await import('./workstream/workstream-service.js');
  const { WorkstreamHttpServer } = await import('./workstream/workstream-http.js');
  const { WORKSTREAM_TOOL_NAMES } = await import('./workstream/workstream-permissions.js');
  const {
    buildWorkstreamOrchestratorInstructions, canServeAsOrchestrator, createWorkstreamDriverLauncher,
  } = await import('./workstream/workstream-agent-runner.js');
  const { registerWorkstreamIpc } = await import('./ipc/workstream.js');
  const { WorkstreamSessionSync } = await import('./workstream/workstream-session-sync.js');
  const { inspectGitRepo } = await import('./git/git-service.js');
  const workstreamMcpServerPath = (() => {
    const source = join(__dirname, 'workstream', 'workstream-mcp-server.cjs');
    if (!workstreamsEnabled) return source;
    try {
      const target = join(app.getPath('userData'), 'workstream', 'workstream-mcp-server.cjs');
      const text = readFileSync(source, 'utf8');
      if (!existsSync(target) || readFileSync(target, 'utf8') !== text) {
        mkdirSync(join(app.getPath('userData'), 'workstream'), { recursive: true });
        writeFileSync(target, text, 'utf8');
      }
      return target;
    } catch (error) {
      console.warn('[workstream] failed to stage the Workstream MCP server:', error);
      return source;
    }
  })();
  // Late-bound: the Orchestrator conversations live in AgentSessionManager, created further down.
  let workstreamSessions: {
    turn: (sessionId: string) => { origin: 'person' | 'system'; startedAt: number; prompt: string } | null;
    wake: (sessionId: string, prompt: string) => Promise<import('./orchestration/agent-session-driver.js').TurnDelivery>;
    busy: (sessionId: string) => boolean;
  } | null = null;
  const workstreamTimelineListeners = new Set<(change: import('./orchestration/worker-timeline.js').WorkerTimelineChange) => void>();
  const workstreamStore = workstreamsEnabled ? WorkstreamStore.forUserDataDir(() => app.getPath('userData')) : null;
  try {
    for (const notice of workstreamStore?.load() ?? []) console.warn('[workstream]', notice);
  } catch (error) {
    console.warn('[workstream] failed to load Workstreams:', error);
  }
  let workstreamHttp: InstanceType<typeof WorkstreamHttpServer> | null = null;
  const workstreamService = workstreamStore ? new WorkstreamService({
    store: workstreamStore,
    endpointUrl: () => workstreamHttp?.url ?? '',
    // Same real AgentSessionManager session id everywhere: turn origin, busy, wakes and idle.
    getActiveTurnOrigin: (sessionId) => workstreamSessions?.turn(sessionId) ?? null,
    isOrchestratorBusy: (_workstreamId, sessionId) => workstreamSessions?.busy(sessionId) ?? true,
    deliverOrchestratorWake: async ({ sessionId, prompt }) => (workstreamSessions
      ? workstreamSessions.wake(sessionId, prompt)
      : { status: 'not_accepted', reason: 'Orchestrator 会话尚未就绪' }),
    launchDriver: createWorkstreamDriverLauncher({ mcpServerPath: workstreamMcpServerPath, nodePath: resolveBinaryFromPath('node') ?? 'node' }),
    availableClis: swarmAvailableClis,
    getVerificationConfig: (repoRootPath) =>
      normalizeOrchestrationSettings(getSettings().orchestration).verification?.[verificationRepoKey(repoRootPath)] ?? null,
    onAgentTimelinePatch: (change) => {
      for (const listener of workstreamTimelineListeners) listener(change);
    },
    dormancySweepMs: 60_000,
  }) : null;
  const defaultOrchestratorCli = () => ['codex', 'claude', ...swarmAvailableClis()]
    .find((cli) => swarmAvailableClis().includes(cli) && canServeAsOrchestrator(cli)) ?? 'codex';
  const workstreamAutonomyDefaults = () => {
    const settings = swarmSettings();
    return { autoTeamForComplexTasks: settings.swarmAutoTeam !== false, autoCleanupAfterPublish: settings.swarmAutoCleanup !== false };
  };
  // swarmAutoTeam / swarmAutoCleanup map onto every Workstream's autonomy (I3: settings UI only).
  const syncWorkstreamAutonomy = () => {
    if (!workstreamStore) return;
    const wanted = workstreamAutonomyDefaults();
    for (const ws of workstreamStore.listWorkstreams()) {
      if (workstreamStore.isWorkstreamReadOnly(ws.id)) continue;
      if (ws.autonomy.autoTeamForComplexTasks === wanted.autoTeamForComplexTasks && ws.autonomy.autoCleanupAfterPublish === wanted.autoCleanupAfterPublish) continue;
      try {
        workstreamStore.updateWorkstream(ws.id, { autonomy: wanted });
      } catch (error) {
        console.warn('[workstream] autonomy sync failed:', error);
      }
    }
  };
  const swarmDownstream = {
    onChanged: (swarmId: string, reason: string) => {
      // A Swarm nested in a Workstream wakes its Orchestrator only through the unified wake queue,
      // so the plain-chat coordinator bridge never gets it (no double wake).
      if (!workstreamService?.bridge.workstreamForSwarm(swarmId)) swarmBridge?.notify(swarmId);
      for (const listener of swarmChangeListeners) listener(swarmId, reason);
    },
    onMemberTimeline: (change: import('./orchestration/worker-timeline.js').WorkerTimelineChange) => {
      for (const listener of swarmTimelineListeners) listener(change);
    },
    coordinatorTurn: (sessionId: string) => swarmSessionHost?.turn(sessionId) ?? null,
  };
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
    ...(workstreamService ? workstreamService.swarmHooks(swarmDownstream) : swarmDownstream),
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
  if (workstreamService && workstreamStore) {
    workstreamService.attachSwarm(swarmService);
    void workstreamService.recover();
    workstreamHttp = new WorkstreamHttpServer(workstreamService);
    try {
      await workstreamHttp.listen();
    } catch (error) {
      console.warn('[workstream] failed to start the Workstream endpoint:', error);
    }
    try {
      // D1: the built-in 「未分类 Workstream」 always exists and hosts quick and migrated conversations.
      if (!workstreamStore.isReadOnly()) workstreamStore.ensureUncategorizedWorkstream({ orchestratorCwd: app.getPath('home'), cliId: defaultOrchestratorCli() });
      syncWorkstreamAutonomy();
    } catch (error) {
      console.warn('[workstream] could not prepare the default Workstream:', error);
    }
  }
  const offWorkstreamSettings = onOrchestrationSettingsChanged(syncWorkstreamAutonomy);
  const workstreamMcp = (sessionId: string, workstreamId: string) => {
    const node = resolveBinaryFromPath('node');
    if (!node || !workstreamService) throw new Error('Workstream MCP Server needs node on PATH');
    const credentials = workstreamService.orchestratorCredentials(workstreamId, sessionId);
    return {
      serverPath: workstreamMcpServerPath, command: node, args: [workstreamMcpServerPath],
      env: { AHA_WS_URL: credentials.url, AHA_WS_TOKEN: credentials.token },
      requiredTool: 'CreateTask', approvedTools: [...WORKSTREAM_TOOL_NAMES], secrets: [credentials.token],
    };
  };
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
      launch: (sessionId, cwd, events, { orchestration, policy, swarmId, swarmLobby, workstreamId }) => {
        if (workstreamId) {
          const { serverPath, env, requiredTool, approvedTools, secrets } = workstreamMcp(sessionId, workstreamId);
          return launchCodexPilot({ cwd, events, mcp: { serverPath, env, requiredTool, approvedTools, secrets } });
        }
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
        if (options?.workstreamId) {
          const { command, args, env, requiredTool, approvedTools, secrets } = workstreamMcp(sessionId, options.workstreamId);
          return { command, args, env, requiredTool, approvedTools, secrets };
        }
        if (options?.swarmId || options?.swarmLobby) {
          const { command, args, env, requiredTool, approvedTools, secrets } = swarmCoordinatorMcp(sessionId);
          return { command, args, env, requiredTool, approvedTools, secrets };
        }
        if (!agentHookServer) throw new Error('Aha MCP Server is unavailable');
        return ahaMcpServer(agentHookServer.envForSession(sessionId));
      },
    }),
  ]);
  /** The Workstream a session orchestrates (only Orchestrator conversations, only while Workstreams are on). */
  const workstreamOfSession = (sessionId: string): string | null => {
    if (!workstreamService) return null;
    const info = agentSessions.list().find((entry) => entry.id === sessionId);
    return info?.sessionRole === 'orchestrator' ? info.workstreamId ?? null : null;
  };
  const workstreamSessionsFile = join(app.getPath('userData'), 'workstreams', 'agent-sessions.json');
  // Once sessions moved into the Workstream file they stay there, so turning Workstreams off keeps them.
  const sessionStorageFile = workstreamsEnabled || existsSync(workstreamSessionsFile)
    ? workstreamSessionsFile
    : join(app.getPath('userData'), 'agent-sessions.json');
  if (sessionStorageFile === workstreamSessionsFile) mkdirSync(join(app.getPath('userData'), 'workstreams'), { recursive: true });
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
    // One idle signal for Swarm coordinators and Workstream Orchestrators, routed by who owns the session.
    onSessionIdle: (sessionId) => {
      const workstreamId = workstreamOfSession(sessionId);
      if (workstreamId && workstreamService) workstreamService.notifySessionIdle(workstreamId);
      else swarmBridge?.sessionIdle(sessionId);
    },
    onPersonTurn: (sessionId, submittedAt) => {
      const workstreamId = workstreamOfSession(sessionId);
      if (!workstreamId || !workstreamService || workstreamService.store.isWorkstreamReadOnly(workstreamId)) return;
      try {
        workstreamService.notePersonMessage(workstreamId, submittedAt);
      } catch (error) {
        console.warn('[workstream] person message bookkeeping failed:', error);
      }
    },
    ...(workstreamService ? {
      workstreamInstructions: (_sessionId: string, workstreamId: string) => {
        const ws = workstreamService.store.getWorkstream(workstreamId);
        if (!ws) return 'This conversation was the Orchestrator of a Workstream that no longer exists. Talk with the person normally.';
        return buildWorkstreamOrchestratorInstructions(ws, { availableClis: swarmAvailableClis(), tasks: workstreamService.tasks.listTasks(ws.id) });
      },
    } : {}),
    // Only mount lobby MCP when the local Swarm endpoint and node are actually available, so a
    // failed Swarm startup never breaks plain conversations.
    swarmLobby: () => swarmEndpointReady && Boolean(resolveBinaryFromPath('node')) && swarmSettings().swarmAutoTeam !== false,
    swarmLobbyInstructions: () => buildSwarmLobbyInstructions(swarmAvailableClis()),
    // D1 / I10: with Workstreams the sessions live in their own file; the pre-Workstream
    // agent-sessions.json is imported read-only once and never written again.
    storageFile: () => sessionStorageFile,
    ...(workstreamsEnabled ? { legacyStorageFile: () => join(app.getPath('userData'), 'agent-sessions.json') } : {}),
    workstreamsEnabled: () => workstreamsEnabled,
    defaultWorkstreamId: () => workstreamStore?.getActiveWorkstreamId() ?? workstreamStore?.getDefaultWorkstreamId() ?? null,
  });
  orchestrationService.setSessionCoordinators({
    get: (id) => agentSessions.coordinatorState(id),
    wake: (id, prompt) => agentSessions.wake(id, prompt),
    requestApproval: (id, request, signal) => agentSessions.requestCoordinatorApproval(id, request, signal),
  });
  workstreamSessions = {
    turn: (sessionId) => agentSessions.activeTurnOrigin(sessionId),
    wake: (sessionId, prompt) => agentSessions.wakeSession(sessionId, prompt),
    busy: (sessionId) => agentSessions.sessionBusy(sessionId),
  };
  const orchestratorSessionFor = (workstreamId: string): string | null =>
    agentSessions.list().find((info) => info.sessionRole === 'orchestrator' && info.workstreamId === workstreamId && info.status !== 'closed')?.id ?? null;
  // Restart: each Orchestrator credential speaks for its real conversation again, and its nested Swarm
  // is rebound only when exactly one is active (old requests never go to whichever came last).
  if (workstreamService) {
    for (const info of agentSessions.list()) {
      if (info.sessionRole !== 'orchestrator' || !info.workstreamId || info.status === 'closed' || !workstreamService.store.getWorkstream(info.workstreamId)) continue;
      // I10: a newer-version (read-only) Workstream gets no recovery side effects.
      if (workstreamService.store.isWorkstreamReadOnly(info.workstreamId)) continue;
      const restored = workstreamService.restoreOrchestratorSession(info.workstreamId, info.id);
      if (restored.candidates.length > 1) console.warn(`[workstream] ${info.workstreamId}: ${restored.candidates.length} active Swarms; none rebound until StartTaskSwarm picks one`);
    }
  }
  /** I10: a session or Swarm owned by a newer-version (read-only) Workstream takes no writes or side effects. */
  const readOnlyRefusal = (workstreamId: string | null | undefined) => {
    if (workstreamId && workstreamService?.store.isWorkstreamReadOnly(workstreamId)) {
      throw new Error('这个会话所属的 Workstream 快照来自更新版本，只能查看，不能发送或启动进程。');
    }
  };
  const assertSessionWritable = (sessionId: string | null) => {
    if (!workstreamService) return;
    if (sessionId === null) {
      readOnlyRefusal(workstreamStore?.getActiveWorkstreamId() ?? workstreamStore?.getDefaultWorkstreamId());
      return;
    }
    readOnlyRefusal(agentSessions.list().find((info) => info.id === sessionId)?.workstreamId);
  };
  let agentSessionsIpcRef: { checkAttachments: (sessionId: string, attachments: readonly import('./orchestration/agent-session-driver.js').AgentTurnAttachment[]) => Promise<void> } | null = null;
  const ensuringOrchestrator = new Map<string, Promise<string>>();
  const ensureOrchestratorSession = (workstreamId: string): Promise<string> => {
    const existing = orchestratorSessionFor(workstreamId);
    if (existing) return Promise.resolve(existing);
    const inFlight = ensuringOrchestrator.get(workstreamId);
    if (inFlight) return inFlight;
    const run = (async () => {
      if (!workstreamService) throw new Error('Workstream 当前不可用');
      const ws = workstreamService.store.getWorkstream(workstreamId);
      if (!ws) throw new Error(`Workstream 不存在：${workstreamId}`);
      workstreamService.store.assertWritable(ws.id);
      const orchestrator = workstreamService.store.getAgent(ws.id, ws.orchestratorAgentId);
      const info = await agentSessions.create({
        cwd: ws.orchestratorCwd, policy: ws.autonomy.memberCeiling.policy, network: ws.autonomy.memberCeiling.network,
        provider: (orchestrator?.cliId ?? 'codex') as import('./orchestration/agent-session-driver.js').AgentProvider,
        title: `${ws.title} · Orchestrator`, workstreamId: ws.id, sessionRole: 'orchestrator',
      });
      workstreamService.restoreOrchestratorSession(ws.id, info.id);
      return info.id;
    })().finally(() => ensuringOrchestrator.delete(workstreamId));
    ensuringOrchestrator.set(workstreamId, run);
    return run;
  };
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
    assertSwarmWritable: (swarmId) => readOnlyRefusal(workstreamService?.bridge.workstreamForSwarm(swarmId)),
    assertSessionWritable: (sessionId) => assertSessionWritable(sessionId),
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
  if (workstreamService) ipcCtx.workstreamService = workstreamService;
  const workstreamIpc = workstreamService ? registerWorkstreamIpc(ipcCtx, {
    service: workstreamService,
    swarm: swarmService,
    orchestratorSessionId: orchestratorSessionFor,
    ensureOrchestratorSession,
    checkAttachments: (sessionId, attachments) => {
      if (!agentSessionsIpcRef) throw new Error('附件校验尚未就绪');
      return agentSessionsIpcRef.checkAttachments(sessionId, attachments);
    },
    sendToOrchestrator: async (sessionId, input) => {
      const res = await agentSessions.enqueue(sessionId, { text: input.text, ...(input.attachments ? { attachments: input.attachments } : {}) });
      if (!res.ok) throw new Error(res.error);
      return { accepted: true, queued: res.queued };
    },
    interruptOrchestrator: (sessionId) => agentSessions.interrupt(sessionId),
    orchestratorTimeline: (sessionId) => agentSessions.getTimeline(sessionId),
    onAgentTimeline: (listener) => {
      workstreamTimelineListeners.add(listener);
      return () => workstreamTimelineListeners.delete(listener);
    },
    resolveRepo: async (path) => {
      const repo = await inspectGitRepo(path);
      return repo.ok && repo.isGitRepo && repo.rootPath ? { rootPath: repo.rootPath, defaultBranch: repo.branch ?? 'main' } : null;
    },
    defaultOrchestratorCli,
    defaultAutonomy: workstreamAutonomyDefaults,
    announceSwarmStart: async ({ sessionId, swarmId, taskId, mode, objective }) => {
      const res = await agentSessions.enqueue(sessionId, {
        hostComposed: true,
        text: `/${mode} ${objective}\n\n（宿主已为 ${taskId} 挂载嵌套 Swarm ${swarmId}；调用 StartTaskSwarm(taskId="${taskId}") 取回协调者指引后开始。）`,
      });
      if (!res.ok) console.warn('[workstream] could not tell the Orchestrator about the new Swarm:', res.error);
    },
  }) : null;
  const workstreamSessionSync = workstreamService ? new WorkstreamSessionSync(workstreamService, (id) => agentSessions.activeTurnOrigin(id)) : null;
  // Members follow the coordinator conversation's tier: switching it to 自动 frees them too.
  const offSwarmCeiling = agentSessions.onSessionsChanged((sessions) => {
    workstreamSessionSync?.onSessionsChanged(sessions);
    for (const info of sessions) {
      // Orchestrator conversations: running state and the sub-agent ceiling (incl. nested Swarms) sync via WorkstreamSessionSync.
      if (workstreamSessionSync && info.sessionRole === 'orchestrator' && info.workstreamId) continue;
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
    assertWritable: assertSessionWritable,
    terminal: {
      // Main opens the pane with the resume arguments it built, so the renderer never supplies argv.
      open: ({ cliId, args, cwd }) => shellPtyCtrl.createPty({
        terminalId: `handoff-${randomUUID().replace(/-/g, '').slice(0, 12)}`, cliId, cwd, extraArgs: args,
        appearance: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
      }),
      isAlive: shellPtyCtrl.isPtyAlive,
    },
  });
  agentSessionsIpcRef = agentSessionsIpc;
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
    // Workstream runtime first (it stops sub-agent processes and revokes tokens), then its endpoint and store.
    const workstream = workstreamService
      ? workstreamService.close()
        .then(() => workstreamHttp?.close())
        .then(() => workstreamStore?.flushDurable())
        .then(() => workstreamStore?.close())
        .catch((error) => console.warn('[workstream] shutdown did not complete:', error))
      : null;
    const swarm = swarmService.dispose().then(() => swarmHttp.close()).then(() => swarmStore.flushDurable()).catch((error) => {
      console.warn('[swarm] shutdown did not complete:', error);
    });
    return Promise.all([sessions, workers, swarm, workstream, codexCatalog.dispose()]).then(() => undefined);
  };
  disposeOrchestration = () => {
    offPtyExit();
    agentSessionsIpc.dispose();
    offSwarmCeiling();
    offWorkstreamSettings();
    workstreamIpc?.dispose();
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
