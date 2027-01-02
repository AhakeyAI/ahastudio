import { requestMicrophoneAccess } from './microphone-access.js';
import { app, BrowserWindow, crashReporter, dialog, Menu, nativeTheme, powerMonitor, protocol, screen, session, shell, type MessageBoxOptions } from 'electron';
import { WorktreeSetup, installWorktreeSetup } from './git/worktree-setup.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { release } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHookInstaller } from './agent/agent-hook-installer.js';
import { AgentHookServer } from './agent/agent-hook-server.js';
import { AgentStatusStore } from './agent/agent-status-store.js';
import { registerActivityIpc } from './ipc/activity.js';
import { appWindowSenderPolicy, createIpcGuard, mainWindowSenderPolicy, stopStateIpc } from './ipc/validators.js';
import { PERSISTENCE_FATAL_CHANNEL, registerDiagnosticsIpc, type PersistenceFatalState } from './ipc/diagnostics.js';
import { CrashBreadcrumbs, recordCrashBreadcrumb, setCrashBreadcrumbs } from './diagnostics/crash-breadcrumbs.js';
import { LOG_FILES, RuntimeLogger, mirrorConsole, setRuntimeLogger } from './diagnostics/runtime-logger.js';
import { registerSecretProvider } from './diagnostics/redaction.js';
import {
  PhaseTracker, chooseSoftwareRendering, installProcessGuards, readGpuHealth, recordGpuCrash, requireWithinDeadline,
  resolveQuitTimeoutMs, softwareRenderingActive, withDeadline,
} from './diagnostics/process-guards.js';
import { collectSection, exportRuntimeDiagnostics } from './diagnostics/runtime-diagnostics.js';
import { createWindowRecovery } from './diagnostics/window-recovery.js';
import { prepareWorkerGitEnvironment } from './git/worker-git.js';
import { readUpdateAttempt } from './updater/update-attempt-store.js';
import { registerAgentIpc } from './ipc/agent.js';
import { registerAgentHooksIpc } from './ipc/agent-hooks.js';
import { registerAsrIpc } from './ipc/asr.js';
import type { IpcContext } from './ipc/context.js';
import { registerDesktopIpc } from './ipc/desktop.js';
import { CodexRoomAuth, codexLoginStamp } from './orchestration/codex-room-auth.js';
import { catalogRestriction, probeCatalog } from './artifact-host/catalog-probes.js';
import { RoomCatalog, inCatalogDirectory } from './artifact-host/room-catalog.js';
import { registerDialogIpc, verifyPickedFolder } from './ipc/dialog.js';
import { notifyGitRefresh, registerGitIpc } from './ipc/git.js';
import { onAgentPermissionsChanged, onOrchestrationSettingsChanged, registerSettingsIpc } from './ipc/settings.js';
import { closeSettingsWindow, registerSettingsWindowIpc, settingsWindowSenderId } from './ipc/settings-window.js';
import { registerAppUpdateIpc } from './ipc/app-update.js';
import { registerShellPtyIpc } from './ipc/shell-pty.js';
import { registerWorkspaceFsIpc } from './ipc/workspace-fs.js';
import { registerArtifactsIpc } from './ipc/artifacts.js';
import { TerminalProgramAdapter } from './artifacts/adapters/terminal-program-adapter.js';
import { CodeMediaAdapter } from './artifacts/adapters/code-media-adapter.js';
import { OfficeDocumentAdapter } from './artifacts/adapters/office-document-adapter.js';
import {NativeWindowSurfaceAdapter,MobileSimulatorAdapter} from './artifacts/adapters/native-surface.js';
import {bindArtifactPolicy} from './artifact-host/room-authority.js';
import {directSnapshotTurn,temporaryCrop} from './artifact-host/room-turn.js';
import {RoomRelocate} from './artifact-host/room-relocate.js';
import { RoomCoordination } from './artifact-host/room-coordination.js';
import { observeGitWrites } from './git/git-lock.js';
import { WindowsModel } from './asr/windows-model.js';
import {RoomHost} from './artifact-host/room-host.js';
import {readXfyunCredentials} from './ipc/asr.js';
import { ArtifactViewHost } from './artifact-host/artifact-view-host.js';
import { ArtifactWorkspaceBinding } from './artifacts/workspace-binding.js';
import { ArtifactSurfaceRegistry } from './artifacts/registry.js';
import { WebSurfaceAdapter } from './artifacts/adapters/web-surface-adapter.js';
import { registerSnapshotsIpc } from './ipc/snapshots.js';
import { WorkspaceSnapshotManager } from './snapshots/snapshot-manager.js';
import { WorkspaceWriteMutex } from './agent-runtime/workspace-write-mutex.js';
import { inspectWorkspaceDirectory } from './git/workspace-inspect.js';
import { registerWindowControlsIpc } from './ipc/window-controls.js';
import { mainWindowChromeOptions } from './window-chrome.js';
import { getPtyHost, resolveDefaultShell } from './pty-host.js';
import {
  buildRendererSecurityHeaders,
  resolveAppAssetPath,
  themeBackgroundColor,
} from './renderer-security.js';
import {
  getAgentPermissions,
  getAppUpdateSettings,
  getCliEnv,
  getSettings,
  installSettings,
  updateSettings,
  settingsSettled, searchSecrets, observeSearchSecrets,
  normalizeOrchestrationSettings,
} from './store.js';
import { installWorkspaceState } from './persistence/workspace-state-store.js';
import { openProfile, rollbackUpgrade } from './persistence/sqlite/client.js';
import { createProfileBackup, listBackups, verifyBackup, type BackupGeneration, type BackupManifest } from './persistence/profile-backup.js';
import {
  BACKUP_SCOPE_NOTE, describeStartup, diagnoseProfile, exportDiagnostics, startupError, restoreAtStartup, rollbackUpgradeAtStartup, startProfile,
  type ProfileDiagnostics, type StartupError, type StartupResult,
} from './persistence/profile-startup.js';
import { setAgentOutputPaused } from './agent-drivers/stream-pressure.js';
import { registerProfileSearchIpc } from './ipc/profile-search.js';
import { confirmRestore, createRestoreHandler, pickBackupFolder, restoreError } from './profile-restore.js';
import { registerProfileBackupIpc } from './ipc/profile-backup.js';
import { initializeMemoryState, recoverMemory } from './project-brain/sqlite-memory.js';
import { resolveDriverPermission, snapshotRunningPermission } from './orchestration/agent-permissions.js';
import { agentScheduling, plainConversationAutoTeam, workstreamAutoTeam } from './orchestration/orchestration-settings.js';
import { AGENT_DRIVER_IDS, normalizeDriverId, type AgentDriverId } from './agent-drivers/driver-capabilities.js';
import { effortLevels } from './agent-runtime/model-settings.js';
import { WORKER_LAUNCH_OPTION_CATALOG } from './orchestration/worker-launch-catalog.js';
import { OrchestrationError } from './orchestration/orchestration-types.js';
import type { CodexModelOption } from './orchestration/codex-catalog.js';
import { appPaths } from './app-paths.js';
import { localTools, requireMcpNode } from './local-tools/service.js';
import { LOCAL_CLI_IDS, type LocalCliId } from './local-tools/catalog.js';
import { catalogStamp } from './local-tools/catalog-stamp.js';
import { safeCliEnvOverlay } from './local-tools/cli-env.js';
import { setLocalCliEnvProvider } from './local-cli.js';
import type { CatalogScope } from './ipc/ipc-schemas.js';
import { registerLocalToolsIpc } from './ipc/local-tools.js';
import { registerOnboardingIpc } from './ipc/onboarding.js';
import { createOnboardingHost } from './onboarding.js';
import { APP_ID, APP_NAME, discardUnusedDefaultDir, resolveBootstrapUserData } from './app-identity.js';
import { AppUpdaterService } from './updater/app-updater-service.js';
import { collectBusyWork, formatBusyWorkBrief } from './updater/busy-work.js';
import { createElectronUpdaterBackend } from './updater/electron-updater-adapter.js';
import { describeUpdateContextForStartupRecovery } from './updater/update-attempt-store.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const APP_ROOT = resolve(__dirname, '..');
const DIST_DIR = join(APP_ROOT, 'dist');
const PRELOAD_PATH = join(__dirname, 'preload.cjs');
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL;
const DEV_ORIGIN = DEV_SERVER_URL ? new URL(DEV_SERVER_URL).origin : null;

// Shell startup files can themselves launch AhaStudio. Stop before touching a Profile.
if (process.env.AHA_SHELL_HYDRATING === '1') process.exit(0);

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

// ADR-01: the app owns only profiles/ and runtime/ under <userData>. Chromium session data moves
// into runtime/ too, so nothing a retired build left in <userData> is ever read or rewritten.
// The root is settled before anything reads userData or takes the single-instance lock, which is keyed by it.
const bootstrapUserData = resolveBootstrapUserData(app);
const userDataRoot = bootstrapUserData.userDataRoot;
if (bootstrapUserData.electronDefault) {
  discardUnusedDefaultDir(bootstrapUserData.electronDefault, bootstrapUserData.electronDefaultExisted, userDataRoot);
}
app.setPath('userData', userDataRoot);
app.setName(APP_NAME);
// Matches the AUMID electron-builder gives the installed shortcuts, so Windows attributes notifications to AhaStudio.
if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId(APP_ID);
const paths = appPaths(userDataRoot);
mkdirSync(paths.runtime, { recursive: true, mode: 0o700 });
localTools.configure({ configFile: paths.localTools });
setLocalCliEnvProvider(getCliEnv);
app.setPath('sessionData', paths.sessionData);

// Logs, crash breadcrumbs and minidumps live under runtime/ (ADR-01), never in <userData> itself.
mkdirSync(paths.logs, { recursive: true, mode: 0o700 });
const mainLog = new RuntimeLogger({ dir: paths.logs, fileName: LOG_FILES.main });
const rendererLog = new RuntimeLogger({ dir: paths.logs, fileName: LOG_FILES.renderer });
const breadcrumbs = new CrashBreadcrumbs({ file: paths.breadcrumbs, process: 'main' });
setRuntimeLogger(mainLog);
setCrashBreadcrumbs(breadcrumbs);
mirrorConsole(mainLog);
registerSecretProvider(() => searchSecrets());
const LOG_FLUSH_TIMEOUT_MS = 2_000;
const flushLogsSync = () => {
  mainLog.flushSync();
  rendererLog.flushSync();
};
const flushLogsAsync = async () => {
  await withDeadline(
    Promise.allSettled([mainLog.flush(), rendererLog.flush(), breadcrumbs.flush()]),
    LOG_FLUSH_TIMEOUT_MS,
    () => { /* bounded best-effort flush; flushLogsSync runs right after */ },
  );
  flushLogsSync();
};
installProcessGuards({
  processName: 'main',
  logger: mainLog,
  breadcrumbs,
  exit: (code) => app.exit(code),
  // PTYs are the only children that would outlive an abrupt exit; everything else dies with us.
  beforeFatalExit: () => {
    try { getPtyHost().killAll(); } catch { /* best effort */ }
    flushLogsSync();
  },
});
try {
  mkdirSync(paths.crashDumps, { recursive: true, mode: 0o700 });
  app.setPath('crashDumps', paths.crashDumps);
  // Local minidumps only: nothing is uploaded anywhere.
  crashReporter.start({ submitURL: '', uploadToServer: false, compress: true });
} catch (error) {
  mainLog.warn('crash-reporter', 'could not start the local crash reporter', error);
}
mainLog.info('app', 'starting', {
  version: app.getVersion(), electron: process.versions.electron, platform: process.platform, release: release(), arch: process.arch,
  packaged: app.isPackaged,
});
const profileRoot = paths.profile;
let appProfile: Awaited<ReturnType<typeof openProfile>> | undefined;
const onboarding = createOnboardingHost({
  read: () => getSettings().onboarding,
  write: (record) => updateSettings({ onboarding: record }),
});
let platformReady = false;

if (process.platform === 'linux') {
  app.disableHardwareAcceleration();
}

try {
  const marker = paths.gpuMarker;
  if (existsSync(marker)) {
    app.disableHardwareAcceleration();
  }
  writeFileSync(marker, String(Date.now()), 'utf8');
  app.once('browser-window-created', () => {
    setTimeout(() => {
      try { unlinkSync(marker); } catch { /* ignore */ }
    }, 5000).unref();
  });
} catch { /* non-fatal */ }

/**
 * A deliberate quit is not a GPU crash: drop the startup marker so the next cold start keeps
 * hardware acceleration. Only a process that dies before the marker's timer leaves it behind.
 */
function clearGpuMarker(): void {
  try { unlinkSync(paths.gpuMarker); } catch { /* ignore */ }
}

// The person chose software rendering after repeated GPU crashes; it expires so hardware
// acceleration is retried after driver updates.
if (softwareRenderingActive(readGpuHealth(paths.gpuHealth))) {
  app.disableHardwareAcceleration();
  mainLog.warn('gpu', 'hardware acceleration disabled by an earlier software-rendering choice');
}

let gpuPromptShown = false;
app.on('child-process-gone', (_event, details) => {
  const expected = details.reason === 'clean-exit' || quitting;
  const detail = { type: details.type, reason: details.reason, exitCode: details.exitCode, name: details.name, serviceName: details.serviceName, quitting };
  if (expected) mainLog.info('child-process', `${details.type} exited`, detail);
  else mainLog.error('child-process', `${details.type} process gone: ${details.reason}`, detail);
  recordCrashBreadcrumb({ kind: 'child-process-gone', severity: expected ? 'info' : 'error', message: `${details.type}: ${details.reason}`, detail });
  if (details.type !== 'GPU' || expected) return;
  const { repeated } = recordGpuCrash(paths.gpuHealth);
  if (repeated && !gpuPromptShown) {
    gpuPromptShown = true;
    void offerSoftwareRendering().catch(error => mainLog.warn('gpu', 'software-rendering prompt failed', error));
  }
});

async function offerSoftwareRendering(): Promise<void> {
  const options: MessageBoxOptions = {
    type: 'warning', title: 'AhaStudio', message: '图形进程多次异常退出',
    detail: '显卡驱动或硬件加速可能不稳定。以软件渲染重启通常可以恢复正常显示，7 天后会自动重新尝试硬件加速。',
    buttons: ['以软件渲染重启', '暂不'], defaultId: 0, cancelId: 1, noLink: true,
  };
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  mainLog.info('gpu', 'software-rendering prompt answered', { accepted: response === 0 });
  if (response !== 0 || quitting) return;
  chooseSoftwareRendering(paths.gpuHealth);
  app.relaunch();
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let windowControls: ReturnType<typeof registerWindowControlsIpc> | null = null;
const canvasColor = (dark: boolean) => windowControls?.canvasColor(dark) ?? themeBackgroundColor(dark);
let currentCwd: string | undefined;
let agentHookServer: AgentHookServer | null = null;
let disposeAgentIpc: (() => void) | null = null;
let disposeActivityIpc: (() => void) | null = null;
let disposeAgentHooks: (() => void) | null = null;
let disposeLocalTools: (() => void) | null = null;
let disposeAppUpdate: (() => void) | null = null;
let disposeOrchestration: (() => void) | null = null;
let stopPlatform: (() => Promise<void>) | undefined;
let startup: Promise<void> | undefined;
let initializationFailure: StartupError | undefined;
let quitting = false;
let drained = false;
let installingUpdate = false;
let persistenceFatal: PersistenceFatalState | null = null;
/** Late-bound summary probes for the runtime diagnostics bundle (filled once services exist). */
const runtimeProbes: { updater?: () => unknown } = {};
const shutdownPhases = new PhaseTracker();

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

function trustedRendererOrigin(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return;
    // Node serializes the origin of a custom scheme as "null".
    if (parsed.protocol === 'app:' && parsed.host === 'bundle') return 'app://bundle';
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === DEV_ORIGIN)
      return DEV_ORIGIN;
  } catch { /* invalid URL -> untrusted */ }
}

function isTrustedRendererUrl(rawUrl: string): boolean {
  return !!trustedRendererOrigin(rawUrl);
}

function registerAppProtocol(): void {
  const securityHeaders = buildRendererSecurityHeaders({
    isDev: Boolean(DEV_SERVER_URL),
    devServerUrl: DEV_SERVER_URL,
  });

  // The app protocol below already sets these headers. Duplicate COOP/COEP
  // values (even with different header casing) break cross-origin isolation.
  if (DEV_ORIGIN) {
    const names = new Set(Object.keys(securityHeaders).map(name => name.toLowerCase()));
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      if (trustedRendererOrigin(details.url) !== DEV_ORIGIN) return callback({});
      const headers = Object.entries(details.responseHeaders ?? {}).filter(([name]) => !names.has(name.toLowerCase()));
      callback({ responseHeaders: { ...Object.fromEntries(headers), ...securityHeaders } });
    });
  }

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
    // E2E only, never in a packaged app: UI tests keep the window hidden so they do not take desktop focus.
    ...(!app.isPackaged && process.env.AHA_E2E_HIDE_WINDOW === '1' ? { show: false } : {}),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  installSecurityGuards(win);
  installWindowRecovery(win);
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

const MAIN_WINDOW_URL = DEV_SERVER_URL ?? 'app://bundle/index.html';

/** Reload / prompt policy for a gone renderer, a hang or a failed main-frame load of the main window. */
function installWindowRecovery(win: BrowserWindow): void {
  const contents = win.webContents;
  const recovery = createWindowRecovery({
    name: 'main-window',
    logger: mainLog,
    breadcrumb: (input, options) => recordCrashBreadcrumb(input, options),
    reload: () => {
      if (win.isDestroyed()) return;
      win.loadURL(MAIN_WINDOW_URL).catch(error => mainLog.warn('main-window', 'reload failed', error));
    },
    ask: async (reason) => {
      const options: MessageBoxOptions = {
        type: 'error', title: 'AhaStudio', message: '界面多次出现异常',
        detail: `主窗口在短时间内多次异常（${reason}）。正在运行的 Agent 与终端不受影响。\n你可以重新加载界面，先导出诊断包，或退出应用。`,
        buttons: ['重新加载', '导出诊断包', '退出'], defaultId: 0, cancelId: 0, noLink: true,
      };
      const { response } = win.isDestroyed() ? await dialog.showMessageBox(options) : await dialog.showMessageBox(win, options);
      return response === 1 ? 'export' : response === 2 ? 'quit' : 'reload';
    },
    exportDiagnostics: async () => { await exportRuntimeBundleInteractive(win.isDestroyed() ? null : win); },
    quit: () => app.quit(),
    isQuitting: () => quitting || win.isDestroyed(),
  });
  const onGone = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails) => recovery.renderProcessGone(details);
  const onFailLoad = (_event: Electron.Event, code: number, description: string, url: string, isMainFrame: boolean) =>
    recovery.didFailLoad(code, description, url, isMainFrame);
  const onUnresponsive = () => recovery.unresponsive();
  const onResponsive = () => recovery.responsive();
  contents.on('render-process-gone', onGone);
  contents.on('did-fail-load', onFailLoad);
  win.on('unresponsive', onUnresponsive);
  win.on('responsive', onResponsive);
  win.once('closed', () => {
    recovery.dispose();
    try {
      contents.removeListener('render-process-gone', onGone);
      contents.removeListener('did-fail-load', onFailLoad);
    } catch { /* contents already gone */ }
  });
}

async function terminalDaemonStatus() {
  try {
    const raw = JSON.parse(await readFile(join(paths.terminalDaemon, 'daemon.json'), 'utf8')) as {
      pid?: unknown; startedAt?: unknown; protocolVersion?: unknown; instanceId?: unknown;
    };
    const pid = typeof raw.pid === 'number' ? raw.pid : null;
    let running = false;
    if (pid !== null) {
      try { process.kill(pid, 0); running = true; } catch (error) { running = (error as NodeJS.ErrnoException).code === 'EPERM'; }
    }
    return { running, pid, startedAt: raw.startedAt ?? null, protocolVersion: raw.protocolVersion ?? null, instanceId: raw.instanceId ?? null };
  } catch (error) {
    return { running: false, descriptor: (error as NodeJS.ErrnoException).code ?? 'unreadable' };
  }
}

/** Facts for `summary.json`; every probe is bounded so a hung service cannot block the export. */
async function buildRuntimeSummary(): Promise<Record<string, unknown>> {
  const profile = appProfile;
  const [profileDiagnostics, sqlite, terminalDaemon, localCliTools, updater] = await Promise.all([
    collectSection(() => diagnoseProfile(profileRoot, paths.backups)),
    collectSection(async () => (profile
      ? { open: true, readOnly: profile.readOnly, probe: await profile.probe(), fatal: persistenceFatal }
      : { open: false, fatal: persistenceFatal })),
    collectSection(terminalDaemonStatus),
    collectSection(() => localTools.list()),
    collectSection(() => ({ state: runtimeProbes.updater?.() ?? null, lastAttempt: readUpdateAttempt(paths.updateState) })),
  ]);
  return {
    app: { name: APP_NAME, version: app.getVersion(), packaged: app.isPackaged, uptimeSec: Math.round(process.uptime()) },
    versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, v8: process.versions.v8 },
    os: { platform: process.platform, release: release(), arch: process.arch, locale: app.getLocale() },
    gpu: { health: readGpuHealth(paths.gpuHealth), featureStatus: await collectSection(() => app.getGPUFeatureStatus()) },
    diagnoseProfile: profileDiagnostics,
    sqlite,
    terminalDaemon,
    localCliTools,
    updater,
    shutdown: quitting ? shutdownPhases.snapshot() : null,
  };
}

async function exportRuntimeBundle(destination: string) {
  await Promise.allSettled([mainLog.flush(), rendererLog.flush(), breadcrumbs.flush()]);
  const result = await exportRuntimeDiagnostics({
    destination,
    logsDir: paths.logs,
    crashDumpsDir: paths.crashDumps,
    summary: await buildRuntimeSummary(),
  });
  mainLog.info('diagnostics', 'runtime bundle exported', { logs: result.logs.length, skipped: result.skipped.length, crashDumps: result.crashDumps });
  return result;
}

/** Asks for a folder, writes the redacted bundle and reveals it; null when cancelled. */
async function exportRuntimeBundleInteractive(parent: BrowserWindow | null): Promise<{ dir: string } | null> {
  const options: Electron.OpenDialogOptions = { title: '选择诊断包导出位置', properties: ['openDirectory', 'createDirectory'] };
  const picked = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
  if (picked.canceled || !picked.filePaths[0]) return null;
  const result = await exportRuntimeBundle(picked.filePaths[0]);
  shell.showItemInFolder(result.summaryFile);
  return { dir: result.dir };
}

const gotLock = app.requestSingleInstanceLock();
if (gotLock) {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (platformReady && app.isReady()) {
      createWindow();
    }
  });
} else {
  app.quit();
}

type StartupChoice = 'retry' | 'quit' | 'again';

type AskOptions = { message: string; detail: string; buttons: string[]; type?: 'info' | 'warning' | 'error' | 'question'; confirm?: boolean; title?: string };

/** The last button cancels. Confirmations of a change default to it, so a stray Enter changes nothing. */
async function askIndex(options: AskOptions) {
  const cancelId = options.buttons.length - 1;
  const { response } = await dialog.showMessageBox({
    type: options.type ?? 'warning', title: options.title ?? 'AhaStudio', message: options.message, detail: options.detail,
    buttons: options.buttons, defaultId: options.confirm ? cancelId : 0, cancelId, noLink: true,
  });
  return response;
}

async function ask(options: AskOptions) {
  return options.buttons[await askIndex(options)];
}

async function exportStartupDiagnostics(diagnostics: ProfileDiagnostics, error?: StartupError) {
  const picked = await dialog.showOpenDialog({ title: '选择导出位置', properties: ['openDirectory', 'createDirectory'] });
  if (picked.canceled || !picked.filePaths[0]) return;
  try {
    await Promise.allSettled([mainLog.flush(), rendererLog.flush(), breadcrumbs.flush()]);
    const dir = await exportDiagnostics({ diagnostics, error, destination: picked.filePaths[0],
      versions: { app: app.getVersion(), electron: process.versions.electron, node: process.versions.node },
      runtimeLogs: { logsDir: paths.logs } });
    shell.showItemInFolder(join(dir, 'diagnostics.json'));
  } catch (err) {
    dialog.showErrorBox('导出失败', err instanceof Error ? err.message : String(err));
  }
}

function openDataFolder() {
  const target = [paths.profile, paths.profiles].find(dir => existsSync(dir)) ?? paths.userData;
  void shell.openPath(target);
}

/** Lets the person pick a backup generation (this Profile's or any folder) and switches it in. */
async function restoreFromBackupAtStartup(diagnostics: ProfileDiagnostics): Promise<boolean> {
  const updateCtx = describeUpdateContextForStartupRecovery(paths.updateState, app.getVersion());
  const orderedBackups = [...diagnostics.backups].sort((a, b) => {
    if (updateCtx?.backupId && a.id === updateCtx.backupId) return -1;
    if (updateCtx?.backupId && b.id === updateCtx.backupId) return 1;
    return b.createdAt - a.createdAt;
  });
  const shown = orderedBackups.slice(0, 3);
  const label = (b: (typeof shown)[number]) => {
    const prefix = updateCtx?.backupId && b.id === updateCtx.backupId ? '更新前自动备份 · ' : '';
    return `${prefix}${new Date(b.createdAt).toLocaleString()}${b.complete ? '' : '（不完整）'}`;
  };
  const buttons = [...shown.map(label), '选择备份文件夹…', '取消'];
  // Two generations of the same second share a label: pick by button index, never by text.
  const index = await askIndex({
    type: 'question', message: '从备份恢复',
    detail: (updateCtx ? `${updateCtx.note}\n\n` : '')
      + (shown.length ? '选择一个备份，或选择其他位置的备份文件夹（包含 manifest.json）。' : '此工作区下没有找到备份。请选择备份文件夹（包含 manifest.json）。')
      + BACKUP_SCOPE_NOTE,
    buttons,
  });
  const generationDir = index === shown.length ? await pickBackupFolder() : shown[index]?.dir;
  if (!generationDir) return false;
  let manifest: BackupManifest;
  try { manifest = await verifyBackup(generationDir); } catch (err) {
    dialog.showErrorBox('备份无效', restoreError(err));
    return false;
  }
  if (!await confirmRestore(manifest, ask, false)) return false;
  try {
    const result = await restoreAtStartup({ generationDir, profilesRoot: paths.profiles, profileRoot, openProfile, confirmed: manifest, allowIncomplete: !manifest.complete });
    console.info('[profile] restored backup generation', result.manifest.id, 'previous Profile kept at', result.preservedAs);
    return true;
  } catch (err) {
    dialog.showErrorBox('恢复失败', restoreError(err));
    return false;
  }
}

async function recoverAtStartup(result: Exclude<StartupResult<unknown>, { kind: 'opened' }>): Promise<StartupChoice> {
  const restore = '从备份恢复…', exportLabel = '导出诊断与数据库副本…', folder = '打开数据目录', quit = '退出';
  const text = describeStartup(result.kind === 'newer' ? 'newer' : result.problem);
  const error = result.kind === 'failed' ? result.error : undefined;
  const updateCtx = describeUpdateContextForStartupRecovery(paths.updateState, app.getVersion());
  const updatePrefix = updateCtx ? `${updateCtx.note}\n\n` : '';
  const detail = error
    ? `${updatePrefix}${text.detail}\n\n${error.code ? `[${error.code}] ` : ''}${error.message}`
    : `${updatePrefix}${text.detail}`;
  const actions = result.kind === 'newer' ? [exportLabel, folder, quit]
    : result.problem === 'upgrade-failed' ? ['重试升级', '整组回滚到升级前', restore, exportLabel, folder, quit]
      : ['busy', 'permission', 'disk-full', 'io'].includes(result.problem) ? ['重试', exportLabel, folder, quit]
        : [restore, '重试', exportLabel, folder, quit];
  const choice = await ask({ type: result.kind === 'newer' ? 'info' : 'error', message: text.message, detail, buttons: actions });
  if (choice === quit) return 'quit';
  if (choice === exportLabel) await exportStartupDiagnostics(result.diagnostics, error);
  else if (choice === folder) openDataFolder();
  else if (choice === restore) return await restoreFromBackupAtStartup(result.diagnostics) ? 'retry' : 'again';
  else if (choice === '整组回滚到升级前') {
    const confirm = await ask({ message: '把两个数据库整组回滚到升级前？',
      detail: '会用升级前自动备份的两个数据库替换当前数据库；升级留下的数据库移到 upgrade/failed-* 保留，不会删除。', buttons: ['回滚', '取消'], confirm: true });
    if (confirm === '回滚') {
      try {
        const rolled = await rollbackUpgradeAtStartup(profileRoot, rollbackUpgrade);
        console.info('[profile] upgrade rolled back', rolled.result);
        await ask({ type: 'info', message: rolled.notice.message, detail: rolled.notice.detail, buttons: ['退出'] });
        return rolled.next;
      } catch (err) {
        dialog.showErrorBox('回滚失败', err instanceof Error ? err.message : String(err));
      }
    }
  }
  return choice === exportLabel || choice === folder ? 'again' : 'retry';
}

/** Opens the Profile, asking the person how to proceed only when startup is blocked. */
async function openProfileAtStartup() {
  for (;;) {
    const result = await startProfile({ profilesRoot: paths.profiles, profileRoot, backupsRoot: paths.backups, open: openProfile });
    if (result.kind === 'opened') {
      if (result.restored.applied) console.info('[profile] restored backup generation', result.restored.generation, 'previous Profile kept at', result.restored.preservedAs);
      return { profile: result.profile, created: result.created };
    }
    if (quitting) return undefined;
    const next = await recoverAtStartup(result);
    if (next === 'quit' || quitting) return undefined;
  }
}

async function startApp() {
  const started = await openProfileAtStartup();
  if (!started) {
    if (!quitting) app.quit();
    return;
  }
  const { profile } = started;
  appProfile = profile;
  profile.onFatalFailure((error) => {
    const code = String((error as { code?: unknown }).code ?? 'UNKNOWN');
    persistenceFatal = { at: Date.now(), code, message: error.message };
    recordCrashBreadcrumb({ kind: 'persistence-fatal', severity: 'fatal', message: `${code}: ${error.message}`, detail: error }, { sync: true });
    mainLog.fatalSync('persistence', 'Profile storage worker failed; later writes will fail until restart', error);
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(PERSISTENCE_FATAL_CHANNEL, persistenceFatal);
    }
  });
  if (quitting) return;
  const db = profile.appState;
  const memoryRoot = paths.memory;
  const workspace = await installWorkspaceState(db);
  if (!await installSettings(db)) dialog.showErrorBox('无法解密语音凭据', '已保留原密文，请在设置中重新配置。');
  if (started.created) {
    // Only a Profile this run created opens the quick start; a failed write just leaves it closed.
    await onboarding.profileCreated().catch((error) => console.warn('[onboarding] could not record first start:', error));
  }
  await initializeMemoryState(db, memoryRoot);
  const deferred = new Set<string>();
  const conflicts = await recoverMemory(db, memoryRoot, async (file, missing) => {
    if (quitting) return false;
    const choice = await askIndex({
      message: '记忆文件与上次未完成的写入冲突',
      detail: `${file}\n${missing ? '文件已不存在。' : '文件已被外部修改。'}保留现状会放弃这次未确认的写入，不会覆盖文件或记录为已应用。继续暂停会在下次启动时再次询问，期间备份会标记为不完整。`,
      buttons: ['保留现状并恢复写入', '继续暂停'], confirm: true,
    });
    if (choice !== 0) deferred.add(file);
    return !quitting && choice === 0;
  });
  if (quitting) return;
  const changed = conflicts.filter(file => !deferred.has(file));
  if (changed.length) dialog.showErrorBox('记忆文件再次变化', `以下文件仍暂停写入，下次启动时会再次询问。\n${changed.join('\n')}`);
  registerAppProtocol();

  let roomAudio:RoomHost|undefined;
  const microphoneAllowed = (
    wc: Electron.WebContents | null,
    details: Electron.PermissionCheckHandlerHandlerDetails | Electron.MediaAccessPermissionRequest,
    requestingOrigin: string | undefined,
  ) => {
    if (
      !wc || wc !== mainWindow?.webContents || !details.isMainFrame || !details.requestingUrl ||
      !requestingOrigin || (roomAudio?.projectOpen && !roomAudio.recording)
    ) return false;
    const origin = trustedRendererOrigin(wc.getURL());
    return !!origin && trustedRendererOrigin(details.requestingUrl) === origin &&
      trustedRendererOrigin(requestingOrigin) === origin &&
      (details.securityOrigin === undefined || trustedRendererOrigin(details.securityOrigin) === origin) &&
      (!('embeddingOrigin' in details) || details.embeddingOrigin === undefined ||
        trustedRendererOrigin(details.embeddingOrigin) === origin);
  };
  session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    if (permission === 'media') {
      return details.mediaType === 'audio' && microphoneAllowed(wc, details, requestingOrigin);
    }
    if (permission === 'clipboard-read' || permission === 'clipboard-sanitized-write') {
      return details.isMainFrame && isTrustedRendererUrl(requestingOrigin);
    }
    return false;
  });

  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(permission === 'media' && 'mediaTypes' in details &&
      details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio' &&
      microphoneAllowed(wc, details, details.securityOrigin));
  });

  const agentStatusStore = new AgentStatusStore();
  agentHookServer = new AgentHookServer(agentStatusStore);
  try {
    agentHookServer.setPaneKeyFile(paths.paneKey);
  } catch (error) {
    console.warn('[orchestration] could not retain pane identities across restarts:', error);
  }
  agentHookServer.setEndpointFile(paths.hookEndpoint);

  try {
    await agentHookServer.start();
  } catch (error) {
    console.warn('[agent-hooks] loopback server failed to start:', error);
  }

  const ipcCtx: IpcContext = {
    liveWindow: () => (!installingUpdate && mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
    getCurrentCwd: () => currentCwd,
    daemon: {
      dataDir: paths.terminalDaemon,
      runtimePath: process.execPath,
    },
    userDataDir: () => paths.runtime,
    profileUserDataDir: () => paths.userData,
    agentStatusStore,
    agentHookEnv: (ptyId) => agentHookServer?.envForPane(ptyId) ?? { AHA_TERMINAL_ID: ptyId },
  };

  const setup = new WorktreeSetup(db, async (message, detail, action) => {
    const win = ipcCtx.liveWindow();
    if (!win) return false;
    const answer = await dialog.showMessageBox(win, {
      type: 'warning', message, detail, buttons: ['取消', action], defaultId: 0, cancelId: 0,
    });
    return answer.response === 1;
  });
  installWorktreeSetup(setup);
  const shellPtyCtrl = registerShellPtyIpc(ipcCtx);
  let artifactHost: ArtifactViewHost | undefined;
  const validateArtifact = async ({instanceId,token}:{instanceId:string;token:string}) =>
    !!artifactHost && artifactHost.validatePacket(instanceId, token);
  disposeAgentIpc = registerAgentIpc(ipcCtx, {
    validateArtifact,
    store: agentStatusStore,
    hookServer: agentHookServer,
    sendInput: shellPtyCtrl.sendInput,
  }).dispose;
  disposeActivityIpc = registerActivityIpc(ipcCtx).dispose;

  const { launchCodexPilot } = await import('./orchestration/codex-app-server-pilot.js');
  const { DriverRegistry, nativeDriverEntries } =
    await import('./agent-drivers/driver-registry.js');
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
  const { RuntimeSwarms } = await import('./workstream/runtime-swarms.js');
  const { SwarmService } = await import('./swarm/swarm-service.js');
  const { swarmControlMount } = await import('./swarm/swarm-http.js');
  const { AgentControlPlaneServer } = await import('./agent-runtime/control-plane.js');
  const { AgentAdmission } = await import('./agent-runtime/admission.js');
  const { FileOverlapTracker } = await import('./agent-runtime/file-overlap.js');
  const { AgentTokenTable } = await import('./agent-runtime/token-table.js');
  const { agentMcpEnv } = await import('./agent-runtime/driver-launcher.js');
  // U2: one loopback control-plane endpoint, one token table and one MCP server for every agent.
  const controlPlane = new AgentControlPlaneServer();
  const agentTokens = new AgentTokenTable();
  registerSecretProvider(() => agentTokens.redactionSecrets());
  // Probes Git off the main thread before a sub-agent launch, so the synchronous fallback in
  // workerGitEnvironment only ever sees a warm cache.
  const prepareAgentLaunch = ({ cwd }: { cliId: string; cwd: string }) => prepareWorkerGitEnvironment(cwd, paths.runtime)
    .then(() => undefined, (error: unknown) => {
      mainLog.warn('worker-git', 'Git environment probe failed before an agent launch', error);
      throw error;
    });
  const { MEMORY_READ, MEMORY_WRITE_TOOLS, createBrainMcp, withBrainApproval } = await import('./project-brain-mcp.js');
  const { createSwarmDriverLauncher } = await import('./swarm/swarm-drivers.js');
  const { SWARM_TOOL_NAMES } = await import('./swarm/swarm-permissions.js');
  const { SwarmCoordinatorWakes, buildSwarmCoordinatorInstructions, buildSwarmLobbyInstructions, reviveCoordinatorWake } = await import('./swarm/swarm-coordinator.js');
  // Late-bound: the conversation generation recorded with each persisted wake (AgentSessionManager is created further down).
  let agentSessionGeneration: ((sessionId: string) => string | null) | null = null;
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
  // External node cannot read inside app.asar, so the stateless agent MCP server runs from runtime/.
  const agentMcpServerPath = (() => {
    const source = join(__dirname, 'agent-runtime', 'agent-mcp-server.cjs');
    try {
      const target = join(paths.agentRuntime, 'agent-mcp-server.cjs');
      const text = readFileSync(source, 'utf8');
      if (!existsSync(target) || readFileSync(target, 'utf8') !== text) {
        mkdirSync(paths.agentRuntime, { recursive: true });
        writeFileSync(target, text, 'utf8');
      }
      return target;
    } catch (error) {
      console.warn('[agent-runtime] failed to stage the agent MCP server:', error);
      return source;
    }
  })();
  const mcpServerReady = () => existsSync(agentMcpServerPath);
  const SWARM_CLIS = ['codex', 'claude', 'antigravity', 'grok', 'pi'] as const;
  // Same answer as settings and the launch menus: the CLI can start as a desktop process.
  const swarmAvailableClis = (): string[] => SWARM_CLIS.filter((cli) => localTools.get(cli).launch !== null);
  const swarmChangeListeners = new Set<(swarmId: string, reason: string) => void>();
  const swarmTimelineListeners = new Set<(change: import('./orchestration/worker-timeline.js').WorkerTimelineChange) => void>();
  let swarmWakes: InstanceType<typeof SwarmCoordinatorWakes> | null = null;

  // One runtime.db for conversations, Workstreams and both Swarm coordination modes.
  const { WorkstreamStore } = await import('./workstream/workstream-store.js');
  const { WorkstreamService } = await import('./workstream/workstream-service.js');
  const { WorkstreamAgentModels } = await import('./workstream/workstream-agent-models.js');
  const { workstreamControlMount } = await import('./workstream/workstream-http.js');
  const { WORKSTREAM_TOOL_NAMES } = await import('./workstream/workstream-permissions.js');
  const {
    buildWorkstreamOrchestratorInstructions, canServeAsOrchestrator, createWorkstreamDriverLauncher,
  } = await import('./workstream/workstream-agent-runner.js');
  const { registerWorkstreamIpc, resolveWorkstreamWorkspace } = await import('./ipc/workstream.js');
  const {
    shutdownAgentPlatform,
    WorkstreamSessionSync,
  } = await import('./workstream/workstream-session-sync.js');
  const { inspectGitRepo } = await import('./git/git-service.js');
  // Late-bound: the Orchestrator conversations live in AgentSessionManager, created further down.
  let workstreamSessions: {
    turn: (sessionId: string) => { origin: 'person' | 'system'; startedAt: number; prompt: string } | null;
    wake: (sessionId: string, prompt: string) => Promise<import('./orchestration/agent-session-driver.js').TurnDelivery>;
    prepare: (sessionId: string, signal: AbortSignal) => Promise<import('./agent-runtime/wake-queue.js').WakePrepareResult>;
    busy: (sessionId: string) => boolean;
    maintenance: import('./workstream/workstream-rollover.js').RolloverSessionPort;
  } | null = null;
  const workstreamTimelineListeners = new Set<(change: import('./orchestration/worker-timeline.js').WorkerTimelineChange) => void>();
  const workstreamStore = new WorkstreamStore({ db: profile.orchestration, rootDir: () => profileRoot });
  // P4: crash reconciliation of receipts, wakes and the outbox runs before any record is loaded into memory.
  const { RuntimeDeliveryLedger } = await import('./workstream/runtime-delivery-ledger.js');
  const deliveryLedger = new RuntimeDeliveryLedger(workstreamStore);
  const deliveryReport = await deliveryLedger.recover();
  if (deliveryReport.restored || deliveryReport.wakes.unknown.length || deliveryReport.outbox.unknown.length || deliveryReport.outbox.cancelled.length) {
    console.info('[delivery] recovery', JSON.stringify(deliveryReport));
  }
  systemWakes.attachJournal(deliveryLedger.wakeJournal());
  const defaultOrchestratorCli = () => ['codex', 'claude', ...swarmAvailableClis()]
    .find((cli) => swarmAvailableClis().includes(cli) && canServeAsOrchestrator(cli)) ?? 'codex';
  await workstreamStore.load({ orchestratorCwd: app.getPath('home'), cliId: defaultOrchestratorCli() });
  let projectRoots: string[] | undefined;
  let checkLaunchPath: (() => void) | undefined;
  app.once('will-quit', workstreamStore.onChanged((id, reason) => {
    if (reason === 'state' || reason.startsWith('workstream:')) {
      projectRoots = undefined;
      checkLaunchPath?.();
    }
    if (reason === 'workstream:created' && workstreamStore.getWorkstream(id)?.repos.length)
      localTools.scheduleCliScan();
  }));
  void localTools.startEngineDiscovery(() => projectRoots ??= workstreamStore.listWorkstreams().flatMap(ws =>
    ws.repos.length ? ws.repos.map(repo => repo.rootPath) : ws.isDefault ? [] : [ws.orchestratorCwd]))
    .catch(() => console.warn('[local-tools] 本机程序启动检查未完成。'));
  // Both services are constructed before their shared session resolver. Delivery starts after wiring.
  const brainPrompt: import('./agent-runtime/brain-prompt.js').BrainPromptLoader = request => brain.prompt(request);
  // Auto memory (Orca-style MEMORY.md): written at once by agents and the person, undone from History.
  const memoryEnabled = () => swarmSettings().autoMemoryEnabled !== false;
  const [{ AutoMemory, USER_MEMORY_KEY }, { MemoryProjects }, { MemorySessionSync }, { MemoryTurnEnd }, { buildMemoryProtocol }] = await Promise.all([
    import('./project-brain/auto-memory.js'), import('./project-brain/memory-projects.js'), import('./project-brain/memory-session-sync.js'),
    import('./project-brain/memory-turn-end.js'), import('./agent-runtime/brain-prompt.js'),
  ]);
  let memoryTurnSince: (key: string) => number | null = () => null;
  const autoMemory = new AutoMemory(memoryRoot, { database: db, secrets: () => agentTokens.redactionSecrets(), turnSince: (key) => memoryTurnSince(key) });
  const memoryProjects = await MemoryProjects.open(db, Date.now, { userData: userDataRoot,
    resolveFolderRoot: cwd => workstreamStore.listWorkstreams().flatMap(ws => ws.repos)
      .filter(repo => (cwd === repo.rootPath || (() => { const rel = relative(repo.rootPath, cwd); return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); })()))
      .sort((a, b) => b.rootPath.length - a.rootPath.length)[0]?.rootPath ?? null,
  });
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
  // P2: every conversation and sub-agent timeline lives in runtime.db; no session JSON is read or written.
  const { TimelineJournal, DurableTimelines } = await import('./agent-runtime/timeline-journal.js');
  const { attachmentKey } = await import('./agent-runtime/attachment-gc.js');
  const sessionHistory = profile.history;
  // A turn still running in storage can never finish now: it is marked interrupted before anything reads it.
  await sessionHistory.recoverHistory({ now: Date.now() });
  let stoppingAgents = false;
  const timelineJournal = new TimelineJournal({
    port: sessionHistory,
    onPressure: paused => { if (!stoppingAgents) setAgentOutputPaused(paused); },
  });
  const [directSessionRows, workstreamAgentRows, swarmMemberRows] = await Promise.all([
    sessionHistory.historySessions({ kind: 'direct' }),
    sessionHistory.historySessions({ kind: 'workstream-agent', includeClosed: true }),
    sessionHistory.historySessions({ kind: 'swarm-member', includeClosed: true }),
  ]);
  const subAgentTimelines = new DurableTimelines(timelineJournal, sessionHistory, [...workstreamAgentRows, ...swarmMemberRows]);
  const attachmentsRoot = paths.attachments;
  // One admission table and one changed-file table for every sub-agent, Workstream or Swarm.
  const workspaceWriteMutex = new WorkspaceWriteMutex();
  const snapshotManager = new WorkspaceSnapshotManager(db, paths.snapshots, userDataRoot, Date.now,
    (root, run) => workspaceWriteMutex.snapshotExclusive(root, run));
  const agentAdmission = new AgentAdmission({
    writeMutex: workspaceWriteMutex,
    limits: () => {
      const scheduling = agentScheduling(swarmSettings());
      return { maxRunning: scheduling.maxRunningAgents, maxRunningPerCli: scheduling.maxRunningAgentsPerCli };
    },
  });
  const agentOverlaps = new FileOverlapTracker();
  const agentStallWarningMs = () => agentScheduling(swarmSettings()).agentStallWarningMinutes * 60_000;
  let workerStamp: ((cliId: string) => string | undefined) | undefined;
  let rememberDriverModels: ((cliId: string, models: CodexModelOption[], stamp?: string) => void) | null = null;
  const agentModels: InstanceType<typeof WorkstreamAgentModels> = new WorkstreamAgentModels({
    storage: db, global: () => swarmSettings().agentModels, customKinds: () => swarmSettings().taskKinds,
    models: (cliId): readonly CodexModelOption[] => (cliId === normalizeDriverId(cliId) ? agentSessions.providerModelList(normalizeDriverId(cliId)) : []),
    cooldown: (cliId) => agentAdmission.cooldown(cliId),
  });
  await agentModels.load();
  let roomControl: RoomCoordination | undefined;
  const workstreamService = new WorkstreamService({
    coordinatorAllowed: (id, session, tool, args) => roomControl?.check(id, session, tool, args) ?? true,
    dispatchPaused: (id, agentId) => {
      if (roomControl?.paused(id)) return true;
      const a = workstreamStore.getAgent(id, agentId);
      return !!a && !a.readOnly && a.workspaceMode === 'shared-folder' && !!roomControl?.writerBlocked(a.cwd);
    },
    finalizeTarget: async (caller, args, run) => {
      if (!roomControl?.owns(caller.workstreamId)) return run();
      const { root, consume } = await roomControl.confirmFinalize(caller.workstreamId, caller.sessionId, args);
      return workspaceWriteMutex.snapshotExclusive(root, async () => {
        const result = await run({ localCheckoutConsent: consume });
        const delivery = JSON.stringify([caller.workstreamId, result.integrationId, result.targetRef, args.verifiedOid]);
        if (result.status === 'target_dirty') roomAudio?.delivery(root, delivery, 'target_dirty');
        if (result.ok && result.status === 'finalized' && result.targetOid === args.verifiedOid)
          roomAudio?.delivery(root, delivery, 'finalized');
        return result;
      });
    },
    agentModels,
    admission: agentAdmission,
    snapshotManager,
    overlaps: agentOverlaps,
    stallWarningMs: agentStallWarningMs,
    assertDeletable: id => {
      if (ensuringOrchestrator.has(id) || agentSessions.list().some(s => s.workstreamId === id && s.sessionRole !== 'orchestrator')) {
        throw new Error('请先关闭工作流中的普通会话，并等待协调器启动完成。');
      }
    },
    closeOrchestrators: async id => {
      // A closed transport can leave a resident session and an unconfirmed process.
      for (const session of agentSessions.list()) {
        if (session.workstreamId === id && session.sessionRole === 'orchestrator') {
          await agentSessions.close(session.id, { requireExit: true });
        }
      }
    },
    drainTimelines: async (id) => {
      await timelineJournal.flush();
      subAgentTimelines.detachWorkstream(id);
    },
    brainPrompt,
    timelineHistory: subAgentTimelines,
    store: workstreamStore,
    wakeQueue: systemWakes,
    outbox: deliveryLedger.outbox(),
    orchestratorWakeGeneration: (_workstreamId, sessionId) => (sessionId ? agentSessionGeneration?.(sessionId) ?? null : null),
    endpointUrl: () => (controlPlane.listening ? controlPlane.url('workstream') : ''),
    tokens: agentTokens.scope('workstream'),
    // Same real AgentSessionManager session id everywhere: turn origin, busy, wakes and idle.
    getActiveTurnOrigin: (sessionId) => workstreamSessions?.turn(sessionId) ?? null,
    isOrchestratorBusy: (id, sessionId) => roomControl?.owns(id) ? roomControl.busy(id) : (roomControl?.busy(id) || (workstreamSessions?.busy(sessionId) ?? true)),
    deliverOrchestratorWake: async ({ workstreamId, sessionId, prompt, events }) => roomControl?.owns(workstreamId)
      ? roomControl.wake(workstreamId, prompt, events) : (workstreamSessions
      ? workstreamSessions.wake(sessionId, prompt)
      : { status: 'not_accepted', reason: 'Orchestrator 会话尚未就绪' }),
    prepareOrchestratorWake: async ({ workstreamId, sessionId, signal }) => roomControl?.owns(workstreamId)
      ? (roomControl.busy(workstreamId) ? { ready: false, reason: '等待讨论室空闲' } : { ready: true }) : (workstreamSessions
      ? workstreamSessions.prepare(sessionId, signal)
      : { ready: false, reason: 'Orchestrator 会话尚未就绪' }),
    launchDriver: withBrainApproval(createWorkstreamDriverLauncher({ userDataDir: paths.runtime, mcpServerPath: agentMcpServerPath, nodePath: requireMcpNode }), { propose: true }),
    prepareLaunch: prepareAgentLaunch,
    availableClis: swarmAvailableClis,
    onAgentTimelinePatch: (change) => {
      for (const listener of workstreamTimelineListeners) listener(change);
    },
    modelInputStamp: id => workerStamp?.(id),
    onDriverModels: (cliId, models, stamp) => rememberDriverModels?.(cliId, models, stamp),
    dormancySweepMs: 60_000,
    orchestratorMaintenance: () => workstreamSessions?.maintenance ?? null,
  });
  // Install a partial shutdown as soon as a service exists. A failed startup can
  // spend time in recovery dialogs and must not leave timers or writers running.
  const partial: Parameters<typeof shutdownAgentPlatform>[0] = {
    workstream: { service: workstreamService, store: workstreamStore }, endpoint: controlPlane,
  };
  let stopPartialSessions: (() => Promise<void>) | undefined;
  stopPlatform = async () => {
    stoppingAgents = true;
    setAgentOutputPaused(false);
    swarmWakes?.dispose();
    systemWakes.close();
    await Promise.allSettled([stopPartialSessions?.(), shutdownAgentPlatform(partial)]);
    await timelineJournal.close();
  };
  await workstreamService.recoverSpace();
  const orchestrationToggleDefaults = () => {
    const settings = swarmSettings();
    return { autoTeamForComplexTasks: workstreamAutoTeam(settings), autoCleanupAfterPublish: settings.swarmAutoCleanup !== false };
  };
  const workstreamAutonomyDefaults = (cliId?: string) => {
    const driver = normalizeDriverId(cliId ?? defaultOrchestratorCli());
    const resolved = resolveDriverPermission(driver, getAgentPermissions()).state;
    return {
      ...orchestrationToggleDefaults(),
      memberCeiling: snapshotRunningPermission({ permission: resolved, network: false }),
    };
  };
  // workstreamAutoTeam / swarmAutoCleanup map onto every Workstream's autonomy (I3: settings UI only).
  const syncWorkstreamAutonomy = () => {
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
      // Let the current synchronous mutation stage all its edits before publishing to IPC.
      queueMicrotask(() => {
        void workstreamStore.flushDurable().then(() => {
          for (const listener of swarmChangeListeners) listener(swarmId, reason);
        }).catch(error => console.warn('[swarm] change publication failed:', error));
      });
    },
    onMemberTimeline: (change: import('./orchestration/worker-timeline.js').WorkerTimelineChange) => {
      for (const listener of swarmTimelineListeners) listener(change);
    },
    coordinatorTurn: (sessionId: string) => swarmSessionHost?.turn(sessionId) ?? null,
  };
  let swarmOwnerSessions: ((sessionId: string) => string | null) | null = null;
  const swarmStore = new RuntimeSwarms({
      dispatchPaused: id => !!roomControl?.swarmPaused(id),
      store: workstreamStore,
      ownerFor: (session) => {
        const nested = workstreamStore.listWorkstreams().find((ws) => ws.swarmSessionIds.includes(session.id));
        if (nested) return nested.id;
        const owner = session.coordinatorSessionId ? swarmOwnerSessions?.(session.coordinatorSessionId) : null;
        return owner && workstreamStore.getWorkstream(owner) ? owner : workstreamStore.getDefaultWorkstreamId();
      },
      taskForSwarm: (workstreamId, swarmId) => workstreamService?.tasks.listTasks(workstreamId).find((t) => t.swarmSessionId === swarmId) ?? null,
  });
  await swarmStore.hydrate();
  const swarmService = new SwarmService({
    brainPrompt,
    outbox: deliveryLedger.outbox(),
    store: swarmStore,
    launchDriver: withBrainApproval(createSwarmDriverLauncher({ userDataDir: paths.runtime, mcpServerPath: agentMcpServerPath, nodePath: requireMcpNode })),
    prepareLaunch: prepareAgentLaunch,
    endpointUrl: () => controlPlane.url('swarm'),
    tokens: agentTokens.scope('swarm'),
    availableClis: swarmAvailableClis,
    memberModel: (swarmId, request, refuse) => {
      try {
        return agentModels.resolve(workstreamService.bridge.workstreamForSwarm(swarmId) ?? swarmStore.ownerOf(swarmId), 'swarm', request, '', refuse);
      } catch (error) {
        throw new OrchestrationError('operation_rejected', error instanceof Error ? error.message : String(error));
      }
    },
    memberModelGuidance: (swarmId) => agentModels.guidance(workstreamService.bridge.workstreamForSwarm(swarmId) ?? swarmStore.ownerOf(swarmId)),
    ...workstreamService.swarmHooks(swarmDownstream),
    startFromLobby: (sessionId, input) => {
      if (!swarmSessionHost) throw new Error('Swarm 当前不可用');
      return swarmSessionHost.start(sessionId, input);
    },
    autoCleanup: () => swarmSettings().swarmAutoCleanup !== false,
    admission: agentAdmission,
    snapshotManager,
    userData: userDataRoot,
    overlaps: agentOverlaps,
    modelInputStamp: id => workerStamp?.(id),
    onDriverModels: (cliId, models, stamp) => rememberDriverModels?.(cliId, models, stamp),
    history: subAgentTimelines,
    historyOwner: (swarmId) => workstreamService?.bridge.workstreamForSwarm(swarmId) ?? swarmStore.ownerOf(swarmId),
  });
  partial.swarm = swarmService;
  partial.swarmStore = swarmStore;
  const brainDeps: import('./project-brain-host.js').BrainHostDeps = {
    root: memoryRoot, sessions: { list: () => agentSessions.list() },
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
    subAgentNoted: (session, note) => { if (session.agentId) workstreamService?.noteAgentMemoryUpdate(session.agentId, note); },
    changed: (key) => notifyMemoryChanged(key),
  }, workstreamService ?? undefined);
  brainPrompt.correction = brain.prompt.correction;
  brainPrompt.recall = brain.prompt.recall;
  brainPrompt.reset = brain.prompt.reset;
  brainPrompt.prepare = brain.prompt.prepare;
  // P4: tool calls carrying a mutation id execute at most once per caller (receipts in runtime.db).
  controlPlane.useReceipts(deliveryLedger.receipts());
  controlPlane.mount(brain.extend(swarmControlMount(swarmService)));
  controlPlane.mount(brain.extend(workstreamControlMount(workstreamService)));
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
  workstreamService.attachSwarm(swarmService);
  syncWorkstreamAutonomy();
  await workstreamStore.flushDurable();
  const offWorkstreamSettings = onOrchestrationSettingsChanged(() => {
    syncWorkstreamAutonomy();
    void agentModels.pruneKinds()
      .then((changed) => { for (const id of changed) if (workstreamStore.getWorkstream(id)) workstreamStore.notifyChanged(id, 'agent-models'); })
      .catch((error: unknown) => console.warn('[workstream] settings of a deleted task kind were kept:', error));
  });
  const workstreamMcp = (sessionId: string, workstreamId: string) => {
    if (!mcpServerReady()) throw new Error('协作服务组件缺失，请重新安装 AhaStudio。');
    const node = requireMcpNode();
    if (!workstreamService) throw new Error('Workstream 服务尚未就绪');
    roomControl?.bind(workstreamId, sessionId);
    const credentials = workstreamService.orchestratorCredentials(workstreamId, sessionId);
    return {
      serverPath: agentMcpServerPath, command: node, args: [agentMcpServerPath],
      env: agentMcpEnv(credentials),
      requiredTool: 'CreateTask', approvedTools: [...WORKSTREAM_TOOL_NAMES.filter(name=>name!=='OfficeEdit' || roomControl?.offersOffice({id:workstreamId,session:sessionId})), MEMORY_READ, ...MEMORY_WRITE_TOOLS], secrets: [credentials.token],
    };
  };
  // One token per main conversation: lobby until a Swarm binds it, then that Swarm's coordinator.
  const swarmCoordinatorMcp = (sessionId: string) => {
    if (!mcpServerReady()) throw new Error('协作服务组件缺失，请重新安装 AhaStudio。');
    const node = requireMcpNode();
    const credentials = swarmService.sessionCredentials(sessionId);
    return {
      serverPath: agentMcpServerPath, command: node, args: [agentMcpServerPath],
      env: agentMcpEnv(credentials),
      requiredTool: 'start_swarm', approvedTools: ['start_swarm', ...SWARM_TOOL_NAMES, MEMORY_READ, ...MEMORY_WRITE_TOOLS], secrets: [credentials.token],
    };
  };
  const brainOnlyMcp = (sessionId: string) => {
    if (!mcpServerReady()) throw new Error('协作服务组件缺失，请重新安装 AhaStudio。');
    const node = requireMcpNode();
    const credentials = brainPlane.credentials(sessionId);
    return {
      serverPath: agentMcpServerPath, command: node, args: [agentMcpServerPath],
      env: agentMcpEnv(credentials),
      // Memory is optional: a missing tool never blocks a plain conversation, but warm it briefly before Turn 1.
      requiredTool: null, warmTool: MEMORY_READ, approvedTools: [MEMORY_READ, ...MEMORY_WRITE_TOOLS], secrets: [credentials.token],
    };
  };
  const { AgentSessionManager } = await import('./orchestration/agent-session-manager.js');
  const { registerAgentSessionsIpc } = await import('./ipc/agent-sessions.js');
  const { driverCapabilities } = await import('./agent-drivers/driver-capabilities.js');
  // Codex keeps its own app-server pilot (catalog, history, orchestration); the rest are ACP or Pi.
  const driverRegistry = new DriverRegistry([
    {
      id: 'codex', label: 'Codex', command: 'codex', capabilities: driverCapabilities('codex'),
      launch: (sessionId, cwd, events, { swarmId, swarmLobby, workstreamId, brainMcp, env }) => {
        const userEnv = env && Object.keys(env).length ? { env } : {};
        if (workstreamId) {
          const { serverPath, env: mcpEnv, requiredTool, approvedTools, secrets } = workstreamMcp(sessionId, workstreamId);
          return launchCodexPilot({ cwd, events, ...userEnv, mcp: { serverPath, env: mcpEnv, requiredTool, approvedTools, secrets } });
        }
        if (swarmId || swarmLobby) {
          const { serverPath, env: mcpEnv, requiredTool, approvedTools, secrets } = swarmCoordinatorMcp(sessionId);
          return launchCodexPilot({ cwd, events, ...userEnv, mcp: { serverPath, env: mcpEnv, requiredTool, approvedTools, secrets } });
        }
        if (brainMcp) {
          const { serverPath, env: mcpEnv, requiredTool, warmTool, approvedTools, secrets } = brainOnlyMcp(sessionId);
          return launchCodexPilot({ cwd, events, ...userEnv, mcp: { serverPath, env: mcpEnv, requiredTool, warmTool, approvedTools, secrets, optional: true } });
        }
        return launchCodexPilot({ cwd, events, ...userEnv });
      },
    },
    ...nativeDriverEntries({
      runtimeDir: paths.agentRuntime,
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
          const { command, args, env, requiredTool, warmTool, approvedTools, secrets } = brainOnlyMcp(sessionId);
          return { command, args, env, requiredTool, warmTool, approvedTools, secrets };
        }
        throw new Error('协调 MCP 只能挂载到 Swarm 或 Workstream 会话');
      },
    }),
  ]);
  /** The Workstream a session orchestrates (only Orchestrator conversations, only while Workstreams are on). */
  const workstreamOfSession = (sessionId: string): string | null => {
    if (!workstreamService) return null;
    const info = agentSessions.list().find((entry) => entry.id === sessionId);
    return info?.sessionRole === 'orchestrator' ? info.workstreamId ?? null : agentSessions.roomWorkstream(sessionId) ?? null;
  };
  const roomWriters = new Set<string>();
  let catalogChecks: ReturnType<typeof registerLocalToolsIpc>['checks'] | undefined;
  const catalogEpoch = new Map<LocalCliId, string>();
  const modelStamp = (provider: LocalCliId, programId: string | undefined, version: string | null | undefined, env: Record<string,string>) =>
    catalogStamp(programId, version, localTools.pathIdentity(), env, process.env,
      [catalogEpoch.get(provider), provider === 'codex' ? codexLoginStamp(env)?.stamp : undefined]);
  const inputStamp = (provider: LocalCliId, worker = false) => {
    const tool = localTools.get(provider);
    const checked = catalogChecks?.snapshot([provider])[0];
    const version = checked?.programId === tool.programId && checked?.version.phase === 'done'
      ? checked.version.issue ? undefined : checked.version.version
      : tool.verifiedVersion?.version;
    return modelStamp(provider, tool.programId, version, worker ? {} : safeCliEnvOverlay(getCliEnv(provider)));
  };
  // Passive reads (including restored SQLite rows) cannot establish continuity.
  // Only a completed, same-process Codex check can issue a workbench cache stamp.
  let workbenchProof: { inputStamp: string; contextId: string; cacheKey: string } | undefined;
  const agentSessions: InstanceType<typeof AgentSessionManager> = new AgentSessionManager({
    roomAccountCheck: (expected, cwd) => (read, home) => roomAuth.confirm(expected, cwd, currentCodexSession, read, home, 'dispatch'),
    roomCatalogKey: (provider, cwd) => roomCatalog.identity(provider, cwd),
    roomModelsOpened: (provider, cwd, key, models) => roomCatalog.observe(provider, cwd, key, models),
    onRoomCoordinator: info => workstreamSessionSync.onRoomTurn(info),
    allowWorkbench: async (id, interactive) => {
      const owned = roomControl?.owns(id);
      await roomControl?.workbench(id, interactive);
      if (owned) {
        const sessionId = orchestratorSessionFor(id);
        if (sessionId) roomControl?.rebindTeams(id, sessionId);
        systemWakes.notifySessionIdle(id);
      }
    },
    prepareCrop:async ({instanceId,token},cwd)=>{
      const packet=artifactHost?.evidenceService.getActivePacket(instanceId);
      if(!packet||packet.token!==token)throw Error('选区已变化');
      if(!['native-window','mobile-simulator'].includes(packet.artifact.kind))return;
      if(packet.workspace.rootPath!==cwd || !artifactHost?.ownsRoom(instanceId))throw Error('来源已失效');
      return temporaryCrop(packet);
    },
    validateArtifact,
    brainPrompt,
    beginDirectFolderTurn: async ({ sessionId, cwd, turnKey, readOnly, expectedSnapshotId }) => {
      if (readOnly) return null;
      if (roomControl?.writerBlocked(cwd)) throw Error('旧写进程尚未退出或上轮结果未知，请先在代理页核查。');
      const inspected = await inspectWorkspaceDirectory(cwd, { checkSelectable:true,userData: userDataRoot });
      if (!inspected.ok) throw new Error(inspected.error);
      return directSnapshotTurn(snapshotManager,workspaceWriteMutex,inspected.cwd,sessionId,turnKey,expectedSnapshotId);
    },
    launch: (sessionId, cwd, events, options) => {
      const cliEnv = options.executionScope === 'direct' ? safeCliEnvOverlay(getCliEnv(normalizeDriverId(options.provider))) : undefined;
      const merged = cliEnv && Object.keys(cliEnv).length ? { ...options, env: cliEnv } : options;
      return driverRegistry.launch(sessionId, cwd, events, merged);
    },
    agentPermissions: () => getAgentPermissions(),
    isRoot: () => typeof process.getuid === 'function' && process.getuid() === 0,
    swarmInstructions: (_sessionId, swarmId) =>
      buildSwarmCoordinatorInstructions(swarmService.requireSession(swarmId), swarmAvailableClis(), '', swarmService.memberModelGuidance(swarmId)),
    // One idle signal for Swarm coordinators and Workstream Orchestrators, routed by who owns the session.
    onGitRefresh: cwd => notifyGitRefresh(ipcCtx, cwd),
    onSessionIdle: (sessionId) => {
      const workstreamId = workstreamOfSession(sessionId);
      if (workstreamId && roomControl?.owns(workstreamId)) roomControl.idle(workstreamId);
      else if (workstreamId && workstreamService) workstreamService.notifySessionIdle(workstreamId);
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
          roomPhase: agentSessions.roomCoordinator(_sessionId),
          availableClis: swarmAvailableClis(), tasks: workstreamService.tasks.listTasks(ws.id), setupNotes: workstreamService.setupNotes(ws.id),
          memoryEnabled: memoryEnabled(), modelGuidance: agentModels.guidance(ws.id),
        });
      },
      subAgentModelGuidance: (workstreamId: string) => agentModels.guidance(workstreamId),
      coordinatorModel: (workstreamId: string, provider: string) => agentModels.coordinator(workstreamId, provider),
    } : {}),
    // Only mount lobby MCP when the local Swarm endpoint and node are actually available, so a
    // failed Swarm startup never breaks plain conversations.
    swarmLobby: () => swarmEndpointReady && mcpServerReady() && Boolean(localTools.nodePath()) && plainConversationAutoTeam(swarmSettings()),
    swarmLobbyInstructions: () => buildSwarmLobbyInstructions(swarmAvailableClis()),
    // Same guard as the lobby: without the endpoint or node the conversation simply runs without memory tools.
    brainMcp: () => swarmEndpointReady && mcpServerReady() && Boolean(localTools.nodePath()) && memoryEnabled(),
    brainInstructions: () => buildMemoryProtocol('direct'),
    modelCache: {
      initial: await db.readModels(true),
      inputStamp: provider => provider === 'codex' ? verifiedCodexStamp() : inputStamp(provider),
      save: (provider, models, inputStamp) => db.saveModels({ provider, models, inputStamp }),
    },
    history: {
      journal: timelineJournal, port: sessionHistory, sessions: directSessionRows,
      attachmentKey: (path) => attachmentKey(attachmentsRoot, path),
    },
    flushOrchestration: async (id, dispatchOrchestrator) => {
      await workstreamStore.flushWorkstreamDurable(id);
      const ws = workstreamStore.getWorkstream(id);
      if (!ws || workstreamService.isDeleting(id)) throw new Error('工作流正在删除。');
      if (dispatchOrchestrator) {
        const agent = workstreamStore.getAgent(id, ws.orchestratorAgentId);
        if (agent?.lastOutcomeUnknown || agent?.status !== 'running') throw new Error('协调器未就绪或上轮结果未知，请先核对。');
      }
    },
    defaultWorkstreamId: () => workstreamStore.getActiveWorkstreamId() ?? workstreamStore.getDefaultWorkstreamId(),
    // A turn that edited its memory file with its own tools gets the record's turn end (put back, keep out, attribute).
    // Returned so the session's next turn reads memory only after it (bounded).
    onTurnEnded: (sessionId, turn) => (memoryEnabled() ? memoryTurnEnd.end(sessionId, turn) : null),
  });
  agentSessionGeneration = (sessionId) => agentSessions.wakeGeneration(sessionId);
  // Sandboxed workers inherit the host environment, without direct-session overrides.
  workerStamp = id => id === 'pi' || id === 'claude' ? inputStamp(id, true) : undefined;
  rememberDriverModels = (cliId, models, stamp) => {
    if ((AGENT_DRIVER_IDS as readonly string[]).includes(cliId)) {
      agentSessions.rememberModels(cliId as AgentDriverId, models, stamp);
    }
  };
  stopPartialSessions = () => agentSessions.dispose();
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
    prepare: (sessionId, signal) => agentSessions.prepareWake(sessionId, signal),
    busy: (sessionId) => agentSessions.sessionBusy(sessionId),
    maintenance: {
      sessionFor: (workstreamId) => roomControl?.owns(workstreamId) ? null : orchestratorSessionFor(workstreamId),
      state: (sessionId) => agentSessions.maintenanceState(sessionId),
      compact: (sessionId) => agentSessions.compactSession(sessionId),
      rollover: (sessionId, prompt, options) => agentSessions.rolloverSession(sessionId, prompt, options),
      armNextTurnPrefix: (sessionId, build) => agentSessions.armNextTurnPrefix(sessionId, build),
      cli: (sessionId) => agentSessions.list().find((info) => info.id === sessionId)?.provider ?? null,
      timeline: (sessionId) => agentSessions.timeline(sessionId),
      switchCli: (sessionId, { cliId, model, effort }, prompt, options) =>
        agentSessions.switchProvider(sessionId, { provider: normalizeDriverId(cliId), model, effort }, prompt, options),
    },
  };
  function orchestratorSessionFor(workstreamId: string): string | null {
    return agentSessions.list().find((info) => info.sessionRole === 'orchestrator' && info.workstreamId === workstreamId && info.status !== 'closed')?.id ?? null;
  }
  roomControl = new RoomCoordination(join(paths.profile, 'artifact-rooms'), workstreamService, swarmService,
    agentSessions, orchestratorSessionFor, async message => (await dialog.showMessageBox({
      type: 'question', message, buttons: ['取消', '确认'], cancelId: 0, defaultId: 0,
    })).response === 1);
  const {OfficeWriter}=await import('./artifact-host/office-writer.js');
  roomControl.office=new OfficeWriter(workspaceWriteMutex,snapshotManager);
  app.once('will-quit', await roomControl.load());
  // Restart: each Orchestrator credential speaks for its real conversation again, and its nested Swarm
  // is rebound only when exactly one is active (old requests never go to whichever came last).
  if (workstreamService) {
    for (const info of agentSessions.list()) {
      if (info.sessionRole !== 'orchestrator' || !info.workstreamId || info.status === 'closed' || !workstreamService.store.getWorkstream(info.workstreamId)) continue;
      // I10: a newer-version (read-only) Workstream gets no recovery side effects.
      if (workstreamService.store.isWorkstreamReadOnly(info.workstreamId)) continue;
      // A crash between a CLI switch and its record: the stored conversation is what really runs.
      const owner = workstreamStore.getWorkstream(info.workstreamId);
      const recorded = owner ? workstreamStore.getAgent(owner.id, owner.orchestratorAgentId) : null;
      if (owner && recorded && recorded.cliId !== info.provider) {
        workstreamStore.updateAgent(owner.id, recorded.id, { cliId: info.provider, model: info.model, effort: info.effort });
      }
      if (roomControl.owns(info.workstreamId)) continue;
      const restored = workstreamService.restoreOrchestratorSession(info.workstreamId, info.id);
      if (restored.candidates.length > 1) console.warn(`[workstream] ${info.workstreamId}: ${restored.candidates.length} active Swarms; none rebound until StartTaskSwarm picks one`);
    }
  }
  // D7.1 restart reconciliation of write-ahead Git records (read-only snapshots are skipped inside).
  const deliveryReady = (async () => {
    try {
      if (workstreamService) {
        for (const item of await workstreamService.recoverGitDelivery()) if (item.outcome !== 'none') console.info('[workstream] Git delivery recovery', item);
      }
      for (const item of await swarmService.recoverGitDelivery()) if (item.outcome !== 'none') console.info('[swarm] Git delivery recovery', item);
    } catch (error) {
      console.warn('[git-delivery] restart reconciliation failed:', error);
    }
    // P4: verifiable intents (Shared Space, Git WAL) of an older run that their owners could not settle stay for review.
    try {
      const swept = await deliveryLedger.sweep();
      if (swept.unknown.length) console.warn('[delivery] unverified side effects need review:', swept.unknown);
    } catch (error) {
      console.warn('[delivery] sweep failed:', error);
    }
  })();
  /** I10: a session or Swarm owned by a newer-version (read-only) Workstream takes no writes or side effects. */
  const readOnlyRefusal = (workstreamId: string | null | undefined) => {
    if (workstreamId && (workstreamService.isDeleting(workstreamId) || workstreamStore.isWorkstreamReadOnly(workstreamId))) {
      throw new Error('工作流正在删除或不可写，不能发送或启动进程。');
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
  const ensureOrchestratorSession = async (workstreamId: string): Promise<string> => {
    readOnlyRefusal(workstreamId);
    const claimed = roomControl?.owns(workstreamId);
    await roomControl?.workbench(workstreamId, true);
    const existing = orchestratorSessionFor(workstreamId);
    if (existing) {
      if (claimed) {
        roomControl?.rebindTeams(workstreamId, existing);
        systemWakes.notifySessionIdle(workstreamId);
      }
      return existing;
    }
    const inFlight = ensuringOrchestrator.get(workstreamId);
    if (inFlight) return inFlight;
    const run = (async () => {
      if (!workstreamService) throw new Error('Workstream 当前不可用');
      const ws = workstreamService.store.getWorkstream(workstreamId);
      if (!ws) throw new Error(`Workstream 不存在：${workstreamId}`);
      workstreamService.store.assertWritable(ws.id);
      const orchestrator = workstreamService.store.getAgent(ws.id, ws.orchestratorAgentId);
      const info = await agentSessions.createReady({
        cwd: ws.orchestratorCwd, policy: ws.autonomy.memberCeiling.policy, network: ws.autonomy.memberCeiling.network,
        permission: { ...(ws.autonomy.memberCeiling.permission ?? resolveDriverPermission(normalizeDriverId(orchestrator?.cliId), getAgentPermissions()).state) },
        provider: (orchestrator?.cliId ?? 'codex') as import('./orchestration/agent-session-driver.js').AgentProvider,
        ...agentModels.coordinator(ws.id, orchestrator?.cliId ?? 'codex'),
        title: `${ws.title} · Orchestrator`, workstreamId: ws.id, sessionRole: 'orchestrator',
      });
      if (claimed) roomControl?.rebindTeams(ws.id, info.id);
      else workstreamService.restoreOrchestratorSession(ws.id, info.id);
      systemWakes.notifySessionIdle(ws.id);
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
    generation: (sessionId) => agentSessions.wakeGeneration(sessionId),
    // A Swarm nested in a Workstream wakes its Orchestrator under the Workstream's key (no double wake).
    isNested: (swarmId) => Boolean(workstreamService?.bridge.workstreamForSwarm(swarmId)),
  });
  // Persisted wakes never handed over before the last exit go back into the queue (callbacks re-attached),
  // only now that every wake target (Orchestrator sessions, Swarm coordinators) is wired and rebound: a
  // restored P0 wake that found no target would wait for an idle signal that may never come.
  systemWakes.addReviver((_key, event) => reviveCoordinatorWake(swarmService, event));
  const restoredWakes = systemWakes.restore(await deliveryLedger.pendingWakes());
  if (restoredWakes) console.info(`[delivery] ${restoredWakes} queued system wake(s) restored`);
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
    roomAllowed: swarmId => {
      const id = swarmStore.ownerOf(swarmId);
      return !roomControl?.inShell || !!id && roomControl.allowed(id, { swarmId });
    },
    assertSwarmWritable: (swarmId) => {
      const id = workstreamService?.bridge.workstreamForSwarm(swarmId) ?? swarmStore.ownerOf(swarmId);
      readOnlyRefusal(id);
      if (id && roomControl && !roomControl.canControl(id)) throw Error('当前讨论室只读。');
    },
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
  ipcCtx.workstreamService = workstreamService;
  const workstreamIpc = registerWorkstreamIpc(ipcCtx, {
    service: workstreamService,
    swarm: swarmService,
    orchestratorSessionId: orchestratorSessionFor,
    rooms: roomControl,
    roomWritable: id => roomControl?.canControl(id) ?? true,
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
    orchestratorTimeline: (sessionId) => agentSessions.timeline(sessionId),
    onAgentTimeline: (listener) => {
      workstreamTimelineListeners.add(listener);
      return () => workstreamTimelineListeners.delete(listener);
    },
    resolveWorkspace: path => resolveWorkstreamWorkspace(path, userDataRoot),
    defaultOrchestratorCli: () => {
      const chosen = agentModels.global().coordinator?.cliId;
      return chosen && canServeAsOrchestrator(chosen) && swarmAvailableClis().includes(chosen) ? chosen : defaultOrchestratorCli();
    },
    defaultAutonomy: workstreamAutonomyDefaults,
    announceSwarmStart: async ({ sessionId, swarmId, taskId, mode, objective }) => {
      const res = await agentSessions.enqueue(sessionId, {
        hostComposed: true,
        text: `/${mode} ${objective}\n\n（宿主已为 ${taskId} 挂载嵌套 Swarm ${swarmId}；调用 StartTaskSwarm(taskId="${taskId}") 取回协调者指引后开始。）`,
      });
      if (!res.ok) console.warn('[workstream] could not tell the Orchestrator about the new Swarm:', res.error);
    },
  });
  const workstreamSessionSync = new WorkstreamSessionSync(workstreamService, (id) => agentSessions.activeTurnOrigin(id));
  // Members follow the coordinator conversation's tier: switching it to 自动 frees them too.
  const offSwarmCeiling = agentSessions.onSessionsChanged((sessions) => {
    workstreamSessionSync.onSessionsChanged(sessions.filter(s => !s.workstreamId || !roomControl?.owns(s.workstreamId)));
    for (const info of sessions) {
      // Orchestrator conversations: running state and the sub-agent ceiling (incl. nested Swarms) sync via WorkstreamSessionSync.
      if (info.sessionRole === 'orchestrator' && info.workstreamId) continue;
      if (!info.swarmId || !swarmService.store.getSession(info.swarmId)) continue;
      // Members follow what the coordinator really runs; a pick that has not landed counts as ask.
      swarmService.setMemberCeiling(info.swarmId, snapshotRunningPermission(info));
    }
  });
  workstreamSessionSync.onSessionsChanged(agentSessions.list());
  await workstreamStore.flushDurable();
  await deliveryReady;
  if (swarmEndpointReady) {
    const preparing = workstreamService.resumeWorkspacePreparation();
    if (preparing) console.info(`[workstream] resuming ${preparing} sub-agent worktree(s) left unfinished`);
    workstreamService.runner.resumePendingMessages();
  }
  const { CodexCatalog } = await import('./orchestration/codex-catalog.js');
  const noSessionEvents = {
    onTurnStarted: () => {}, onTurnCompleted: () => {}, onExit: () => {},
    onRequest: async () => ({ decision: 'decline' as const }),
  };
  // A separate app-server without a conversation, so catalogs never touch a session's thread.
  const createCodexCatalog = (accountProbe = false) => new CodexCatalog(() => launchCodexPilot({
    cwd: app.getPath('home'), events: noSessionEvents, accountProbe, env: safeCliEnvOverlay(getCliEnv('codex')),
  }));
  const codexCatalog = createCodexCatalog();
  const queries = new Set<InstanceType<typeof CodexCatalog>>();
  const accounts = Object.fromEntries(LOCAL_CLI_IDS.map(id => [id, 0]));
  // No account identifier is available to prove continuity across app restarts.
  // Keep history, but never resume an earlier process's authorization scope.
  const roomBoot = randomUUID();
  type CatalogInvalidation = 'launch-path' | { checksRevision: number };
  const notifyCatalog = (provider: LocalCliId, reason?: CatalogInvalidation, withdrawn?: string) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && (win === mainWindow || win.webContents.id === settingsWindowSenderId()))
        win.webContents.send('agent-sessions:room-catalog-invalidated', provider, reason, withdrawn);
    }
  };
  const roomAuth = new CodexRoomAuth(() => {
    toolRegistration.checks.setCodexSummary(null, null);
    rooms.refreshPermissions();
    notifyCatalog('codex');
  }, (email, plan) => toolRegistration.checks.setCodexSummary(email, plan));
  const codexContext = (programId?: string) => {
    const auth = toolRegistration.checks.codexRoomAuth(programId);
    const source = JSON.stringify([roomBoot, programId, getSettings().codexEnvRevision, auth.generation]);
    const check = toolRegistration.checks.snapshot(['codex'])[0];
    const version = check?.programId === programId && !check?.version.issue ? check?.version.version : undefined;
    const local = roomAuth.context(source, codexLoginStamp(safeCliEnvOverlay(getCliEnv('codex'))), version ?? undefined);
    return { ...auth, contextId: local.id, problem: auth.problem ?? local.problem, dispatchIssue: auth.problem ?? local.dispatchIssue };
  };
  const catalogOrigin = (provider: LocalCliId) => {
    const tool = localTools.get(provider, { fresh: true });
    if (!tool.launch || !tool.programId) return;
    const context = provider === 'codex' ? codexContext(tool.programId) : undefined;
    const check = toolRegistration.checks.snapshot([provider])[0];
    const auth = check?.auth;
    const authVersion = context ? context.authVersion : auth?.phase === 'checking' ? -1 : auth?.checkedAt ?? null;
    const authState = auth?.phase === 'done' ? auth.finding?.state : undefined;
    const signedOut = authState === 'expired' || authState === 'signed-out';
    const revision = accounts[provider]!;
    const retained = provider === 'antigravity' && check?.programId === tool.programId &&
      check.version.phase === 'checking' && check.version.version && !check.version.issue;
    const checking = check?.version.phase === 'checking' && !tool.verifiedVersion && !retained;
    const version = check?.programId === tool.programId && (check.version.phase === 'done' || retained) && !check.version.issue
      ? check.version.version ?? undefined : tool.verifiedVersion?.version ?? undefined;
    const env = safeCliEnvOverlay(getCliEnv(provider));
    const stamp = tool.nodeInterpreter
      ? catalogStamp(tool.programId, version, localTools.augmentedPath(tool), env)
      : modelStamp(provider, tool.programId, version, env);
    return { programId: tool.programId, revision, authVersion, version, command: tool.command, inputStamp: stamp,
      contextId: context?.contextId ?? JSON.stringify([roomBoot, revision, authVersion, check?.version.version]),
      authProblem: context?.problem ?? (signedOut ? '尚未登录或登录已过期，请在终端确认并复查。' : undefined),
      authMethod: auth?.phase === 'done' ? auth.finding?.method ?? undefined : undefined,
      storedProvider: auth?.phase === 'done' && auth.finding?.providers?.some(p => p.via !== 'env'),
      authUnknown: authState !== 'signed-in' && authState !== 'other-auth' && !roomAuth.historyOwner(context?.contextId),
      restriction: checking ? '正在核对程序版本…' : check?.version.issue ? '程序版本检查失败，请在设置中复检。' :
        catalogRestriction(provider, version, tool.command),
      launch: tool.launch, env };
  };
  const currentCodexSession = () => {
    const origin = catalogOrigin('codex');
    return origin && !origin.authProblem && !origin.restriction ? origin.contextId : undefined;
  };
  // A file change also withdraws a visible result. Every critical operation
  // samples the metadata synchronously, without relying on timer ordering.
  const authWatch = setInterval(() => {
    if (roomAuth.observed) codexContext(localTools.get('codex').programId);
  }, 1000);
  authWatch.unref();
  app.once('will-quit',() => clearInterval(authWatch));
  const roomCatalog: RoomCatalog = new RoomCatalog(catalogOrigin, (cwd, origin, _provider, signal) =>
    inCatalogDirectory(cwd, async directory => {
      signal.throwIfAborted();
      if (catalogOrigin('codex')?.programId !== origin.programId) throw Error('程序已变化');
      if (!origin.contextId || origin.contextId !== currentCodexSession()) throw Error('授权环境已变化');
      const pilot = launchCodexPilot({ cwd: directory, env: origin.env, events: noSessionEvents, roomDirectory: true });
      const abort = () => { void pilot.close(); };
      signal.addEventListener('abort', abort, { once: true });
      const query = new CodexCatalog(() => pilot);
      const verify = async (phase: 'directory' | 'listed') => roomAuth.confirm(origin.contextId!, directory, currentCodexSession,
        (method,params) => pilot.query(method, params), await pilot.roomHome(), phase, signal);
      queries.add(query);
      try {
        await verify('directory');
        const models = await query.listModels(true);
        await verify(models.length ? 'listed' : 'directory');
        return { models, partial: query.truncated };
      } finally {
        signal.removeEventListener('abort', abort);
        queries.delete(query);
        await query.dispose();
        await pilot.close();
      }
    }), Date.now, async (cwd, origin, provider, signal) => {
      if (cwd && (provider === 'pi' || provider === 'claude' || provider === 'opencode')) {
        const live = agentSessions.roomLiveModels(provider, roomCatalog.identity(provider, cwd));
        if (live.length) return { models: live };
      }
      return probeCatalog(provider, origin, signal, localTools.augmentedPath(localTools.get(provider)));
    }, withdrawn => {
      rooms.refreshPermissions();
      if (withdrawn) notifyCatalog('antigravity', undefined, withdrawn);
    });
  const accountCatalogs = new Set<InstanceType<typeof CodexCatalog>>();
  const { inspectCodexRuntime, resolveRuntimeCwd } = await import('./orchestration/codex-runtime-diagnostics.js');
  // A workbench refresh has no room authority. Keep it out of the long-lived history pilot.
  type WorkbenchQuery = {
    key: string; readers: number; controller: AbortController; result: Promise<CodexModelOption[]>;
  };
  // Keep a cancelled task until its process and directory have been reaped.
  // A reopen can already start a replacement with the same source key.
  const workbenchQueries = new Set<WorkbenchQuery>();
  const joinWorkbenchQuery = (task: WorkbenchQuery, reader: AbortSignal) => {
    task.readers++;
    return new Promise<CodexModelOption[]>((resolve, reject) => {
      const leave = () => {
        if (--task.readers === 0) task.controller.abort();
        resolve([]);
      };
      reader.addEventListener('abort', leave, { once: true });
      task.result.then(resolve, reject).finally(() => reader.removeEventListener('abort', leave));
      if (reader.aborted) leave();
    });
  };
  const closingCatalogs = new AbortController();
  const codexSourceIssue = '无法核实 Codex 文件授权、活动账号或工作区。临时查询不能继承钥匙串或其他授权来源，未采用模型列表。';
  const codexListIssue = 'Codex 未返回可核实的模型列表，请重新打开选择器重试。';
  const fileSubscription = (origin: NonNullable<ReturnType<typeof catalogOrigin>>) =>
    !origin.authProblem && (!origin.authMethod || origin.authMethod === 'subscription') && !!codexLoginStamp(origin.env);
  function verifiedCodexStamp(): string | undefined {
    if (!workbenchProof) return;
    const current = catalogOrigin('codex');
    if (current && !current.restriction && fileSubscription(current) &&
        current.contextId === workbenchProof.contextId && current.inputStamp === workbenchProof.inputStamp)
      return workbenchProof.cacheKey;
  }
  const withdrawWorkbenchCodex = () => {
    if (!workbenchProof) return;
    workbenchProof = undefined;
    agentSessions.forgetModels('codex');
    notifyCatalog('codex');
  };
  const workbenchModels = async (provider: 'codex' | 'pi', reader = closingCatalogs.signal) => {
    reader.throwIfAborted();
    const origin = catalogOrigin(provider);
    if (provider === 'codex' && origin && !fileSubscription(origin)) {
      withdrawWorkbenchCodex();
      throw Error(codexSourceIssue);
    }
    if (!origin || origin.restriction || (provider === 'codex' && !origin.inputStamp)) throw Error(origin?.restriction ?? '程序已停用或尚未就绪。');
    const key = JSON.stringify([provider, origin.inputStamp, origin.contextId]);
    for (const task of workbenchQueries) {
      if (task.key === key && !task.controller.signal.aborted) return joinWorkbenchQuery(task, reader);
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, closingCatalogs.signal, AbortSignal.timeout(15_000)]);
    const sameSource = () => {
      const current = catalogOrigin(provider);
      return current && !current.restriction && current.inputStamp === origin.inputStamp &&
        current.contextId === origin.contextId && (provider !== 'codex' || fileSubscription(current));
    };
    const previous = workbenchProof;
    const flight = (async () => {
      const models = provider === 'pi'
        ? (await probeCatalog(provider, origin, signal, localTools.augmentedPath())).models
        : await inCatalogDirectory('', async directory => {
          signal.throwIfAborted();
          if (inputStamp(provider) !== origin.inputStamp) throw Error('程序已变化');
          const pilot = launchCodexPilot({ cwd: directory, env: origin.env, events: noSessionEvents, roomDirectory: true });
          const abort = () => { void pilot.close(); };
          signal.addEventListener('abort', abort, { once: true });
          const query = new CodexCatalog(() => pilot);
          try {
            // A workbench check must not certify a room. Bind file-backed ChatGPT
            // queries to their own identity, on this same short-lived process.
            const auth = new CodexRoomAuth(() => {});
            const current = () => auth.context(origin.contextId!, codexLoginStamp(origin.env), origin.version).id;
            const expected = current();
            const verify = async () => {
              signal.throwIfAborted();
              if (!sameSource()) throw Error(codexSourceIssue);
              const home = await pilot.roomHome();
              await auth.confirm(expected, directory, current, (method, params) => {
                signal.throwIfAborted();
                return pilot.query(method, params);
              }, home, 'directory', signal);
            };
            await verify();
            const rows = await query.listModels(true, signal).catch(() => { throw Error(codexListIssue); });
            await verify();
            return rows;
          }
          finally {
            signal.removeEventListener('abort', abort);
            await query.dispose();
            await pilot.close();
          }
        });
      if (signal.aborted || !sameSource()) throw Error('目录获取超时或配置已变更，请刷新。');
      if (provider === 'codex') {
        if (!models.length || !origin.inputStamp) throw Error(codexListIssue);
        // A new receipt invalidates persisted rows and any older in-flight metadata.
        const cacheKey = origin.inputStamp + ':' + randomUUID();
        workbenchProof = { inputStamp: origin.inputStamp, contextId: origin.contextId, cacheKey };
        agentSessions.rememberModels(provider, models, cacheKey);
      } else agentSessions.rememberModels(provider, models, origin.inputStamp);
      return models;
    })().catch(error => {
      // Leaving a picker is not evidence that an earlier verified directory changed.
      if (controller.signal.aborted || closingCatalogs.signal.aborted) return [];
      if (provider !== 'codex') throw error;
      if (previous === workbenchProof) withdrawWorkbenchCodex();
      // Do not expose CLI output, credentials, paths or account details.
      throw Error(error instanceof Error && error.message === codexListIssue ? codexListIssue : codexSourceIssue);
    }).finally(() => workbenchQueries.delete(task));
    const task: WorkbenchQuery = { key, controller, readers: 0, result: flight };
    workbenchQueries.add(task);
    return joinWorkbenchQuery(task, reader);
  };
  const resolveCatalogScope = async (provider: LocalCliId, scope: CatalogScope) => {
    if (!rooms.allowsCatalog(provider, 'instanceId' in scope ? scope.instanceId : undefined))
      throw Error('讨论室已切换或引擎已停用');
    if ('onboarding' in scope) return '';
    if ('pickedFolder' in scope) {
      await verifyPickedFolder(ipcCtx, scope.pickedFolder);
      return scope.pickedFolder;
    }
    if ('instanceId' in scope) {
      if (!artifactHost?.ownsRoom(scope.instanceId) || artifactHost.detachedCwd(scope.instanceId))
        throw Error('讨论室已失效');
      const item = artifactHost.descriptor(scope.instanceId);
      if (item.kind === 'web-static' && !item.capabilities.snapshotSwitchable) throw Error('演示房禁止查询');
      return item.workspaceRoot;
    }
    const project = workstreamStore.getWorkstream(scope.workstreamId);
    const root = project?.repos[0]?.rootPath;
    if (!root || workstreamService.isDeleting(scope.workstreamId) || !relocation.valid(root))
      throw Error('项目已失效');
    return root;
  };
  const agentSessionsIpc = registerAgentSessionsIpc(ipcCtx, agentSessions, {
    catalog: codexCatalog,
    workbenchCodexModels: signal => workbenchModels('codex', signal),
    drivers: driverRegistry,
    runtimeCwd: () => resolveRuntimeCwd(workspace, app.getPath('home')),
    inspectRuntime: async (cwd, probe) => {
      return inspectCodexRuntime(cwd, probe, () => launchCodexPilot({ cwd, events: noSessionEvents, diagnostics: true }));
    },
    revealRuntimeConfig: () => {
      const file = join(process.env.CODEX_HOME || join(app.getPath('home'), '.codex'), 'config.toml');
      shell.showItemInFolder(file);
    },
    attachmentsDir: () => attachmentsRoot,
    attachmentClaims: sessionHistory,
    history: subAgentTimelines,
    historyFilter: handle => roomControl!.historyFilter(handle),
    assertWritable: assertSessionWritable,
    modelSettings: {
      harnesses: () => AGENT_DRIVER_IDS.map((id) => {
        const missing = localTools.get(id).launch === null ? '未安装或已停用' : null;
        const agentProblem = missing ?? ((SWARM_CLIS as readonly string[]).includes(id) ? null : '不支持在 Workstream 中作为子 Agent');
        return {
          id, agentProblem, coordinatorProblem: missing ?? (canServeAsOrchestrator(id) ? null : '不支持作为协调者'),
          efforts: driverCapabilities(id).efforts, readOnly: driverCapabilities(id).policies.includes('read-only'),
        };
      }),
      models: async (provider, refresh = false, scope, waitForRefresh, discover, request) => {
        if (!scope && provider === 'codex') {
          // A workbench editor refresh must not establish room authority either.
          let models: CodexModelOption[] = [];
          let notice: string | undefined;
          if (refresh) {
            try { models = await workbenchModels(provider, request?.signal); }
            catch (error) { notice = error instanceof Error ? error.message : codexSourceIssue; }
          } else {
            models = agentSessions.providerModelList(provider);
            if (!models.length) notice = '尚无已核实的 Codex 目录，请主动刷新以核对文件授权与账号。';
          }
          return { models, notice, suggestions: [], efforts: effortLevels(provider, null, []) };
        }
        if (scope) {
          return roomCatalog.read(provider, () => resolveCatalogScope(provider, scope),
            refresh, waitForRefresh, discover, request);
        }
        // The unscoped workbench API remains independent of room catalogs.
        if (provider !== normalizeDriverId(provider)) throw Error('不支持的模型来源');
        let notice: string | undefined;
        if (refresh && provider === 'pi') {
          const probed = await workbenchModels('pi');
          if (!probed.length) throw Error('Pi 未返回模型，请检查 CLI 后重试');
        } else if (refresh && (provider === 'claude' || provider === 'opencode')) {
          if (!agentSessions.refreshLiveModels(provider)) notice = '已保留缓存，启动会话后自动同步模型列表';
        }
        const models = agentSessions.providerModelList(normalizeDriverId(provider));
        const catalog = (WORKER_LAUNCH_OPTION_CATALOG as Partial<Record<string, { seedModels: readonly string[] }>>)[provider];
        return { models, notice, suggestions: models.length ? [] : [...(catalog?.seedModels ?? [])], efforts: effortLevels(provider, null, []) };
      },
    },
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
    { MemoryWatcher }, { MemoryJournal }, { workstreamTaskClose, swarmSessionClose, askUserTidySupplements }, { MemorySalvage }, { hostOwnerNames },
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
    database: db,
    memoryOf: async (cwd) => {
      if (!memoryEnabled()) return null;
      const key = await memoryProjects.bind(cwd).catch(() => null);
      if (!key) return null;
      await autoMemory.ensure(key);
      return { key, folder: autoMemory.paths(key).folder };
    },
    changed: (key) => notifyMemoryChanged(key),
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
    // Also check working Swarm members in the Swarm working set (nested/standalone Swarms share
    // workstream_agents in production, while standalone in-memory stores may track members only here).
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
    salvage: memorySalvage,
    setting: tidyUpSetting,
    chats: (key, since) => tidyUpChats({
      sessions: () => agentSessions.list(), timeline: (id) => agentSessions.timeline(id), bind: (cwd) => memoryProjects.bind(cwd, false),
      supplements: async (projectKey, fromMs) => {
        if (!workstreamStore) return [];
        const extras: import('./project-brain/tidy-up-chats.js').TidyUpSupplement[] = [];
        for (const ws of workstreamStore.listWorkstreams()) {
          if (ws.status === 'archived') continue;
          let matches = false;
          for (const repo of ws.repos) {
            if (await memoryProjects.bind(repo.rootPath, false).catch(() => null) === projectKey) { matches = true; break; }
          }
          if (!matches) continue;
          const page = await workstreamStore.askPage(ws.id, { status: 'answered', limit: 50 }).catch(() => null);
          if (page?.items.length) extras.push(...askUserTidySupplements(ws, page.items, fromMs));
        }
        return extras;
      },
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
    void memoryTidyUp.tick().catch(error => console.warn('[memory] tick failed', error));
    if (memoryEnabled()) void memorySalvage.tick(memoryProjectKeys()).catch(error => console.warn('[memory] salvage tick failed', error));
    memoryWatcher.refresh();
  }, 60_000);
  memoryTidyTimer.unref?.();
  let tidyWasOn = tidyUpSetting().on;
  const offMemorySettings = onOrchestrationSettingsChanged(() => {
    const on = tidyUpSetting().on;
    // Turning the schedule back on lifts the automatic stop after repeated failures.
    if (on && !tidyWasOn) for (const { projectId } of memoryProjects.list()) {
      void memoryTidyUp.resume(projectId).catch(error => console.warn('[memory] resume failed', error));
    }
    tidyWasOn = on;
    notifyMemoryChanged();
  });
  const disposeBrain = registerBrainIpc(ipcCtx, {
    ...brainDeps, memory: autoMemory, projects: memoryProjects, tidyUp: memoryTidyUp, salvage: memorySalvage, enabled: memoryEnabled,
    changed: (key) => notifyMemoryChanged(key),
  });
  const profilesRoot = paths.profiles;
  const backupsRoot = paths.backups;
  const summary = (g: BackupGeneration) => ({ id: g.id, createdAt: g.manifest.createdAt, complete: g.manifest.complete,
    assets: g.manifest.assets.length, missing: g.manifest.missing });
  // The optional index never participates in the startup or durability barrier.
  let disposeSearch = () => {};
  try {
    const search = profile.startSearch({ secrets: searchSecrets() });
    observeSearchSecrets(values => { void search.secrets(values).catch(() => {}); });
    const unregister = registerProfileSearchIpc({
      isPersonSender: id => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.id === id,
      search, clearModels: db.clearModels, scope: () => roomControl!.searchScope(),
    });
    disposeSearch = () => { observeSearchSecrets(undefined); unregister(); };
  } catch { console.warn('[search] 搜索不可用，业务存储仍可正常使用。'); }
  const runWholeProfileBackup = () => createProfileBackup(profile, {
    profileRoot, backupsRoot,
    // Pause new agent writes, then drain the runtime batch, history and memory before the worker copies both databases.
    quiesce: async () => {
      const release = controlPlane.hold();
      try {
        // Writes already executing finish (and commit) before the snapshot; new ones wait.
        await controlPlane.drainWrites();
        await workstreamStore.flushDurable();
        await timelineJournal.flush();
        await autoMemory.record.historySettled();
        await memoryJournal.settled();
        await memorySalvage.settled();
      } catch (error) {
        release();
        throw error;
      }
      return release;
    },
  });
  const scheduleRestore = createRestoreHandler({
    profilesRoot, backupsRoot, openProfile, ask, pick: pickBackupFolder, stopping: () => quitting,
    restart: () => { app.relaunch(); app.quit(); },
  });
  const disposeProfileBackup = registerProfileBackupIpc({
    isPersonSender: (id) => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.id === id,
    create: async () => summary(await runWholeProfileBackup()),
    list: async () => (await listBackups(backupsRoot)).map(summary),
    restore: (id) => scheduleRestore(id),
    restoreExternal: () => scheduleRestore(),
    reviews: async () => (await deliveryLedger.openReviews()).map((r) => ({ id: r.id, kind: r.kind, workstreamId: r.workstreamId,
      agentId: r.agentId, target: r.target, reason: r.reason, createdAt: r.createdAt })),
    resolveReview: (id, note) => deliveryLedger.resolveReview(id, note),
  });
  const stopReceiptRetention = deliveryLedger.startRetention();
  const swarmIdleSweep = setInterval(() => {
    void swarmService.stopIdleMembers(15 * 60_000).catch((error) => console.warn('[swarm] idle sweep failed:', error));
    try {
      swarmService.sweepStalled(agentStallWarningMs());
    } catch (error) {
      console.warn('[swarm] stall sweep failed:', error);
    }
    try {
      // Wakes stuck in flight on the shared queue (Orchestrators and Swarm coordinators): reported, never re-sent.
      workstreamService.sweepStalledWakes(agentStallWarningMs());
    } catch (error) {
      console.warn('[wake] stall sweep failed:', error);
    }
  }, 60_000);
  swarmIdleSweep.unref?.();
  stopPlatform = () => {
    // Interrupt acknowledgements share stdout with streamed output. Keep the pipes
    // flowing even if final journal writes cross the high water mark again.
    stoppingAgents = true;
    setAgentOutputPaused(false);
    stopReceiptRetention();
    disposeSearch();
    disposeProfileBackup();
    // Always disposed so the final state is saved; sessions resume on the next launch.
    const sessions = (roomAudio?.closeAll()??Promise.resolve()).finally(()=>agentSessions.dispose());
    clearInterval(memoryTidyTimer);
    memoryWatcher.close();
    offJournalTasks();
    swarmChangeListeners.delete(journalSwarmChange);
    // The run in flight is cut off first, so its History row (if any) is among those flushed.
    const tidyStopped = memoryTidyUp.close();
    const setupStopped = setup.stop();
    clearInterval(swarmIdleSweep);
    swarmWakes?.dispose();
    systemWakes.close();
    // Serial: Swarm members stop and flush into the shared Workstream records before that store closes.
    const platform = shutdownAgentPlatform({
      swarm: swarmService,
      swarmStore,
      workstream: { service: workstreamService, store: workstreamStore },
      endpoint: controlPlane,
    });
    shutdownPhases.enter('stop-agents-and-sessions');
    closingCatalogs.abort();
    return Promise.allSettled([sessions, platform, Promise.allSettled([...workbenchQueries].map(task => task.result)), roomCatalog.dispose(), codexCatalog.dispose(), tidyStopped, ...Array.from([...accountCatalogs, ...queries], catalog => catalog.dispose())]).then(async results => {
      const shutdownErrors: unknown[] = [];
      for (const result of results) if (result.status === 'rejected') shutdownErrors.push(result.reason);
      // Every timeline producer has stopped: hand over buffered output tails, then drain history.
      workstreamService?.flushTimelineHistory();
      swarmService.flushTimelineHistory();
      shutdownPhases.enter('close-timeline-journal');
      try {
        await timelineJournal.close();
      } catch (error) {
        shutdownErrors.push(error);
      }
      shutdownPhases.enter('settle-pending-writes');
      const writes = await Promise.allSettled([
        workspace.waitForPendingWrite(), settingsSettled(), memoryProjects.settled(), setupStopped,
        memoryJournal.settled(), memorySalvage.settled(),
      ]);
      for (const result of writes) if (result.status === 'rejected') shutdownErrors.push(result.reason);
      shutdownPhases.enter('settle-memory-history');
      await autoMemory.record.historySettled();
      for (const error of shutdownErrors) console.warn('[shutdown]', error);
      if (installingUpdate && shutdownErrors.length) throw new AggregateError(shutdownErrors, '部分运行任务或数据未能正常关闭');
    });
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
  disposeAgentHooks = registerAgentHooksIpc(
    new AgentHookInstaller({
      nodeCommand: () => localTools.nodePath() ?? 'node',
      // The standalone acceptance launch retains the caller's CLI environment,
      // but must not update a personal installation's status relay.
      ...(app.commandLine.hasSwitch('aha-independent-profile') ? { homeDir: paths.runtime } : {}),
    }),
  ).dispose;
  registerGitIpc(ipcCtx, async repo => {
    for (const ws of workstreamStore.listWorkstreams()) {
      for (const binding of ws.repos) {
        if (binding.rootPath !== repo.rootPath) continue;
        workstreamStore.refreshRepoCapabilities(ws.id, binding.repoId, {
          kind: 'git', gitState: repo.gitState, defaultBranch: repo.branch ?? 'main',
        });
      }
    }
    await workstreamStore.flushDurable();
  });
  registerSnapshotsIpc(ipcCtx, snapshotManager);
  const binding = new ArtifactWorkspaceBinding(snapshotManager, userDataRoot);
  const registry = new ArtifactSurfaceRegistry();
  const terminalArtifacts = new TerminalProgramAdapter(shellPtyCtrl.tracker);
  registry.register(new NativeWindowSurfaceAdapter());
  registry.register(new MobileSimulatorAdapter());
  registry.register(terminalArtifacts);
  registry.register(new CodeMediaAdapter(binding));
  registry.register(new OfficeDocumentAdapter(binding));
  registry.register(new WebSurfaceAdapter(binding));
  const relocation=new RoomRelocate(workstreamStore,binding,workspaceWriteMutex,join(paths.profile,'artifact-rooms'),
    async()=> (await dialog.showOpenDialog({title:'重定位文件夹',properties:['openDirectory']})).filePaths[0],
    async(message,detail)=>(await dialog.showMessageBox({type:'warning',message,detail,buttons:['取消','确认重定位'],cancelId:0,defaultId:0})).response===1,
    id=>profile.readOnly||workstreamService.isDeleting(id)||agentSessions.list().some(s=>s.workstreamId===id&&agentSessions.sessionBusy(s.id)),key=>db.snapshotList(key,100));
  const removedAtStartup = roomControl.roomRemoved;
  roomControl.roomRemoved = address => relocation.directory.removed(address) ?? removedAtStartup?.(address) ?? false;
  let activation=0;
  const windowsModel = process.platform === 'win32' && ['x64', 'arm64'].includes(process.arch)
    ? new WindowsModel(paths.runtime) : undefined;
  if (windowsModel) app.once('before-quit', () => windowsModel.cancel());
  const rooms=new RoomHost(agentSessions,join(paths.profile,'artifact-rooms'),readXfyunCredentials,roomWriters,undefined,()=>requestMicrophoneAccess(true),root=>relocation.history(root),()=>activation,
    async(message,detail,button)=>(await dialog.showMessageBox({message,detail,buttons:['取消',button],cancelId:0,defaultId:0})).response===1,
    cwd => {
      const tools = AGENT_DRIVER_IDS.filter(id => driverRegistry.has(id)).map(id => localTools.get(id));
      const context = codexContext(tools.find(tool => tool.id === 'codex')?.programId);
      return {
        coordinator: agentModels.global().coordinator,
        installed: tools.filter(tool => tool.launch).map(tool => tool.id),
        checking: tools.filter(tool => tool.problem === 'checking').map(tool => tool.id),
        unavailableChoices: tools.filter(tool => !tool.launch && (tool.chosenPath || tool.problem === 'checking')).map(tool => tool.id),
        programId: id => tools.find(tool => tool.id === id)?.programId,
        contextId: id => id === 'codex' ? context.contextId : catalogOrigin(id)?.contextId,
        dispatchIssue: (id, model, effort) => {
          if (!cwd) return;
          const origin = catalogOrigin(id);
          return origin?.authProblem ?? (origin?.authVersion === -1 ? '正在核对登录状态，请稍后重试。' :
            roomCatalog.dispatchIssue(cwd, id, model, effort));
        },
        historyOwner: (id, key) => id === 'codex' ? roomAuth.historyOwner(key) : undefined,
        codexAuthProblem: context.dispatchIssue,
        models: id => cwd ? roomCatalog.validationModels(cwd, id) : [],
      };
    },
    async programId => {
      // Launcher preferences live in the shared app origin. Read the current value
      // in an isolated world, never an enabled flag supplied by the demo request.
      const win = ipcCtx.liveWindow();
      if (!win) return false;
      const requireEnabled = async () => {
        const disabled: unknown = await win.webContents.executeJavaScriptInIsolatedWorld(1013, [{
          code: `JSON.parse(localStorage.getItem('aha.launcher.prefs') ?? '{}').disabledClis ?? []`,
        }]).catch(() => null);
        if (win !== ipcCtx.liveWindow() || !Array.isArray(disabled)) throw Error('无法确认 Codex 启用状态，请复检后重试。');
        if (disabled.includes('codex')) throw Error('请先在设置中启用 Codex，再体验演示房。');
      };
      await requireEnabled();
      await localTools.refresh(['codex']);
      if (localTools.get('codex').programId !== programId) throw Error('Codex 程序已更改或不可用，请复检后重试。');
      if (!(await toolRegistration.checks.confirmAuth('codex'))) return false;
      await requireEnabled();
      return true;
    },
    provider => resolveDriverPermission(provider, getAgentPermissions()).state.readOnly, roomControl, relocation.directory, windowsModel);
  snapshotManager.onPostTurn = (root, version, agent) => {
    if (!roomWriters.has(agent)) rooms.written(root, version, agent);
  };
  app.once('will-quit', observeGitWrites(root => rooms.written(root)));
  app.once('will-quit', onAgentPermissionsChanged(() => rooms.refreshPermissions()));
  const invalidateSource = (id: LocalCliId, reason?: 'account' | CatalogInvalidation) => {
    accounts[id] = (accounts[id] ?? 0) + 1;
    if (id === 'codex') workbenchProof = undefined;
    roomCatalog.invalidate(id);
    if (reason === 'account') {
      catalogEpoch.set(id, randomUUID());
      if (AGENT_DRIVER_IDS.some(driver => driver === id)) agentSessions.forgetModels(id as AgentDriverId);
    }
    notifyCatalog(id, reason === 'account' ? undefined : reason);
  };
  let lastPath = localTools.pathIdentity();
  checkLaunchPath = () => {
    const current = localTools.pathIdentity();
    if (lastPath === current) return;
    lastPath = current;
    // The effective PATH can change without a new program or checks event.
    for (const id of LOCAL_CLI_IDS) invalidateSource(id, 'launch-path');
    rooms.refreshPermissions();
  };
  const lastPrograms = new Map<string, string | undefined>(localTools.list().map(t => [t.id, t.programId]));
  app.once('will-quit', localTools.onChange(tools => {
    checkLaunchPath?.();
    for (const { id, programId } of tools) {
      if (id === 'node' || id === 'git') continue;
      if (lastPrograms.get(id) !== programId) invalidateSource(id);
      lastPrograms.set(id, programId);
    }
    rooms.refreshPermissions();
  }));
  roomAudio=rooms;
  const offArtifactActivation=workstreamStore.onChanged((_,reason)=>{if(reason==='workstream:activated')activation++});
  app.once('will-quit',offArtifactActivation);
  const bindPolicy = (cwd: string) => bindArtifactPolicy(cwd, () => ({
    active: relocation.valid(cwd)?(workstreamStore.getActiveWorkstreamId() ?? workstreamStore.getDefaultWorkstreamId()):null,
    generation: activation,
    scopes: workstreamStore.listWorkstreams().map(w => ({
      id: w.id,
      // Agent working directories are execution state, not additional workspace grants.
      roots: w.repos.length ? w.repos.map(r => r.rootPath) : w.isDefault ? [] : [w.orchestratorCwd],
    })),
  }), id => {
    const ws = workstreamStore.getWorkstream(id);
    return profile.readOnly ||
      !ws || workstreamStore.isWorkstreamReadOnly(id) || !!workstreamService?.isDeleting(id) ||
      ws.autonomy.memberCeiling.policy === 'read-only' || !!ws.autonomy.memberCeiling.permission?.readOnly ||
      agentSessions.list().some(session => session.workstreamId === id && session.sessionRole === 'orchestrator' &&
        (session.permission.readOnly || session.policy === 'read-only'));
  });
  registerArtifactsIpc(ipcCtx, () => {
    const win = ipcCtx.liveWindow();
    if (!win) throw new Error('主窗口已关闭');
    if (!artifactHost) {
      artifactHost = new ArtifactViewHost(win, binding, registry, paths.artifactCache, terminalArtifacts,bindPolicy);
      if (!app.isPackaged && process.env.AHA_E2E_HIDE_WINDOW === '1') {
        Object.defineProperty(win, 'artifactTestHost', {value:artifactHost,configurable:true});
      }
      win.once('closed', () => { void rooms.closeAll().catch(error=>console.error('讨论室关闭失败',error));artifactHost = undefined; });
    }
    return artifactHost;
  },rooms,paths.runtime,relocation);
  app.once('will-quit', () => artifactHost?.disposeAll());
  app.on('browser-window-focus', (_event, win) => {
    if (win === ipcCtx.liveWindow()) notifyGitRefresh(ipcCtx);
  });
  registerWorkspaceFsIpc(ipcCtx);
  const mainWindowId = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : null);
  registerDialogIpc(ipcCtx, { authorize: mainWindowSenderPolicy(mainWindowId) });
  registerAsrIpc(createIpcGuard(mainWindowSenderPolicy(mainWindowId)));
  const isAppWindowSender = (id: number) =>
    id === settingsWindowSenderId() || (!!mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.id === id);
  const appWindowPolicy = appWindowSenderPolicy(isAppWindowSender);
  registerDiagnosticsIpc({
    authorize: appWindowPolicy,
    rendererLog,
    logsDir: paths.logs,
    persistenceState: () => persistenceFatal,
    exportBundle: async (event) => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      return exportRuntimeBundleInteractive(parent && !parent.isDestroyed() ? parent : null);
    },
  });

  const inspectUpdaterBusyWork = () => collectBusyWork({
    agentSessions: () => agentSessions.list(),
    workstreamAgents: () => workstreamStore.listWorkstreams()
      .filter((ws) => ws.status !== 'archived')
      .flatMap((ws) => workstreamStore.listAgents(ws.id)),
    swarmMembers: () => swarmStore.listSessions()
      .flatMap((session) => swarmStore.listMembers(session.id).map((member) => ({ ...member, swarmTitle: session.title }))),
    workstreamTasks: () => workstreamStore.listWorkstreams()
      .filter((ws) => ws.status !== 'archived')
      .flatMap((ws) => workstreamService.tasks.listTasks(ws.id)),
    terminals: () => shellPtyCtrl.tracker.listTerminals(),
    backgroundJobs: () => memoryTidyUp.activeProjects().map((key) => ({
      id: `memory-tidy:${key}`,
      label: `记忆整理 (${key})`,
    })),
  });

  const updaterBackend = createElectronUpdaterBackend({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
  });
  const appUpdater = new AppUpdaterService({
    currentVersion: app.getVersion(),
    currentExecutablePath: process.execPath,
    updateStatePath: paths.updateState,
    backend: updaterBackend,
    forceRunAfterInstall: !(updaterBackend.allowedLocalFeedUrl && process.env.AHA_UPDATE_TEST_SKIP_RELAUNCH === '1'),
    getSettings: () => getAppUpdateSettings(app.getVersion()),
    saveSettings: async (next) => {
      await updateSettings({ appUpdate: next });
      return getAppUpdateSettings(app.getVersion());
    },
    inspectBusyWork: inspectUpdaterBusyWork,
    createPreUpdateBackup: async () => {
      const generation = await runWholeProfileBackup();
      return {
        id: generation.id,
        createdAt: generation.manifest.createdAt,
        complete: generation.manifest.complete,
      };
    },
    confirmForceInstall: async (busyWork, targetVersion) => {
      const preview = busyWork.items.slice(0, 6).map((item) => `• ${item.label}${item.detail ? `（${item.detail}）` : ''}`).join('\n');
      const extra = busyWork.items.length > 6 ? `\n… 另有 ${busyWork.items.length - 6} 项正在运行` : '';
      const choice = await ask({
        type: 'warning',
        title: '确认停止任务并安装更新',
        message: `立即重启并安装 AhaStudio v${targetVersion}？`,
        detail: `${formatBusyWorkBrief(busyWork)}\n\n${preview}${extra}\n\n强行重启会中断这些运行中的 Agent、终端或任务。安装前仍会自动完成 V3 工作区完整备份；如果不想中断，请点击「取消」并选择「等待空闲后自动安装」。`,
        buttons: ['停止任务并安装', '取消'],
        confirm: true,
      });
      return choice === '停止任务并安装';
    },
    prepareForQuitAndInstall: async () => {
      if (quitting) throw new Error('应用正在退出');
      installingUpdate = true;
      quitting = true;
      platformReady = false;
      const timeoutMs = resolveQuitTimeoutMs();
      mainLog.info('shutdown', 'closing the runtime for an update install', { timeoutMs });
      try {
        // A hung child process or SQLite close aborts the handoff: the installer must never run
        // while the Profile is not confirmed closed. The updater then restarts the original version.
        await requireWithinDeadline(drainApp(), timeoutMs, {
          phase: () => shutdownPhases.snapshot().current,
          onTimeout: () => {
            const phases = shutdownPhases.snapshot();
            recordCrashBreadcrumb({
              kind: 'quit-timeout', severity: 'error',
              message: `update shutdown exceeded ${timeoutMs}ms in phase ${phases.current}`,
              detail: { ...phases, installingUpdate: true },
            }, { sync: true });
            mainLog.fatalSync('shutdown', 'update shutdown deadline exceeded; aborting the install handoff', {
              timeoutMs, installingUpdate: true, ...phases,
            });
          },
        });
        await offerInitializationRecovery();
        mainLog.info('shutdown', 'drained', { ...shutdownPhases.snapshot(), installingUpdate: true });
      } finally {
        await withDeadline(cleanupLowLevelResources(), FORCED_CLEANUP_MS, () => {
          mainLog.fatalSync('shutdown', 'low-level cleanup timed out', { installingUpdate: true });
        });
        closeSettingsWindow();
        drained = true;
        clearGpuMarker();
        await flushLogsAsync();
      }
    },
    onQuitAndInstallFailed: () => {
      if (!installingUpdate) return;
      flushLogsSync();
      try { app.relaunch(); } finally { app.exit(0); }
    },
  });

  runtimeProbes.updater = () => appUpdater.getSnapshot();
  const offUpdaterSessions = agentSessions.onSessionsChanged(() => appUpdater.notifyActivityChanged());
  const offUpdaterWorkstream = workstreamStore.onChanged(() => appUpdater.notifyActivityChanged());
  const offUpdaterPtyExit = shellPtyCtrl.onPtyExit(() => appUpdater.notifyActivityChanged());
  const onUpdaterSwarmChange = () => appUpdater.notifyActivityChanged();
  swarmChangeListeners.add(onUpdaterSwarmChange);

  const unregisterAppUpdateIpc = registerAppUpdateIpc({
    service: appUpdater,
    isPersonSender: isAppWindowSender,
  });
  disposeAppUpdate = () => {
    offUpdaterSessions();
    offUpdaterWorkstream();
    offUpdaterPtyExit();
    swarmChangeListeners.delete(onUpdaterSwarmChange);
    unregisterAppUpdateIpc();
    appUpdater.dispose();
  };

  registerSettingsIpc({
    cliEnvChanged: () => {
      localTools.syncDshEnvironment();
      toolRegistration.checks.syncCodexEnvironment();
      toolRegistration.checks.syncProviderEnvironments();
      for (const id of LOCAL_CLI_IDS) invalidateSource(id);
      rooms.refreshPermissions();
    },
    windowsSpeech: (op, id) => rooms.windowsSpeech(op, id),
    isPersonSender: isAppWindowSender,
    taskKindUsage: (kind) => agentModels.usage(kind).flatMap((id) => workstreamStore.getWorkstream(id)?.title ?? []),
  });
  registerSettingsWindowIpc({ authorize: appWindowPolicy });
  registerOnboardingIpc({
    host: onboarding,
    isMainWindow: (id) => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.id === id,
  });
  const toolRegistration = registerLocalToolsIpc({
    agySignedOut: async scope => roomCatalog.agySignedOut(await resolveCatalogScope('antigravity', scope)),
    reuseCodexStatus: () => rooms.allowsCatalog('codex')
      ? !!roomAuth.historyOwner(currentCodexSession())
      : toolRegistration.checks.sameCodexStatusSource(),
    codexIdentity: programId => codexContext(programId).contextId,
    accountChanged: id => { invalidateSource(id, 'account'); rooms.refreshPermissions(); },
    providerEnv: getCliEnv,
    codexAuth: {
      revision: () => getSettings().codexEnvRevision, env: () => getCliEnv('codex'),
      statusStamp: () => {
        // Discovery precedes checks.request. The scheduler can still hold the
        // previous backend version behind an unchanged launcher at this point.
        const { programId, verifiedVersion } = localTools.get('codex');
        if (verifiedVersion?.phase !== 'done' || verifiedVersion.issue || !verifiedVersion.version) return;
        const env = safeCliEnvOverlay(getCliEnv('codex'));
        return codexLoginStamp(env) && modelStamp('codex', programId, verifiedVersion.version, env);
      },
    },
    isPersonSender: isAppWindowSender,
    drivers: () => driverRegistry.list(),
    controlPlaneReady: () => swarmEndpointReady,
    shellPath: () => resolveDefaultShell(),
    mcpServerReady,
    terminalScriptDir: paths.terminalScripts,
    codexAccount: () => {
      const catalog = createCodexCatalog(true);
      accountCatalogs.add(catalog);
      return {
        readAccount: () => catalog.readAccount(),
        readRateLimits: () => catalog.readRateLimits(),
        dispose: async () => {
          try { await catalog.dispose(); } finally { accountCatalogs.delete(catalog); }
        },
      };
    },
  });
  catalogChecks = toolRegistration.checks;
  let lastRoomAuth = '';
  const catalogVersions = new Map<LocalCliId, string | null>();
  app.once('will-quit', toolRegistration.checks.onChange((snapshot, checksRevision) => {
    for (const { id, version } of snapshot) {
      if (id === 'git' || id === 'node' || version.phase !== 'done') continue;
      const next = version.issue ? null : version.version;
      if (catalogVersions.has(id) && catalogVersions.get(id) !== next)
        invalidateSource(id, id === 'antigravity' ? { checksRevision } : undefined);
      catalogVersions.set(id, next);
    }
    const auth = JSON.stringify([toolRegistration.checks.codexRoomAuth(localTools.get('codex').programId),
      ...toolRegistration.checks.snapshot(['claude', 'opencode', 'pi']).map(c => [c.auth?.phase, c.auth?.checkedAt, c.version.phase, c.version.version])]);
    if (lastRoomAuth !== auth) {
      lastRoomAuth = auth;
      if (workbenchProof && !verifiedCodexStamp()) withdrawWorkbenchCodex();
      rooms.refreshPermissions();
    }
  }));
  toolRegistration.checks.request(LOCAL_CLI_IDS, ['version']);
  disposeLocalTools = toolRegistration.dispose;
  registerDesktopIpc({ authorize: appWindowPolicy });
  windowControls = registerWindowControlsIpc({
    mainWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
    bootstrapDir: () => paths.bootstrap,
    authorize: appWindowPolicy,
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

  if (quitting) return;
  platformReady = true;
  createWindow();
  appUpdater.start();

  app.on('activate', () => {
    if (!quitting && BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}

void app.whenReady().then(() => {
  if (!gotLock || quitting) return;
  startup = startApp().catch(error => {
    if (quitting) return;
    if (appProfile) initializationFailure = startupError(error);
    else dialog.showErrorBox('无法打开工作区', startupError(error).message);
    app.quit();
  });
});

/** Stops services and closes the Profile. Each step names its phase so a timed-out quit can say where it hung. */
async function drainApp() {
  // Fence admission synchronously, before waiting for startup or any producer to stop.
  shutdownPhases.enter('fence-state-ipc');
  const accepted = stopStateIpc();
  try {
    shutdownPhases.enter('await-startup');
    await startup;
    shutdownPhases.enter('drain-state-ipc');
    await accepted;
    shutdownPhases.enter('dispose-orchestration-ipc');
    let disposeError: unknown;
    try { disposeOrchestration?.(); } catch (error) { disposeError = error; console.warn('[shutdown]', error); }
    shutdownPhases.enter('stop-platform');
    await stopPlatform?.().catch(error => {
      if (installingUpdate) throw error;
      console.warn('[shutdown] platform', error);
    });
    if (installingUpdate && disposeError) throw disposeError;
  } finally {
    // Also covers quit during openProfile, partial startup and failed initialization.
    shutdownPhases.enter('close-profile');
    await appProfile?.close();
  }
  shutdownPhases.enter('drained');
}

async function offerInitializationRecovery() {
  // Never run startApp twice in one process: protocol, IPC and service registration
  // may already have happened. Only offer a directory switch after confirmed close.
  if (initializationFailure) {
    for (;;) {
      const next = await recoverAtStartup({
        kind: 'failed', problem: 'initialization', error: initializationFailure,
        diagnostics: await diagnoseProfile(profileRoot, paths.backups),
      });
      if (next === 'again') continue;
      if (next === 'retry') app.relaunch();
      break;
    }
  }
}

async function cleanupLowLevelResources() {
  try {
    disposeAppUpdate?.();
    disposeAppUpdate = null;
  } catch { /* ignore */ }
  try {
    disposeAgentHooks?.();
    disposeAgentHooks = null;
    disposeLocalTools?.();
    disposeLocalTools = null;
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
    const server = agentHookServer;
    agentHookServer = null;
    await server?.stop();
  } catch { /* ignore */ }
  try {
    getPtyHost().killAll();
  } catch { /* ignore */ }
}

/** Best-effort cleanup after a timed-out drain; bounded so it cannot hold the exit either. */
const FORCED_CLEANUP_MS = 3_000;

async function quitAfterDrain(): Promise<void> {
  const timeoutMs = resolveQuitTimeoutMs();
  mainLog.info('shutdown', 'quit requested', { timeoutMs });
  const outcome = await withDeadline(drainApp(), timeoutMs, () => {
    const phases = shutdownPhases.snapshot();
    recordCrashBreadcrumb({
      kind: 'quit-timeout', severity: 'error',
      message: `shutdown exceeded ${timeoutMs}ms in phase ${phases.current}`, detail: phases,
    }, { sync: true });
    mainLog.fatalSync('shutdown', 'quit deadline exceeded; forcing exit', { timeoutMs, ...phases });
  });
  if (outcome.timedOut) {
    await withDeadline(cleanupLowLevelResources(), FORCED_CLEANUP_MS, () => {
      mainLog.fatalSync('shutdown', 'low-level cleanup also timed out');
    });
    clearGpuMarker();
    flushLogsSync();
    drained = true;
    app.exit(0);
    return;
  }
  try {
    if ('error' in outcome) throw outcome.error;
    await offerInitializationRecovery();
  } catch (error) {
    console.warn('[shutdown]', error);
    if (initializationFailure) dialog.showErrorBox('无法完成启动恢复', startupError(error).message);
  }
  mainLog.info('shutdown', 'drained', shutdownPhases.snapshot());
  await flushLogsAsync();
  drained = true;
  app.quit();
}

app.on('before-quit', (event) => {
  if (!drained) {
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    platformReady = false;
    void quitAfterDrain().catch((error) => {
      // Never strand the process half-stopped.
      mainLog.fatalSync('shutdown', 'quit sequence failed', error);
      clearGpuMarker();
      flushLogsSync();
      drained = true;
      app.exit(0);
    });
    return;
  }
  void cleanupLowLevelResources();
});

app.on('will-quit', () => {
  clearGpuMarker();
  flushLogsSync();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !installingUpdate) {
    app.quit();
  }
});
