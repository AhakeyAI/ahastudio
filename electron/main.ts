import { app, BrowserWindow, dialog, Menu, nativeTheme, powerMonitor, protocol, screen, session, shell } from 'electron';
import { WorktreeSetup, installWorktreeSetup } from './git/worktree-setup.js';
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
import { AgentStatusStore } from './agent/agent-status-store.js';
import { registerActivityIpc } from './ipc/activity.js';
import { registerAgentIpc } from './ipc/agent.js';
import { registerAgentHooksIpc } from './ipc/agent-hooks.js';
import { registerAsrIpc } from './ipc/asr.js';
import type { IpcContext } from './ipc/context.js';
import { registerDesktopIpc } from './ipc/desktop.js';
import { registerDialogIpc } from './ipc/dialog.js';
import { notifyGitRefresh, registerGitIpc } from './ipc/git.js';
import { onOrchestrationSettingsChanged, registerSettingsIpc } from './ipc/settings.js';
import { registerSettingsWindowIpc, settingsWindowSenderId } from './ipc/settings-window.js';
import { registerShellPtyIpc } from './ipc/shell-pty.js';
import { registerWorkspaceFsIpc } from './ipc/workspace-fs.js';
import { registerWindowControlsIpc } from './ipc/window-controls.js';
import { mainWindowChromeOptions } from './window-chrome.js';
import { getPtyHost } from './pty-host.js';
import {
  buildRendererSecurityHeaders,
  resolveAppAssetPath,
  themeBackgroundColor,
} from './renderer-security.js';
import {
  getAgentPermissions,
  getSettings,
  normalizeOrchestrationSettings,
} from './store.js';
import { getDefaultWorkspaceStateStore } from './persistence/workspace-state-store.js';
import { resolveDriverPermission, snapshotRunningPermission } from './orchestration/agent-permissions.js';
import { plainConversationAutoTeam } from './orchestration/orchestration-settings.js';
import { normalizeDriverId } from './agent-drivers/driver-capabilities.js';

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
let windowControls: ReturnType<typeof registerWindowControlsIpc> | null = null;
const canvasColor = (dark: boolean) => windowControls?.canvasColor(dark) ?? themeBackgroundColor(dark);
let currentCwd: string | undefined;
let agentHookServer: AgentHookServer | null = null;
let disposeAgentIpc: (() => void) | null = null;
let disposeActivityIpc: (() => void) | null = null;
let disposeAgentHooks: (() => void) | null = null;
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
    title: 'AhaStudio',
    backgroundColor: canvasColor(nativeTheme.shouldUseDarkColors),
    ...mainWindowChromeOptions(process.platform),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  installSecurityGuards(win);
  mainWindow = win;
  windowControls?.attach(win);

  const onThemeUpdated = () => {
    if (!win.isDestroyed()) {
      win.setBackgroundColor(canvasColor(nativeTheme.shouldUseDarkColors));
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
  };

  installWorktreeSetup(new WorktreeSetup(join(app.getPath('userData'), 'worktree-setup'), async (message, detail, action) => {
    const win = ipcCtx.liveWindow();
    if (!win) return false;
    const answer = await dialog.showMessageBox(win, {
      type: 'warning', message, detail, buttons: ['取消', action], defaultId: 0, cancelId: 0,
    });
    return answer.response === 1;
  }));
  const shellPtyCtrl = registerShellPtyIpc(ipcCtx);
  disposeAgentIpc = registerAgentIpc(ipcCtx, {
    store: agentStatusStore,
    hookServer: agentHookServer,
    sendInput: shellPtyCtrl.sendInput,
  }).dispose;
  disposeActivityIpc = registerActivityIpc(ipcCtx).dispose;

  const { launchCodexPilot } = await import('./orchestration/codex-app-server-pilot.js');
  const { DriverRegistry, nativeDriverEntries, headlessWorkerCommand } =
    await import('./agent-drivers/driver-registry.js');
  const { resolveAgentCommand } = await import('./agent-drivers/agent-process.js');
  const { resolveBinaryFromPath } = await import('./bin-resolve.js');
  const { dispatchCompanionHttpAction } = await import(
    './orchestration/companion-cli-router.js'
  );

  const resolveFallbackCwd = (): string | undefined =>
    currentCwd ?? shellPtyCtrl.tracker.listTerminals()[0]?.cwd;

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
        onWorktreeTerminalSpawned: (ev) => {
          ipcCtx.liveWindow()?.webContents.send('terminal:companion-pane-spawned', {
            ptyId: ev.ptyId,
            cwd: ev.cwd,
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
  // Swarm 2.0 (docs/swarm-v2-architecture.md): its own state file, HTTP endpoint and MCP server.
  const { SwarmStore } = await import('./swarm/swarm-store.js');
  const { WorkstreamMeshStore } = await import('./workstream/workstream-mesh-store.js');
  const { SwarmService } = await import('./swarm/swarm-service.js');
  const { swarmControlMount } = await import('./swarm/swarm-http.js');
  const { AgentControlPlaneServer } = await import('./agent-runtime/control-plane.js');
  const { AgentTokenTable } = await import('./agent-runtime/token-table.js');
  const { agentMcpEnv } = await import('./agent-runtime/driver-launcher.js');
  // U2: one loopback control-plane endpoint, one token table and one MCP server for every agent.
  const controlPlane = new AgentControlPlaneServer();
  const agentTokens = new AgentTokenTable();
  const { MEMORY_READ, MEMORY_WRITE_TOOLS, createBrainMcp, withBrainApproval } = await import('./project-brain-mcp.js');
  const { createSwarmDriverLauncher } = await import('./swarm/swarm-drivers.js');
  const { SWARM_TOOL_NAMES } = await import('./swarm/swarm-permissions.js');
  const { SwarmCoordinatorWakes, buildSwarmCoordinatorInstructions, buildSwarmLobbyInstructions } = await import('./swarm/swarm-coordinator.js');
  const { SystemWakeQueue } = await import('./agent-runtime/wake-queue.js');
  // U3: one system-turn wake queue for every coordinating conversation (Orchestrators and Swarm coordinators).
  const systemWakes = new SystemWakeQueue();
  const swarmSettings = () => normalizeOrchestrationSettings(getSettings().orchestration);
  // Late-bound: the main conversations live in AgentSessionManager, created further down.
  let swarmSessionHost: {
    turn: (sessionId: string) => { origin: 'person' | 'system'; startedAt: number; prompt: string } | null;
    start: (sessionId: string, input: { mode: 'swarm' | 'teamwork'; objective: string; title?: string }) => Promise<{ swarmId: string }>;
  } | null = null;
  const { registerSwarmIpc } = await import('./ipc/swarm.js');
  // External node cannot read inside app.asar, so the stateless agent MCP server runs from userData.
  const agentMcpServerPath = (() => {
    const source = join(__dirname, 'agent-runtime', 'agent-mcp-server.cjs');
    try {
      const target = join(app.getPath('userData'), 'agent-runtime', 'agent-mcp-server.cjs');
      const text = readFileSync(source, 'utf8');
      if (!existsSync(target) || readFileSync(target, 'utf8') !== text) {
        mkdirSync(join(app.getPath('userData'), 'agent-runtime'), { recursive: true });
        writeFileSync(target, text, 'utf8');
      }
      return target;
    } catch (error) {
      console.warn('[agent-runtime] failed to stage the agent MCP server:', error);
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
  let swarmWakes: InstanceType<typeof SwarmCoordinatorWakes> | null = null;

  // Workstreams platform (docs/workstreams-plan-a-architecture.md, W2a): its own `<userData>/workstreams/`
  // store, loopback endpoint and stateless MCP server. `workstreamsEnabled: false` keeps plain S2.
  const workstreamsEnabled = swarmSettings().workstreamsEnabled !== false;
  const { WorkstreamStore } = await import('./workstream/workstream-store.js');
  const { WorkstreamService } = await import('./workstream/workstream-service.js');
  const { workstreamControlMount } = await import('./workstream/workstream-http.js');
  const { WORKSTREAM_TOOL_NAMES } = await import('./workstream/workstream-permissions.js');
  const {
    buildWorkstreamOrchestratorInstructions, canServeAsOrchestrator, createWorkstreamDriverLauncher,
  } = await import('./workstream/workstream-agent-runner.js');
  const { registerDisabledWorkstreamIpc, registerWorkstreamIpc } = await import('./ipc/workstream.js');
  const {
    resolveAgentSessionStorageFiles,
    shutdownAgentPlatform,
    WorkstreamSessionSync,
  } = await import('./workstream/workstream-session-sync.js');
  const { inspectGitRepo } = await import('./git/git-service.js');
  // Late-bound: the Orchestrator conversations live in AgentSessionManager, created further down.
  let workstreamSessions: {
    turn: (sessionId: string) => { origin: 'person' | 'system'; startedAt: number; prompt: string } | null;
    wake: (sessionId: string, prompt: string) => Promise<import('./orchestration/agent-session-driver.js').TurnDelivery>;
    busy: (sessionId: string) => boolean;
    maintenance: import('./workstream/workstream-rollover.js').RolloverSessionPort;
  } | null = null;
  const workstreamTimelineListeners = new Set<(change: import('./orchestration/worker-timeline.js').WorkerTimelineChange) => void>();
  const workstreamStore = workstreamsEnabled ? WorkstreamStore.forUserDataDir(() => app.getPath('userData')) : null;
  try {
    for (const notice of workstreamStore?.load() ?? []) console.warn('[workstream]', notice);
  } catch (error) {
    console.warn('[workstream] failed to load Workstreams:', error);
  }
  // Both services are constructed before their shared session resolver. Delivery starts after wiring.
  const brainPrompt: import('./agent-runtime/brain-prompt.js').BrainPromptLoader = request => brain.prompt(request);
  // Auto memory (Orca-style MEMORY.md): written at once by agents and the person, undone from History.
  const memoryEnabled = () => swarmSettings().autoMemoryEnabled !== false;
  const memoryRoot = join(app.getPath('userData'), 'project-brain');
  const [{ AutoMemory, USER_MEMORY_KEY }, { MemoryProjects }, { MemorySessionSync }, { MemoryTurnEnd }] = await Promise.all([
    import('./project-brain/auto-memory.js'), import('./project-brain/memory-projects.js'), import('./project-brain/memory-session-sync.js'),
    import('./project-brain/memory-turn-end.js'),
  ]);
  let memoryTurnSince: (key: string) => number | null = () => null;
  const autoMemory = new AutoMemory(memoryRoot, { secrets: () => agentTokens.redactionSecrets(), turnSince: (key) => memoryTurnSince(key) });
  const memoryProjects = new MemoryProjects(memoryRoot);
  let memoryCwdOf: (target: import('./agent-runtime/brain-prompt.js').BrainTarget) => string = () => { throw new Error('memory_session_unavailable'); };
  const memorySync = new MemorySessionSync(autoMemory, memoryProjects, { enabled: memoryEnabled, cwdOf: (target) => memoryCwdOf(target) });
  let notifyMemoryChanged: (key?: string) => void = () => {};
  const memoryTurnEnd = new MemoryTurnEnd({
    memory: autoMemory,
    keyOf: (sessionId) => memorySync.cachedKey(sessionId),
    versionAtStart: (sessionId, key) => memorySync.versionAtStart(sessionId, key),
    selfChanged: (sessionId, key, change) => memorySync.selfChanged(sessionId, key, change),
    changed: (key) => notifyMemoryChanged(key),
    noted: (sessionId, turnKey, note) => agentSessions.noteMemoryUpdate(sessionId, note, turnKey),
    secrets: () => agentTokens.redactionSecrets(),
  });
  const workstreamService = workstreamStore ? new WorkstreamService({
    brainPrompt,
    store: workstreamStore,
    wakeQueue: systemWakes,
    endpointUrl: () => (controlPlane.listening ? controlPlane.url('workstream') : ''),
    tokens: agentTokens.scope('workstream'),
    // Same real AgentSessionManager session id everywhere: turn origin, busy, wakes and idle.
    getActiveTurnOrigin: (sessionId) => workstreamSessions?.turn(sessionId) ?? null,
    isOrchestratorBusy: (_workstreamId, sessionId) => workstreamSessions?.busy(sessionId) ?? true,
    deliverOrchestratorWake: async ({ sessionId, prompt }) => (workstreamSessions
      ? workstreamSessions.wake(sessionId, prompt)
      : { status: 'not_accepted', reason: 'Orchestrator 会话尚未就绪' }),
    launchDriver: withBrainApproval(createWorkstreamDriverLauncher({ userDataDir: app.getPath('userData'), mcpServerPath: agentMcpServerPath, nodePath: resolveBinaryFromPath('node') ?? 'node' }), { propose: true }),
    availableClis: swarmAvailableClis,
    onAgentTimelinePatch: (change) => {
      for (const listener of workstreamTimelineListeners) listener(change);
    },
    dormancySweepMs: 60_000,
    orchestratorMaintenance: () => workstreamSessions?.maintenance ?? null,
  }) : null;
  const defaultOrchestratorCli = () => ['codex', 'claude', ...swarmAvailableClis()]
    .find((cli) => swarmAvailableClis().includes(cli) && canServeAsOrchestrator(cli)) ?? 'codex';
  const orchestrationToggleDefaults = () => {
    const settings = swarmSettings();
    return { autoTeamForComplexTasks: settings.swarmAutoTeam !== false, autoCleanupAfterPublish: settings.swarmAutoCleanup !== false };
  };
  const workstreamAutonomyDefaults = (cliId?: string) => {
    const driver = normalizeDriverId(cliId ?? defaultOrchestratorCli());
    const resolved = resolveDriverPermission(driver, getAgentPermissions()).state;
    return {
      ...orchestrationToggleDefaults(),
      memberCeiling: snapshotRunningPermission({ permission: resolved, network: false }),
    };
  };
  // swarmAutoTeam / swarmAutoCleanup map onto every Workstream's autonomy (I3: settings UI only).
  const syncWorkstreamAutonomy = () => {
    if (!workstreamStore) return;
    const wanted = orchestrationToggleDefaults();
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
      swarmWakes?.notify(swarmId);
      for (const listener of swarmChangeListeners) listener(swarmId, reason);
    },
    onMemberTimeline: (change: import('./orchestration/worker-timeline.js').WorkerTimelineChange) => {
      for (const listener of swarmTimelineListeners) listener(change);
    },
    coordinatorTurn: (sessionId: string) => swarmSessionHost?.turn(sessionId) ?? null,
  };
  // With Workstreams on, every Swarm belongs to a Workstream: its session is a record in that Workstream,
  // members are its agents and posts its board events (P2). The legacy `<userData>/swarm-state.json` is
  // imported read-only once and never written again; with Workstreams off it stays the only state file.
  const legacySwarmFile = () => join(app.getPath('userData'), 'swarm-state.json');
  try {
    // D1: the built-in 「未分类 Workstream」 always exists and hosts quick and migrated conversations (and their Swarms).
    if (workstreamStore && !workstreamStore.isReadOnly()) workstreamStore.ensureUncategorizedWorkstream({ orchestratorCwd: app.getPath('home'), cliId: defaultOrchestratorCli() });
  } catch (error) {
    console.warn('[workstream] could not prepare the default Workstream:', error);
  }
  let swarmOwnerSessions: ((sessionId: string) => string | null) | null = null;
  const swarmStore: import('./swarm/swarm-store.js').SwarmRepository = workstreamStore
    ? new WorkstreamMeshStore({
      store: workstreamStore,
      ownerFor: (session) => {
        const nested = workstreamStore.listWorkstreams().find((ws) => ws.swarmSessionIds.includes(session.id));
        if (nested) return nested.id;
        const owner = session.coordinatorSessionId ? swarmOwnerSessions?.(session.coordinatorSessionId) : null;
        return owner && workstreamStore.getWorkstream(owner) ? owner : workstreamStore.getDefaultWorkstreamId();
      },
      taskForSwarm: (workstreamId, swarmId) => workstreamService?.tasks.listTasks(workstreamId).find((t) => t.swarmSessionId === swarmId) ?? null,
      legacyFile: legacySwarmFile,
    })
    : new SwarmStore(legacySwarmFile);
  try {
    const notice = swarmStore.load();
    if (notice) console.warn('[swarm]', notice);
  } catch (error) {
    console.warn('[swarm] failed to load Swarm state:', error);
  }
  const swarmService = new SwarmService({
    brainPrompt,
    store: swarmStore,
    launchDriver: withBrainApproval(createSwarmDriverLauncher({ userDataDir: app.getPath('userData'), mcpServerPath: agentMcpServerPath, nodePath: resolveBinaryFromPath('node') ?? 'node' })),
    endpointUrl: () => controlPlane.url('swarm'),
    tokens: agentTokens.scope('swarm'),
    availableClis: swarmAvailableClis,
    ...(workstreamService ? workstreamService.swarmHooks(swarmDownstream) : swarmDownstream),
    startFromLobby: (sessionId, input) => {
      if (!swarmSessionHost) throw new Error('Swarm 当前不可用');
      return swarmSessionHost.start(sessionId, input);
    },
    autoCleanup: () => swarmSettings().swarmAutoCleanup !== false,
  });
  const brainDeps: import('./project-brain-host.js').BrainHostDeps = {
    root: join(app.getPath('userData'), 'project-brain'), sessions: { list: () => agentSessions.list() },
    swarm: swarmStore, secrets: () => agentTokens.redactionSecrets(),
  };
  const memoryContext = (await import('./project-brain-host.js')).brainContext(brainDeps, workstreamService ?? undefined);
  memoryCwdOf = (target) => memoryContext.resolve(target).cwd;
  const brain = createBrainMcp({
    ...brainDeps, memory: autoMemory, projects: memoryProjects, sync: memorySync, enabled: memoryEnabled,
    ownerWords: (sessionId) => {
      const turn = agentSessions.activeTurnOrigin(sessionId);
      return turn?.origin === 'person' ? turn.prompt : undefined;
    },
    noted: (sessionId, note) => agentSessions.noteMemoryUpdate(sessionId, note),
    changed: (key) => notifyMemoryChanged(key),
  }, workstreamService ?? undefined);
  brainPrompt.correction = brain.prompt.correction;
  brainPrompt.reset = brain.prompt.reset;
  brainPrompt.prepare = brain.prompt.prepare;
  controlPlane.mount(brain.extend(swarmControlMount(swarmService)));
  if (workstreamService) controlPlane.mount(brain.extend(workstreamControlMount(workstreamService)));
  // Plain conversations get project memory on its own plane, without any coordination tools.
  const brainPlane = brain.sessionPlane(agentTokens.scope('brain'), () => controlPlane.url('brain'));
  controlPlane.mount(brainPlane.mount);
  let swarmEndpointReady = false;
  try {
    await controlPlane.listen();
    await swarmService.start();
    swarmEndpointReady = true;
  } catch (error) {
    console.warn('[agent-runtime] failed to start the agent control-plane endpoint:', error);
  }
  if (workstreamService && workstreamStore) {
    workstreamService.attachSwarm(swarmService);
    try {
      syncWorkstreamAutonomy();
    } catch (error) {
      console.warn('[workstream] could not sync Workstream autonomy:', error);
    }
  }
  const offWorkstreamSettings = onOrchestrationSettingsChanged(syncWorkstreamAutonomy);
  const workstreamMcp = (sessionId: string, workstreamId: string) => {
    const node = resolveBinaryFromPath('node');
    if (!node || !workstreamService) throw new Error('Workstream MCP Server needs node on PATH');
    const credentials = workstreamService.orchestratorCredentials(workstreamId, sessionId);
    return {
      serverPath: agentMcpServerPath, command: node, args: [agentMcpServerPath],
      env: agentMcpEnv(credentials),
      requiredTool: 'CreateTask', approvedTools: [...WORKSTREAM_TOOL_NAMES, MEMORY_READ, ...MEMORY_WRITE_TOOLS], secrets: [credentials.token],
    };
  };
  // One token per main conversation: lobby until a Swarm binds it, then that Swarm's coordinator.
  const swarmCoordinatorMcp = (sessionId: string) => {
    const node = resolveBinaryFromPath('node');
    if (!node) throw new Error('Swarm MCP Server needs node on PATH');
    const credentials = swarmService.sessionCredentials(sessionId);
    return {
      serverPath: agentMcpServerPath, command: node, args: [agentMcpServerPath],
      env: agentMcpEnv(credentials),
      requiredTool: 'start_swarm', approvedTools: ['start_swarm', ...SWARM_TOOL_NAMES, MEMORY_READ, ...MEMORY_WRITE_TOOLS], secrets: [credentials.token],
    };
  };
  const brainOnlyMcp = (sessionId: string) => {
    const node = resolveBinaryFromPath('node');
    if (!node) throw new Error('Project memory MCP Server needs node on PATH');
    const credentials = brainPlane.credentials(sessionId);
    return {
      serverPath: agentMcpServerPath, command: node, args: [agentMcpServerPath],
      env: agentMcpEnv(credentials),
      // Memory is optional: a missing tool never blocks a plain conversation.
      requiredTool: null, approvedTools: [MEMORY_READ, ...MEMORY_WRITE_TOOLS], secrets: [credentials.token],
    };
  };
  const swarmIdleSweep = setInterval(() => {
    void swarmService.stopIdleMembers(15 * 60_000).catch((error) => console.warn('[swarm] idle sweep failed:', error));
  }, 60_000);
  swarmIdleSweep.unref?.();
  let cachedCodexModels = (): string[] => [];
  const { AgentSessionManager } = await import('./orchestration/agent-session-manager.js');
  const { registerAgentSessionsIpc } = await import('./ipc/agent-sessions.js');
  const { driverCapabilities } = await import('./agent-drivers/driver-capabilities.js');
  // Codex keeps its own app-server pilot (catalog, history, orchestration); the rest are ACP or Pi.
  const driverRegistry = new DriverRegistry([
    {
      id: 'codex', label: 'Codex', command: 'codex', capabilities: driverCapabilities('codex'),
      launch: (sessionId, cwd, events, { swarmId, swarmLobby, workstreamId, brainMcp }) => {
        if (workstreamId) {
          const { serverPath, env, requiredTool, approvedTools, secrets } = workstreamMcp(sessionId, workstreamId);
          return launchCodexPilot({ cwd, events, mcp: { serverPath, env, requiredTool, approvedTools, secrets } });
        }
        if (swarmId || swarmLobby) {
          const { serverPath, env, requiredTool, approvedTools, secrets } = swarmCoordinatorMcp(sessionId);
          return launchCodexPilot({ cwd, events, mcp: { serverPath, env, requiredTool, approvedTools, secrets } });
        }
        if (brainMcp) {
          const { serverPath, env, requiredTool, approvedTools, secrets } = brainOnlyMcp(sessionId);
          return launchCodexPilot({ cwd, events, mcp: { serverPath, env, requiredTool, approvedTools, secrets, optional: true } });
        }
        return launchCodexPilot({ cwd, events });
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
        if (options?.brainMcp) {
          const { command, args, env, requiredTool, approvedTools, secrets } = brainOnlyMcp(sessionId);
          return { command, args, env, requiredTool, approvedTools, secrets };
        }
        throw new Error('协调 MCP 只能挂载到 Swarm 或 Workstream 会话');
      },
    }),
  ]);
  /** The Workstream a session orchestrates (only Orchestrator conversations, only while Workstreams are on). */
  const workstreamOfSession = (sessionId: string): string | null => {
    if (!workstreamService) return null;
    const info = agentSessions.list().find((entry) => entry.id === sessionId);
    return info?.sessionRole === 'orchestrator' ? info.workstreamId ?? null : null;
  };
  const sessionStorage = resolveAgentSessionStorageFiles({ userDataDir: app.getPath('userData'), workstreamsEnabled });
  if (sessionStorage.ensureWorkstreamsDir) mkdirSync(join(app.getPath('userData'), 'workstreams'), { recursive: true });
  const agentSessions = new AgentSessionManager({
    brainPrompt,
    launch: (sessionId, cwd, events, options) => driverRegistry.launch(sessionId, cwd, events, options),
    agentPermissions: () => getAgentPermissions(),
    isRoot: () => typeof process.getuid === 'function' && process.getuid() === 0,
    swarmInstructions: (_sessionId, swarmId) =>
      buildSwarmCoordinatorInstructions(swarmService.requireSession(swarmId), swarmAvailableClis()),
    // One idle signal for Swarm coordinators and Workstream Orchestrators, routed by who owns the session.
    onGitRefresh: cwd => notifyGitRefresh(ipcCtx, cwd),
    onSessionIdle: (sessionId) => {
      const workstreamId = workstreamOfSession(sessionId);
      if (workstreamId && workstreamService) workstreamService.notifySessionIdle(workstreamId);
      else swarmWakes?.sessionIdle(sessionId);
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
        return buildWorkstreamOrchestratorInstructions(ws, {
          availableClis: swarmAvailableClis(), tasks: workstreamService.tasks.listTasks(ws.id), setupNotes: workstreamService.setupNotes(ws.id),
        });
      },
    } : {}),
    // Only mount lobby MCP when the local Swarm endpoint and node are actually available, so a
    // failed Swarm startup never breaks plain conversations.
    swarmLobby: () => swarmEndpointReady && Boolean(resolveBinaryFromPath('node')) && plainConversationAutoTeam(swarmSettings()),
    swarmLobbyInstructions: () => buildSwarmLobbyInstructions(swarmAvailableClis()),
    // Same guard as the lobby: without the endpoint or node the conversation simply runs without memory tools.
    brainMcp: () => swarmEndpointReady && Boolean(resolveBinaryFromPath('node')) && memoryEnabled(),
    // D1 / I10: with Workstreams the sessions live in their own file; the pre-Workstream
    // agent-sessions.json is imported read-only once and never written again.
    storageFile: () => sessionStorage.storageFile,
    ...(sessionStorage.legacyStorageFile ? { legacyStorageFile: () => sessionStorage.legacyStorageFile! } : {}),
    workstreamsEnabled: () => workstreamsEnabled,
    defaultWorkstreamId: () => workstreamStore?.getActiveWorkstreamId() ?? workstreamStore?.getDefaultWorkstreamId() ?? null,
    // A turn that edited its memory file with its own tools gets the record's turn end (put back, keep out, attribute).
    // Returned so the session's next turn reads memory only after it (bounded).
    onTurnEnded: (sessionId, turn) => (memoryEnabled() ? memoryTurnEnd.end(sessionId, turn) : null),
  });
  // A conversation's turn on a memory may be writing it: an outside change made since waits for its end.
  memoryTurnSince = (key) => {
    let since: number | null = null;
    for (const info of agentSessions.list()) {
      if (info.status !== 'running' && info.status !== 'starting') continue;
      if (key !== USER_MEMORY_KEY && memorySync.cachedKey(info.id) !== key) continue;
      const at = agentSessions.activeTurnOrigin(info.id)?.startedAt;
      if (at !== undefined && (since === null || at < since)) since = at;
    }
    return since;
  };
  // A new plain-conversation Swarm belongs to the Workstream of the conversation that coordinates it.
  swarmOwnerSessions = (sessionId) => agentSessions.list().find((info) => info.id === sessionId)?.workstreamId ?? null;
  workstreamSessions = {
    turn: (sessionId) => agentSessions.activeTurnOrigin(sessionId),
    wake: (sessionId, prompt) => agentSessions.wakeSession(sessionId, prompt),
    busy: (sessionId) => agentSessions.sessionBusy(sessionId),
    maintenance: {
      sessionFor: (workstreamId) => orchestratorSessionFor(workstreamId),
      state: (sessionId) => agentSessions.maintenanceState(sessionId),
      compact: (sessionId) => agentSessions.compactSession(sessionId),
      rollover: (sessionId, prompt, options) => agentSessions.rolloverSession(sessionId, prompt, options),
      armNextTurnPrefix: (sessionId, build) => agentSessions.armNextTurnPrefix(sessionId, build),
    },
  };
  function orchestratorSessionFor(workstreamId: string): string | null {
    return agentSessions.list().find((info) => info.sessionRole === 'orchestrator' && info.workstreamId === workstreamId && info.status !== 'closed')?.id ?? null;
  }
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
  // D7.1 restart reconciliation of write-ahead Git records (read-only snapshots are skipped inside).
  void (async () => {
    try {
      if (workstreamService) {
        for (const item of await workstreamService.recoverGitDelivery()) if (item.outcome !== 'none') console.info('[workstream] Git delivery recovery', item);
      }
      for (const item of await swarmService.recoverGitDelivery()) if (item.outcome !== 'none') console.info('[swarm] Git delivery recovery', item);
    } catch (error) {
      console.warn('[git-delivery] restart reconciliation failed:', error);
    }
  })();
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
        permission: { ...(ws.autonomy.memberCeiling.permission ?? resolveDriverPermission(normalizeDriverId(orchestrator?.cliId), getAgentPermissions()).state) },
        provider: (orchestrator?.cliId ?? 'codex') as import('./orchestration/agent-session-driver.js').AgentProvider,
        title: `${ws.title} · Orchestrator`, workstreamId: ws.id, sessionRole: 'orchestrator',
      });
      workstreamService.restoreOrchestratorSession(ws.id, info.id);
      return info.id;
    })().finally(() => ensuringOrchestrator.delete(workstreamId));
    ensuringOrchestrator.set(workstreamId, run);
    return run;
  };
  swarmWakes = new SwarmCoordinatorWakes({
    service: swarmService,
    queue: systemWakes,
    isIdle: (sessionId) => agentSessions.swarmCoordinatorIdle(sessionId),
    wake: (sessionId, prompt) => agentSessions.wakeSwarm(sessionId, prompt),
    // A Swarm nested in a Workstream wakes its Orchestrator under the Workstream's key (no double wake).
    isNested: (swarmId) => Boolean(workstreamService?.bridge.workstreamForSwarm(swarmId)),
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
      memberCeiling: snapshotRunningPermission(info),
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
    assertSwarmWritable: (swarmId) => readOnlyRefusal(workstreamService?.bridge.workstreamForSwarm(swarmId) ?? swarmStore.ownerOf(swarmId)),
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
    closeOrchestratorSession: (sessionId) => agentSessions.close(sessionId),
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
  }) : registerDisabledWorkstreamIpc(ipcCtx);
  const workstreamSessionSync = workstreamService ? new WorkstreamSessionSync(workstreamService, (id) => agentSessions.activeTurnOrigin(id)) : null;
  // Members follow the coordinator conversation's tier: switching it to 自动 frees them too.
  const offSwarmCeiling = agentSessions.onSessionsChanged((sessions) => {
    workstreamSessionSync?.onSessionsChanged(sessions);
    for (const info of sessions) {
      // Orchestrator conversations: running state and the sub-agent ceiling (incl. nested Swarms) sync via WorkstreamSessionSync.
      if (workstreamSessionSync && info.sessionRole === 'orchestrator' && info.workstreamId) continue;
      if (!info.swarmId || !swarmService.store.getSession(info.swarmId)) continue;
      // Members follow what the coordinator really runs; a pick that has not landed counts as ask.
      swarmService.setMemberCeiling(info.swarmId, snapshotRunningPermission(info));
    }
  });
  workstreamSessionSync?.onSessionsChanged(agentSessions.list());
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
  const [
    { registerBrainIpc }, { TidyUpRunner }, { tidyUpChats }, { runToollessTurn, tidyUpCli }, { DEFAULT_MEMORY_TIDY_UP },
    { MemoryWatcher }, { MemoryJournal }, { workstreamTaskClose, swarmSessionClose }, { MemorySalvage }, { hostOwnerNames },
  ] = await Promise.all([
    import('./ipc/project-brain.js'),
    import('./project-brain/tidy-up-runner.js'),
    import('./project-brain/tidy-up-chats.js'),
    import('./memory-tidy-up-cli.js'),
    import('./orchestration/orchestration-settings.js'),
    import('./project-brain/memory-watcher.js'),
    import('./project-brain/memory-journal.js'),
    import('./memory-journal-host.js'),
    import('./project-brain/memory-salvage-store.js'),
    import('./project-brain/memory-owner-names.js'),
  ]);
  const sendMemory = (channel: string, payload: unknown) => {
    const win = ipcCtx.liveWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  };
  // Outside edits (the person's editor) reach History and the panel at once, not at the next turn.
  const memoryWatcher = new MemoryWatcher({
    memory: autoMemory,
    userKey: USER_MEMORY_KEY,
    keys: () => (memoryEnabled() ? [USER_MEMORY_KEY, ...memoryProjects.list().map((p) => p.projectId)] : []),
    changed: (key) => notifyMemoryChanged(key),
  });
  notifyMemoryChanged = (key) => {
    sendMemory('memory:changed', { ...(key ? { key } : {}) });
    // A memory written for the first time has a folder to watch now.
    memoryWatcher.refresh();
  };
  memoryWatcher.refresh();
  // One journal line per closed task (or task-less completed Swarm), in its repository's memory.
  const memoryJournal = new MemoryJournal({
    fs: autoMemory.fs,
    memoryOf: async (cwd) => {
      if (!memoryEnabled()) return null;
      const key = await memoryProjects.bind(cwd).catch(() => null);
      if (!key) return null;
      await autoMemory.ensure(key);
      return { key, folder: autoMemory.paths(key).folder };
    },
    changed: (key) => notifyMemoryChanged(key),
    statePath: join(memoryRoot, 'journal-state.json'),
  });
  const swarmHasTask = (swarmId: string) => Boolean(workstreamService && workstreamStore?.listWorkstreams()
    .some((ws) => workstreamService.tasks.listTasks(ws.id, { includeDeleted: true }).some((task) => task.swarmSessionId === swarmId)));
  const swarmJournalClose = (session: import('./swarm/swarm-types.js').SwarmSession) =>
    (session.phase === 'completed' && !swarmHasTask(session.id) ? swarmSessionClose(session) : null);
  const offJournalTasks = workstreamStore && workstreamService ? workstreamStore.onChanged((workstreamId, reason, entityId) => {
    if ((reason !== 'task:updated' && reason !== 'task:created') || !entityId) return;
    const ws = workstreamStore.getWorkstream(workstreamId);
    const task = ws ? workstreamService.tasks.readTask(workstreamId, entityId) : null;
    const close = ws && task ? workstreamTaskClose(ws, task) : null;
    if (close) void memoryJournal.note(close);
  }) : () => {};
  const journalSwarmChange = (swarmId: string) => {
    const session = swarmStore.getSession(swarmId);
    const close = session ? swarmJournalClose(session) : null;
    if (close) void memoryJournal.note(close);
  };
  swarmChangeListeners.add(journalSwarmChange);
  try {
    const closes = [
      ...(workstreamStore && workstreamService ? workstreamStore.listWorkstreams().flatMap((ws) => workstreamService.tasks.listTasks(ws.id)
        .flatMap((task) => workstreamTaskClose(ws, task) ?? [])) : []),
      ...swarmStore.listSessions().flatMap((session) => swarmJournalClose(session) ?? []),
    ];
    void memoryJournal.catchUp(closes);
  } catch (error) {
    console.warn('[memory] journal catch-up skipped:', error);
  }
  // Never in a sleeping machine: a run cut short by sleep is recorded as missed and tried again.
  let machineAwake = true;
  let lastSuspendAt = 0;
  powerMonitor.on('suspend', () => { machineAwake = false; lastSuspendAt = Date.now(); });
  powerMonitor.on('resume', () => { machineAwake = true; });
  // A project is busy while any conversation or Workstream agent working in one of its checkouts runs a turn.
  const memoryProjectBusy = async (key: string) => {
    const cwds = new Set(agentSessions.list().filter((s) => s.status === 'running' || s.status === 'starting').map((s) => s.cwd));
    for (const ws of workstreamService?.store.listWorkstreams() ?? []) {
      if (ws.status === 'archived') continue;
      for (const agent of workstreamService!.store.listAgents(ws.id)) {
        if (agent.status === 'running') cwds.add(agent.worktreePath ?? agent.cwd);
      }
    }
    // With Workstreams off, Swarm members live only in the Swarm store (with them on, these are the agents above).
    for (const session of swarmStore.listSessions()) {
      for (const member of swarmStore.listMembers(session.id)) {
        if (member.state === 'working') cwds.add(member.worktreePath ?? member.cwd);
      }
    }
    for (const cwd of cwds) if (await memoryProjects.bind(cwd, false).catch(() => null) === key) return true;
    return false;
  };
  const tidyUpSetting = () => {
    const stored = swarmSettings().memoryTidyUp ?? DEFAULT_MEMORY_TIDY_UP;
    return { on: memoryEnabled() && stored.on, every: stored.every, at: stored.at };
  };
  const memorySalvage = new MemorySalvage({
    memory: autoMemory,
    ownerNames: hostOwnerNames,
    changed: (key) => notifyMemoryChanged(key),
    secrets: () => agentTokens.redactionSecrets(),
  });
  const memoryProjectKeys = () => memoryProjects.list().map((p) => p.projectId).filter((key) => existsSync(autoMemory.paths(key).file));
  const memoryTidyUp = new TidyUpRunner({
    memory: autoMemory,
    projects: memoryProjectKeys,
    salvage: { exempt: (key) => memorySalvage.exempt(key), recordMoved: (key, month, lines) => memorySalvage.recordMoved(key, month, lines) },
    setting: tidyUpSetting,
    chats: (key, since) => tidyUpChats({
      sessions: () => agentSessions.list(), timeline: (id) => agentSessions.getTimeline(id), bind: (cwd) => memoryProjects.bind(cwd, false),
    }, key, since),
    run: async (prompt, signal) => {
      const cli = tidyUpCli(swarmSettings().memoryTidyUp?.cli);
      if (!cli) throw new Error('需要安装 Codex、Claude Code 或 Pi');
      return runToollessTurn({ cli, prompt, signal });
    },
    awake: () => machineAwake,
    sleptSince: (at) => lastSuspendAt >= at,
    busy: memoryProjectBusy,
    changed: (key) => notifyMemoryChanged(key),
    applied: (key, summary) => sendMemory('memory:tidied', { key, at: summary.at, rowId: summary.rowId }),
  });
  const memoryTidyTimer = setInterval(() => {
    void memoryTidyUp.tick();
    if (memoryEnabled()) void memorySalvage.tick(memoryProjectKeys());
    memoryWatcher.refresh();
  }, 60_000);
  memoryTidyTimer.unref?.();
  let tidyWasOn = tidyUpSetting().on;
  const offMemorySettings = onOrchestrationSettingsChanged(() => {
    const on = tidyUpSetting().on;
    // Turning the schedule back on lifts the automatic stop after repeated failures.
    if (on && !tidyWasOn) for (const { projectId } of memoryProjects.list()) void memoryTidyUp.resume(projectId);
    tidyWasOn = on;
    notifyMemoryChanged();
  });
  const disposeBrain = registerBrainIpc(ipcCtx, {
    ...brainDeps, memory: autoMemory, projects: memoryProjects, tidyUp: memoryTidyUp, salvage: memorySalvage, enabled: memoryEnabled,
    changed: (key) => notifyMemoryChanged(key),
  });
  stopCodexWorkersOnQuit = () => {
    // Always disposed so the final state is saved; sessions resume on the next launch.
    const sessions = agentSessions.dispose();
    clearInterval(memoryTidyTimer);
    memoryWatcher.close();
    offJournalTasks();
    swarmChangeListeners.delete(journalSwarmChange);
    // The run in flight is cut off first, so its History row (if any) is among those flushed.
    const memoryFlushed = Promise.all([memoryTidyUp.close(), memoryJournal.settled(), memorySalvage.settled()]).then(() => autoMemory.record.historySettled()).catch((error) => {
      console.warn('[memory] history did not settle before quit:', error);
    });
    clearInterval(swarmIdleSweep);
    swarmWakes?.dispose();
    systemWakes.close();
    // Serial: Swarm members stop and flush into the shared Workstream records before that store closes.
    const platform = shutdownAgentPlatform({
      swarm: swarmService,
      swarmStore,
      workstream: workstreamService || workstreamStore ? { service: workstreamService, store: workstreamStore } : null,
      endpoint: controlPlane,
    });
    return Promise.all([sessions, platform, codexCatalog.dispose(), memoryFlushed]).then(() => undefined);
  };
  disposeOrchestration = () => {
    agentSessionsIpc.dispose();
    disposeBrain();
    offMemorySettings();
    offSwarmCeiling();
    offWorkstreamSettings();
    workstreamIpc?.dispose();
    swarmIpc.dispose();
  };
  disposeAgentHooks = registerAgentHooksIpc().dispose;
  registerGitIpc(ipcCtx);
  app.on('browser-window-focus', (_event, win) => {
    if (win === ipcCtx.liveWindow()) notifyGitRefresh(ipcCtx);
  });
  registerWorkspaceFsIpc(ipcCtx);
  registerDialogIpc(ipcCtx);
  registerAsrIpc();
  registerSettingsIpc({
    isPersonSender: (id) => id === settingsWindowSenderId() || (!!mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.id === id),
  });
  registerSettingsWindowIpc();
  registerDesktopIpc();
  windowControls = registerWindowControlsIpc({
    mainWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
    userDataDir: () => app.getPath('userData'),
  });
  // The renderer draws the Windows/Linux titlebar; the native File/Edit/View bar must not reappear
  // (Alt) or steal terminal keys. macOS keeps its standard app menu for Cmd+C/V/X/A/Z/Q.
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);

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
    disposeAgentIpc?.();
    disposeAgentIpc = null;
  } catch { /* ignore */ }
  try {
    disposeActivityIpc?.();
    disposeActivityIpc = null;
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
