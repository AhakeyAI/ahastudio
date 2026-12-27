import {watchLaunch,connected} from './launch-diagnostics.mjs';
// Shared harness for the real-Electron UI E2E specs: isolated temp roots, hidden-window launches
// through playwright-core's _electron, scripted native-dialog stubs installed in the main process,
// graceful-quit assertions, process leak checks and per-failure artifacts.

import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { buildIsolatedEnv, resolveGitDir } from './env.mjs';
import { killRootProcesses, listRootProcesses } from './processes.mjs';

const execFileAsync = promisify(execFile);

export const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
// The Electron npm package's index.js resolves the binary through path.txt; requiring the package
// itself is not an option here because the test run registers the ESM electron stub.
const electronDir = join(REPO_ROOT, 'node_modules', 'electron');
const electronBinary = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8').trim());
const GIT_DIR = resolveGitDir();

export const nonce = () => randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();

/** Polls `fn` until it returns truthy or the deadline passes; throws with `what` on timeout. */
export async function waitFor(what, fn, { timeoutMs = 30_000, intervalMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for: ${what}${lastError ? ` (last error: ${lastError.message})` : ''}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
  }
}

function artifactsRoot() {
  return process.env.AHA_E2E_ARTIFACTS_DIR
    ? resolve(process.env.AHA_E2E_ARTIFACTS_DIR)
    : join(REPO_ROOT, 'tests', 'e2e-ui', '.artifacts');
}

/** Per-test context: temp root, isolated env, artifacts and the list of launches. */
export async function createCtx(specName) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aha-e2e-ui-')));
  const userData = join(root, 'userData');
  mkdirSync(userData, { recursive: true });
  mkdirSync(join(root, 'home'), { recursive: true });
  const artifacts = join(artifactsRoot(), specName);
  return {
    root,
    userData,
    artifacts,
    env: buildIsolatedEnv(root, { gitDir: GIT_DIR }),
    launches: [],
    specName,
  };
}

/** Runs `git` inside the isolated environment. */
export async function git(ctx, args, cwd) {
  const { stdout } = await execFileAsync('git', args, { cwd, env: ctx.env, encoding: 'utf8' });
  return stdout.trim();
}

/** The main-process side of the dialog / shell stubs, installed once per launch. */
function installStubsScript() {
  return (electronModule) => {
    const { dialog, shell } = electronModule;
    const state = { queue: [], calls: [] };
    globalThis.__ahaE2eDialogs = state;
    const take = (kind, text) => {
      const index = state.queue.findIndex((item) => item.kind === kind
        && (kind !== 'messageBox' || !item.match || (text ?? '').includes(item.match)));
      return index >= 0 ? state.queue.splice(index, 1)[0] : null;
    };
    const optionsOf = (args) => (args.length >= 2 ? args[1] : args[0]) ?? {};
    dialog.showOpenDialog = (...args) => {
      const options = optionsOf(args);
      const expectation = take('openDialog');
      state.calls.push({
        kind: 'openDialog', title: options.title ?? null, unexpected: !expectation,
        properties: options.properties ?? [],
      });
      if (!expectation) return Promise.resolve({ canceled: true, filePaths: [] });
      return Promise.resolve({ canceled: !!expectation.canceled, filePaths: expectation.filePaths });
    };
    dialog.showSaveDialog = (...args) => {
      const options = optionsOf(args);
      const expectation = take('saveDialog');
      state.calls.push({ kind: 'saveDialog', title: options.title ?? null, unexpected: !expectation });
      if (!expectation) return Promise.resolve({ canceled: true, filePath: '' });
      return Promise.resolve({ canceled: false, filePath: expectation.filePath ?? '' });
    };
    dialog.showMessageBox = (...args) => {
      const options = optionsOf(args);
      const text = `${options.title ?? ''}\n${options.message ?? ''}\n${options.detail ?? ''}`;
      const expectation = take('messageBox', text);
      const buttons = Array.isArray(options.buttons) ? options.buttons : [];
      const cancelId = typeof options.cancelId === 'number' ? options.cancelId : Math.max(0, buttons.length - 1);
      let response = cancelId;
      let matched = false;
      if (expectation) {
        matched = true;
        const index = buttons.indexOf(expectation.button);
        if (index >= 0) response = index;
        else state.calls.push({
          kind: 'messageBox-error', unexpected: true,
          error: `button label not found: ${expectation.button}`, buttons,
        });
      }
      state.calls.push({
        kind: 'messageBox', title: options.title ?? null, message: options.message ?? null,
        detail: options.detail ?? null, buttons, response, defaultId: options.defaultId, cancelId, unexpected: !matched,
      });
      return Promise.resolve({ response, checkboxChecked: false });
    };
    dialog.showErrorBox = (title, content) => {
      state.calls.push({ kind: 'errorBox', title, message: content, unexpected: true });
    };
    shell.showItemInFolder = (path) => {
      state.calls.push({ kind: 'showItemInFolder', path, unexpected: false });
    };
    shell.openPath = (path) => {
      state.calls.push({ kind: 'openPath', path, unexpected: false });
      return Promise.resolve('');
    };
    shell.openExternal = (url) => {
      state.calls.push({ kind: 'openExternal', url, unexpected: false });
      return Promise.resolve();
    };
    return true;
  };
}

/**
 * Launches the real built app hidden, installs the dialog stubs, asserts the isolation guards and
 * returns the launch handle. `ctx` tracks it for artifacts and teardown.
 */
export async function launchApp(ctx, { label, roomShell = false, firstRun = false, expectBlocked = false } = {}) {
  const index = ctx.launches.length;
  const fixtureOnly = firstRun || expectBlocked || ctx.env.AHA_E2E_FIXTURE_ONLY === '1';
  const entry = fixtureOnly ? join(REPO_ROOT, 'tests/e2e-ui/support/room-bootstrap.mjs') : REPO_ROOT;
  const env = { ...ctx.env };
  if (firstRun) assert.equal(existsSync(join(ctx.userData, 'profiles/default/profile.json')), false, 'never prebuild first run');
  if (fixtureOnly && process.platform !== 'win32') env.PATH = [ctx.root, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  const electronApp = await electron.launch({
    executablePath: electronBinary,
    args: [entry, `--user-data-dir=${ctx.userData}`],
    cwd: REPO_ROOT,
    env,
    timeout: 60_000,
  });
  const output = [];
  const child = electronApp.process();
  const capture = (stream) => {
    if (!stream) return;
    stream.on('data', (chunk) => {
      output.push(chunk);
      if (output.length > 4000) output.splice(0, output.length - 4000);
    });
  };
  capture(child.stdout);
  capture(child.stderr);
  const launch = {
    electronApp,
    child,
    ctx,
    index,
    label: label ?? `launch-${index}`,
    output,
    tracingStarted: false,
    backgroundThrottlingDisabled: false,
  };
  watchLaunch(launch);
  ctx.launches.push(launch);

  const context = electronApp.context();
  await context.tracing.start({ screenshots: true, snapshots: true });
  launch.tracingStarted = true;

  // Isolation guards first: the app must run on the temp userData, unpackaged, hidden.
  await electronApp.evaluate(({ app }, userDataPath) => {
    const actual = app.getPath('userData');
    if (actual !== userDataPath) {
      throw new Error(`userData mismatch: app uses ${actual}, expected ${userDataPath} — aborting before any damage`);
    }
    if (app.isPackaged) throw new Error('app must not be packaged in the E2E harness');
  }, ctx.userData);

  if (fixtureOnly) {
    const startup = await waitFor('a real main window or native startup blocker', () =>
      electronApp.evaluate(({ BrowserWindow }) => {
        const dialogs = globalThis.__ahaStartupDialogs;
        const windows = BrowserWindow.getAllWindows().length;
        return dialogs && (dialogs.length || windows) ? { dialogs, windows } : null;
      }));
    if (expectBlocked) {
      assert.equal(startup.windows, 0);
      assert.equal(startup.dialogs.length, 1);
      launch.blocker = startup.dialogs[0];
      await electronApp.evaluate(installStubsScript());
      return launch;
    }
    assert.deepEqual(startup.dialogs, [], 'no native dialog before the main window');
  }
  await electronApp.evaluate(installStubsScript());

  const page = await electronApp.firstWindow();
  await electronApp.evaluate(({ BrowserWindow }) => {
    const visible = BrowserWindow.getAllWindows().filter((win) => win.isVisible());
    if (visible.length) {
      throw new Error(`${visible.length} window(s) visible — stale build without the hidden-window hook, run npm run build`);
    }
    for (const win of BrowserWindow.getAllWindows()) {
      win.setContentSize(1280, 800);
    }
  });

  // Emulate a standard 1920x1080 desktop display (with the 1280x800 viewport) so headless CI
  // hosts with small virtual monitors (e.g. GitHub Actions Windows at 1024x768, whose
  // screen.availHeight is below DirPickerModal's 900px native-dialog threshold) still route
  // folder picking through window.vibeMeet.pickCwd() / dialog.showOpenDialog. Keep the CDP
  // session alive for the lifetime of the window so Chromium retains the override.
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
    screenWidth: 1920,
    screenHeight: 1080,
  });
  launch.cdp = cdp;
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));

  // Hidden windows throttle rendering on some platforms; verify rAF and lift throttling if needed.
  // Resolves true with the first frame; only the deadline resolves false.
  const rafFires = await page.evaluate(() => new Promise((resolvePromise) => {
    requestAnimationFrame(() => resolvePromise(true));
    setTimeout(() => resolvePromise(false), 1_500);
  }));
  if (!rafFires) {
    await electronApp.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.setBackgroundThrottling(false);
    });
    launch.backgroundThrottlingDisabled = true;
  }
  launch.page = page;

  // Let the room consume the one-shot invitation before querying it from this test.
  await page.locator('.room-shell').waitFor({timeout:30000});
  if (firstRun) await page.locator('.room-onboarding').waitFor();
  if(!roomShell) await page.getByRole('button',{name:'开发工作台'}).click();
  if(!roomShell) await page.locator('.wl, .local-terminal-workspace').first().waitFor({ state: 'visible', timeout: 30_000 });
  const onboarding = await page.evaluate(() => window.vibeMeet.onboarding.get().catch(() => null));
  assert.ok(
    !onboarding || onboarding.autoShow !== true,
    `onboarding invitation must already be consumed: ${JSON.stringify(onboarding)}`,
  );
  if (!firstRun) assert.equal(await page.locator('.room-onboarding').count(), 0);
  assert.equal(
    await page.locator('.workspace-overlay.is-quick-start').count(),
    0,
    'quick-start overlay must never open with a pre-initialized Profile',
  );
  return launch;
}

/** Test-side API of the scripted native dialogs for one launch. */
export function dialogs(launch) {
  const { electronApp } = launch;
  return {
    nextOpenDialog: (expectation) => electronApp.evaluate((_electron, exp) => {
      globalThis.__ahaE2eDialogs.queue.push({ kind: 'openDialog', ...exp });
    }, expectation),
    nextMessageBox: (expectation) => electronApp.evaluate((_electron, exp) => {
      globalThis.__ahaE2eDialogs.queue.push({ kind: 'messageBox', ...exp });
    }, expectation),
    nextSaveDialog: (expectation) => electronApp.evaluate((_electron, exp) => {
      globalThis.__ahaE2eDialogs.queue.push({ kind: 'saveDialog', ...exp });
    }, expectation),
    calls: () => electronApp.evaluate(() => globalThis.__ahaE2eDialogs.calls.slice()),
    assertClean: async () => {
      const state = await electronApp.evaluate(() => ({
        calls: globalThis.__ahaE2eDialogs.calls.slice(),
        queue: globalThis.__ahaE2eDialogs.queue.slice(),
      })).catch(() => null);
      if (!state) return; // app already gone: the quit assertions cover it
      const unexpected = state.calls.filter((call) => call.unexpected);
      assert.deepEqual(unexpected, [], `no unexpected native dialog / shell calls: ${JSON.stringify(unexpected)}`);
      assert.deepEqual(state.queue, [], `no unconsumed dialog expectations: ${JSON.stringify(state.queue)}`);
    },
  };
}

/** Asserts no BrowserWindow is visible (teardown invariant). */
export async function assertNoVisibleWindow(launch) {
  await launch.electronApp.evaluate(({ BrowserWindow }) => {
    const visible = BrowserWindow.getAllWindows().filter((win) => win.isVisible());
    if (visible.length) throw new Error(`${visible.length} window(s) visible at teardown`);
  }).catch((error) => {
    if (/target|closed|destroyed/i.test(error.message)) return; // app already gone
    throw error;
  });
}

/** Matching `shutdown` records in main.log. */
function shutdownLogRecords(userData, pattern) {
  let text = '';
  try {
    text = readFileSync(join(userData, 'runtime', 'logs', 'main.log'), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter((line) => pattern.test(line));
}

function fatalShutdownRecords(userData) {
  return shutdownLogRecords(userData, / FATAL \[\d+\] \[shutdown\] /);
}

function drainedShutdownRecords(userData) {
  return shutdownLogRecords(userData, / INFO  \[\d+\] \[shutdown\] drained\b/);
}

/**
 * Graceful quit: asserts the teardown invariants (no visible window, no unexpected or unconsumed
 * native dialog calls), keeps the trace, then quits through app.quit() and waits for the process
 * to exit by itself. Proof that the exit was the app's own drain: `will-quit` is only reachable
 * once main's before-quit gate saw the drain finish — the forced paths leave through app.exit(),
 * which skips `will-quit`, after a synchronous FATAL shutdown record — and `main.log` records the
 * flushed `[shutdown] drained` info entry.
 */
export async function quitApp(launch, trigger) {
  const { electronApp, child, ctx, index } = launch;
  await assertNoVisibleWindow(launch);
  await dialogs(launch).assertClean();

  // The trace belongs to this launch; the app is still alive, so stop it into the root now —
  // after the quit the connection is gone and the data would be lost.
  if (launch.tracingStarted) {
    const tracesDir = join(ctx.root, 'traces');
    mkdirSync(tracesDir, { recursive: true });
    const tracePath = join(tracesDir, `trace-${index}.zip`);
    await electronApp.context().tracing.stop({ path: tracePath }).catch(() => {});
    launch.tracingStarted = false;
    launch.tracePath = tracePath;
  }

  const willQuitMarker = join(ctx.root, `will-quit-${index}.marker`);
  await electronApp.evaluate(({ app }, markerPath) => {
    const { writeFileSync: write } = process.getBuiltinModule('node:fs');
    app.once('will-quit', () => {
      try { write(markerPath, new Date().toISOString()); } catch { /* the missing marker fails the test */ }
    });
  }, willQuitMarker);

  const fatalBefore = fatalShutdownRecords(ctx.userData).length;
  const drainedBefore = drainedShutdownRecords(ctx.userData).length;
  const exited = once(child, 'exit');
  if (trigger) await trigger();
  else void electronApp.evaluate(({ app }) => app.quit()).catch(() => { /* target closed mid-evaluate */ });
  let deadline;
  const result = await Promise.race([
    exited,
    new Promise((resolvePromise) => { deadline = setTimeout(() => resolvePromise('timeout'), 30_000); }),
  ]).finally(() => clearTimeout(deadline));
  assert.notEqual(result, 'timeout', 'electron process must exit by itself within 30s of app.quit()');
  const [code, signal] = result;
  launch.exitCode = code;
  assert.equal(code, 0, `electron must exit 0, got code=${code} signal=${signal}`);
  assert.ok(existsSync(willQuitMarker), 'will-quit must have fired: the app left through its own drained quit');
  const fatal = fatalShutdownRecords(ctx.userData).slice(fatalBefore);
  assert.deepEqual(fatal, [], `no FATAL shutdown record for this launch: ${fatal.join(' | ')}`);
  const drained = drainedShutdownRecords(ctx.userData).slice(drainedBefore);
  assert.equal(drained.length, 1, `expected one flushed [shutdown] drained record for this launch, got: ${drained.join(' | ')}`);
}

/** After the final quit: no leftover process, no daemon metadata. */
export async function leakCheck(ctx) {
  const gone = await waitFor('no leftover Electron / terminal-daemon process', async () => {
    const rows = await listRootProcesses(ctx.root);
    return rows.length === 0;
  }, { timeoutMs: 20_000, intervalMs: 400 }).catch((error) => error);
  if (gone instanceof Error) {
    const rows = await listRootProcesses(ctx.root);
    throw new Error(`${gone.message}: ${rows.map((row) => `${row.pid} ${(row.cmdline ?? '').slice(0, 200)}`).join(' | ')}`);
  }
  const daemonJson = join(ctx.userData, 'runtime', 'terminal-daemon', 'daemon.json');
  assert.ok(!existsSync(daemonJson), 'terminal-daemon daemon.json must be gone');
}

/** Failure artifacts: traces, screenshots, runtime logs and the electron output for every launch. */
export async function saveArtifacts(ctx) {
  mkdirSync(ctx.artifacts, { recursive: true });
  const several = ctx.launches.length > 1;
  for (const [index, launch] of ctx.launches.entries()) {
    writeFileSync(join(ctx.artifacts,`lifecycle-${index}.json`), JSON.stringify(launch.lifecycle,null,2));
    const traceName = several ? `trace-${index}.zip` : 'trace.zip';
    if (launch.tracePath && existsSync(launch.tracePath)) {
      // Tracing was stopped into the root before the app quit (quitApp).
      cpSync(launch.tracePath, join(ctx.artifacts, traceName));
    } else if (launch.tracingStarted && connected(launch)) {
      // The launch is still alive (failure mid-test): stop its tracing directly.
      await launch.electronApp.context().tracing.stop({ path: join(ctx.artifacts, traceName) }).catch(() => {});
      launch.tracingStarted = false;
    }
    if (launch.page && connected(launch)) {
      const shotName = several ? `screenshot-${index}.png` : 'screenshot.png';
      await launch.page.screenshot({ path: join(ctx.artifacts, shotName) }).catch(() => {});
    }
    const logName = several ? `electron-${index}.log` : 'electron.log';
    writeFileSync(join(ctx.artifacts, logName), Buffer.concat(
      launch.output.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))),
    ));
  }
  const logs = join(ctx.userData, 'runtime', 'logs');
  if (existsSync(logs)) cpSync(logs, join(ctx.artifacts, 'runtime-logs'), { recursive: true });
}

/** Stops tracing without keeping it (success path). */
export async function discardArtifacts(ctx) {
  for (const launch of ctx.launches) {
    if (launch.tracingStarted) {
      await launch.electronApp.context().tracing.stop().catch(() => {});
      launch.tracingStarted = false;
    }
  }
}

/** Failure hygiene: after the test's own assertions, force-kill leftovers and remove the root. */
export async function hygiene(ctx) {
  try { await killRootProcesses(ctx.root); } catch { /* best effort */ }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(ctx.root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
      break;
    } catch {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    }
  }
}

/**
 * The spec wrapper every golden path uses: fresh context, artifact collection on failure, the
 * one-line timing log and failure hygiene. The test body receives (t, ctx).
 */
export function spec(specName, testName, fn) {
  test(testName, { timeout: 240_000 }, async (t) => {
    const started = Date.now();
    const ctx = await createCtx(specName);
    let failure = null;
    try {
      await fn(t, ctx);
    } catch (error) {
      failure = error;
    }
    if (!failure) {
      // Success path: the root must be removable — a residue proves an open handle or a leftover.
      try {
        rmSync(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        assert.ok(!existsSync(ctx.root), `temp root must be gone after cleanup, still exists: ${ctx.root}`);
      } catch (error) {
        failure = error;
      }
    }
    if (failure) {
      for(const launch of ctx.launches) launch.lifecycle.firstError??=failure.stack??String(failure);
      await saveArtifacts(ctx).catch(() => {});
      await hygiene(ctx).catch(error => t.diagnostic(String(error)));
      console.log(`[e2e-ui] ${specName} FAILED in ${Date.now() - started} ms: ${failure.message}`);
      throw failure;
    }
    await discardArtifacts(ctx).catch(() => {});
    console.log(`[e2e-ui] ${specName} passed in ${Date.now() - started} ms`);
  });
}

// ---------- Terminal helpers ----------

/** Text of every rendered row of the visible xterm(s), one entry per row. */
export async function terminalRows(page) {
  return page.evaluate(() => {
    const rows = [];
    for (const container of document.querySelectorAll('.xterm-rows')) {
      if (!(container instanceof HTMLElement)) continue;
      if (container.offsetWidth === 0 && container.offsetHeight === 0) continue;
      for (const row of container.children) rows.push(row.textContent ?? '');
    }
    return rows;
  });
}

/** Polls until some rendered terminal line, trimmed, equals the marker exactly. */
export async function expectMarkerLine(page, marker, { timeoutMs = 30_000 } = {}) {
  await waitFor(`terminal line exactly "${marker}"`, async () => {
    const rows = await terminalRows(page);
    return rows.some((row) => row.trim() === marker);
  }, { timeoutMs });
}

/**
 * Focuses the visible xterm and types a command with real keyboard events. Input typed before the
 * PTY is connected is silently dropped by the terminal session, so this first waits for the shell
 * prompt to render, and after typing it waits for the command to echo back at the prompt — the
 * proof the keystrokes actually reached the shell.
 */
export async function typeInTerminal(page, command) {
  await waitFor('shell prompt rendered in terminal', async () => {
    const rows = await terminalRows(page);
    return rows.some((row) => row.trim().length > 0);
  }, { timeoutMs: 30_000 });
  const surface = page.locator('.xterm:visible').last();
  await surface.click();
  await page.keyboard.type(command, { delay: 5 });
  // A long prompt wraps the echoed command across xterm rows, so compare whitespace-stripped.
  await waitFor('typed command echoed at the prompt', async () => {
    const rows = await terminalRows(page);
    return rows.join('').replace(/\s+/g, '').includes(command.replace(/\s+/g, ''));
  }, { timeoutMs: 15_000 });
  await page.keyboard.press('Enter');
}

/**
 * Opens a terminal through the real UI: the new-conversation dialog, the 「本地 Shell」 surface,
 * 「打开 Shell」. Click-only entry points (the keyboard shortcut is platform-dependent and dead
 * while a terminal has focus): the landing action on the landing page, otherwise the folder row's
 * own 「在 … 新建对话」 action in the sidebar. Waits for the xterm to render.
 */
export async function openTerminalTab(page) {
  const landingAction = page.getByRole('button', { name: /新建单 Agent 对话/ });
  if (await landingAction.isVisible().catch(() => false)) {
    await landingAction.click();
  } else {
    const folderAction = page.getByRole('button', { name: /在 .+ 新建对话/ }).first();
    if (!(await folderAction.isVisible().catch(() => false))) {
      throw new Error('openTerminalTab: neither the landing action nor a folder 「新建对话」 row action is visible');
    }
    await folderAction.click();
  }
  const dialog = page.locator('.ncm');
  await dialog.waitFor({ state: 'visible', timeout: 15_000 });
  await dialog.getByRole('radio', { name: '本地 Shell' }).click();
  await dialog.getByRole('button', { name: '打开 Shell' }).click();
  await page.locator('.xterm:visible').first().waitFor({ state: 'visible', timeout: 30_000 });
}

/**
 * Closes the active terminal through the product's close shortcut (Ctrl+Shift+W, valid on every
 * platform here), confirming 「关闭并终止」 when the pane still runs a process — the same
 * confirmation the UI shows. Polls until the visible xterm is gone, clicking the confirmation the
 * moment it appears.
 */
export async function closeActiveTerminalTab(page) {
  await page.keyboard.press('Control+Shift+w');
  const confirm = page.locator('[data-pane-close-confirm]');
  let confirmed = false;
  await waitFor('terminal close confirmed and xterm gone', async () => {
    if ((await page.locator('.xterm:visible').count()) === 0) return true;
    if (!confirmed && await confirm.isVisible().catch(() => false)) {
      await confirm.getByRole('button', { name: /关闭并终止/ }).click();
      confirmed = true;
    }
    return false;
  }, { timeoutMs: 15_000 });
}

/**
 * Adds a project folder through the real UI: the sidebar / landing add-folder control, the scripted
 * native open dialog and the Worker-access grant confirmation. Enqueue the dialog answers first.
 */
export async function addFolderViaUi(page) {
  await page.getByRole('button', { name: '添加项目目录', exact: true }).click();
}

