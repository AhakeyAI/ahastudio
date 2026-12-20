import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ipcMain, webContents } from 'electron';

import {
  compareSemver,
  resolveLocalTestFeedUrl,
  validateUpdateCandidate,
  validateUpdateSourceUrl,
  verifyDownloadedInstaller,
} from '../dist-electron/updater/update-security.js';
import {
  describeUpdateContextForStartupRecovery,
  readUpdateAttempt,
  reconcileUpdateAttemptOnStartup,
  writeUpdateAttempt,
} from '../dist-electron/updater/update-attempt-store.js';
import { collectBusyWork, formatBusyWorkBrief } from '../dist-electron/updater/busy-work.js';
import { AppUpdaterService } from '../dist-electron/updater/app-updater-service.js';
import { formatReleaseNotes, normalizeAppUpdateSettings, parseAppUpdateSettingsPatch } from '../dist-electron/updater/update-types.js';
import { registerAppUpdateIpc } from '../dist-electron/ipc/app-update.js';

function sha512Base64(buf) {
  return createHash('sha512').update(buf).digest('base64');
}

test('semver ordering and stable vs beta channel isolation refuse prereleases on stable and prevent downgrade', () => {
  assert.equal(compareSemver('0.1.0', '0.1.1'), -1);
  assert.equal(compareSemver('0.2.0-beta.1', '0.2.0'), -1);
  assert.equal(compareSemver('0.2.0-beta.2', '0.2.0-beta.10'), -1);
  assert.equal(compareSemver('0.2.0', '0.2.0'), 0);

  // Stable channel strictly rejects prerelease versions.
  const rejectedBeta = validateUpdateCandidate({ currentVersion: '0.1.0', candidateVersion: '0.2.0-beta.1', channel: 'stable' });
  assert.equal(rejectedBeta.ok, false);
  assert.equal(rejectedBeta.code, 'CHANNEL_ISOLATION_VIOLATION');

  // Stable channel accepts newer stable releases.
  const acceptedStable = validateUpdateCandidate({ currentVersion: '0.1.0', candidateVersion: '0.2.0', channel: 'stable' });
  assert.deepEqual(acceptedStable, { ok: true, version: '0.2.0', isPrerelease: false });

  // Beta channel accepts newer prereleases AND newer stable releases.
  const acceptedBeta = validateUpdateCandidate({ currentVersion: '0.1.0', candidateVersion: '0.2.0-beta.1', channel: 'beta' });
  assert.deepEqual(acceptedBeta, { ok: true, version: '0.2.0-beta.1', isPrerelease: true });
  const graduatedStable = validateUpdateCandidate({ currentVersion: '0.2.0-beta.1', candidateVersion: '0.2.0', channel: 'beta' });
  assert.deepEqual(graduatedStable, { ok: true, version: '0.2.0', isPrerelease: false });

  // Downgrade (e.g., switching beta -> stable on 0.2.0-beta.1 when latest stable is 0.1.9) is refused to protect V3 DB schema.
  const refusedDowngrade = validateUpdateCandidate({ currentVersion: '0.2.0-beta.1', candidateVersion: '0.1.9', channel: 'stable' });
  assert.equal(refusedDowngrade.ok, false);
  assert.equal(refusedDowngrade.code, 'NOT_NEWER');
});

test('source origin validation pins official GitHub Releases and allows only loopback test feeds', () => {
  assert.equal(validateUpdateSourceUrl('https://github.com/AhakeyAI/ahastudio/releases/download/v0.2.0/AhaStudio-0.2.0-win-x64.exe').ok, true);
  assert.equal(validateUpdateSourceUrl('https://objects.githubusercontent.com/github-production-release-asset-123/installer.exe').ok, true);
  assert.equal(validateUpdateSourceUrl('AhaStudio-0.2.0-win-x64.exe').ok, true);

  // Reject wrong repo, HTTP downgrade, untrusted domain, and path traversal.
  assert.equal(validateUpdateSourceUrl('https://github.com/evil/ahastudio/releases/download/v0.2.0/a.exe').ok, false);
  assert.equal(validateUpdateSourceUrl('http://github.com/AhakeyAI/ahastudio/releases/download/v0.2.0/a.exe').ok, false);
  assert.equal(validateUpdateSourceUrl('https://evil.example.com/AhaStudio-0.2.0-win-x64.exe').ok, false);
  assert.equal(validateUpdateSourceUrl('../evil.exe').ok, false);
  assert.equal(validateUpdateSourceUrl('file:///C:/evil.exe').ok, false);

  // Test feed override accepts ONLY loopback hosts.
  assert.equal(resolveLocalTestFeedUrl('http://127.0.0.1:45678/feed/'), 'http://127.0.0.1:45678/feed');
  assert.equal(resolveLocalTestFeedUrl('http://localhost:8080'), 'http://localhost:8080');
  assert.equal(resolveLocalTestFeedUrl('https://evil.example.com/feed'), null);
  assert.equal(resolveLocalTestFeedUrl('http://192.168.1.50:8080/feed'), null);

  assert.equal(
    validateUpdateSourceUrl('http://127.0.0.1:45678/AhaStudio-0.1.1-win-x64.exe', {
      allowedLocalFeedUrl: 'http://127.0.0.1:45678',
    }).ok,
    true,
  );
  assert.equal(
    validateUpdateSourceUrl('http://127.0.0.1:9999/AhaStudio-0.1.1-win-x64.exe', {
      allowedLocalFeedUrl: 'http://127.0.0.1:45678',
    }).ok,
    false,
  );
});

test('downloaded installer verification checks binary header, size, SHA-512 and publisher signature pinning', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-updater-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const validExe = join(dir, 'AhaStudio-0.2.0-win-x64.exe');
  const pePayload = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(128, 0x42)]);
  writeFileSync(validExe, pePayload);
  const expectedSha = sha512Base64(pePayload);

  const unsignedCheck = await verifyDownloadedInstaller({
    filePath: validExe,
    expectedSha512: expectedSha,
    expectedSize: pePayload.length,
    platform: 'win32',
    currentExecutablePath: validExe,
    inspectSignature: async () => ({ status: 'NotSigned', thumbprint: null, subject: null }),
  });
  assert.equal(unsignedCheck.ok, true);
  assert.equal(unsignedCheck.signatureStatus, 'unsigned-local');

  // Corrupt SHA-512 fails.
  const wrongSha = await verifyDownloadedInstaller({
    filePath: validExe,
    expectedSha512: sha512Base64(Buffer.from('different')),
    expectedSize: pePayload.length,
    platform: 'win32',
    inspectSignature: async () => ({ status: 'NotSigned', thumbprint: null, subject: null }),
  });
  assert.equal(wrongSha.ok, false);
  assert.equal(wrongSha.code, 'HASH_MISMATCH');

  // Wrong size fails.
  const wrongSize = await verifyDownloadedInstaller({
    filePath: validExe,
    expectedSha512: expectedSha,
    expectedSize: pePayload.length + 1,
    platform: 'win32',
    inspectSignature: async () => ({ status: 'NotSigned', thumbprint: null, subject: null }),
  });
  assert.equal(wrongSize.ok, false);
  assert.equal(wrongSize.code, 'SIZE_MISMATCH');

  // Non-PE header disguised as .exe fails.
  const fakeExe = join(dir, 'fake.exe');
  const fakeBytes = Buffer.from('not-a-pe-executable');
  writeFileSync(fakeExe, fakeBytes);
  const badHeader = await verifyDownloadedInstaller({
    filePath: fakeExe,
    expectedSha512: sha512Base64(fakeBytes),
    platform: 'win32',
    inspectSignature: async () => ({ status: 'NotSigned', thumbprint: null, subject: null }),
  });
  assert.equal(badHeader.ok, false);
  assert.equal(badHeader.code, 'INVALID_FILE');

  // When current app is signed, installer MUST carry matching valid publisher signature.
  const currentExe = join(dir, 'current.exe');
  writeFileSync(currentExe, pePayload);
  const sigMismatch = await verifyDownloadedInstaller({
    filePath: validExe,
    expectedSha512: expectedSha,
    platform: 'win32',
    currentExecutablePath: currentExe,
    inspectSignature: async (p) => (
      p === currentExe
        ? { status: 'Valid', thumbprint: 'AAA111', subject: 'CN=AhaStudio' }
        : { status: 'Valid', thumbprint: 'BBB222', subject: 'CN=OtherPublisher' }
    ),
  });
  assert.equal(sigMismatch.ok, false);
  assert.equal(sigMismatch.code, 'SIGNATURE_MISMATCH');

  const sigMatch = await verifyDownloadedInstaller({
    filePath: validExe,
    expectedSha512: expectedSha,
    platform: 'win32',
    currentExecutablePath: currentExe,
    inspectSignature: async () => ({ status: 'Valid', thumbprint: 'AAA111', subject: 'CN=AhaStudio' }),
  });
  assert.equal(sigMatch.ok, true);
  assert.equal(sigMatch.signatureStatus, 'verified');
});

test('busy-work detector aggregates running agents, terminals, tasks and deduplicates swarm members', () => {
  const busy = collectBusyWork({
    agentSessions: () => [
      { id: 's1', title: '主会话', provider: 'codex', status: 'running' },
      { id: 's2', title: '空闲会话', provider: 'claude', status: 'idle' },
    ],
    workstreamAgents: () => [
      { id: 'wsa1', handle: 'coder', title: 'Coder', status: 'running', swarmMemberId: 'm1' },
      { id: 'wsa2', handle: 'old', title: 'Archived', status: 'running', archived: 'computer-kept' },
    ],
    swarmMembers: () => [
      { id: 'm1', name: 'coder', state: 'working', swarmTitle: 'Team' }, // deduplicated
      { id: 'm2', name: 'tester', state: 'working', swarmTitle: 'Team' },
    ],
    workstreamTasks: () => [
      { id: 'TASK-1', title: '补齐更新体系', status: 'in_progress' },
      { id: 'TASK-2', title: '已完成任务', status: 'done' },
    ],
    terminals: () => [
      { ptyId: 'local-1', title: 'PowerShell', alive: true },
      { ptyId: 'local-2', title: 'Closed', alive: false },
    ],
    backgroundJobs: () => [{ id: 'tidy:p1', label: '记忆整理' }],
  });

  assert.equal(busy.busy, true);
  assert.equal(busy.agents, 3);
  assert.equal(busy.terminals, 1);
  assert.equal(busy.tasks, 1);
  assert.equal(busy.backgroundJobs, 1);
  assert.match(formatBusyWorkBrief(busy), /3 个运行中的 Agent/);
  assert.match(formatBusyWorkBrief(busy), /1 个活动终端/);
  assert.match(formatBusyWorkBrief(busy), /1 个进行中的任务/);
});

test('update attempt store reconciles succeeded vs failed-reverted launches and annotates startup recovery', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-updater-attempt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'app-update-state.json');

  // Case 1: update was in-flight (0.1.0 -> 0.1.1), installer failed and 0.1.0 started back up.
  writeUpdateAttempt(statePath, {
    attemptId: 'attempt-1',
    status: 'installing',
    fromVersion: '0.1.0',
    toVersion: '0.1.1',
    channel: 'stable',
    backupId: '11111111-1111-4111-8111-111111111111',
    backupCreatedAt: 1734000000000,
    installerSha512: 'sha',
    startedAt: 1734000001000,
    acknowledged: false,
  });

  const reverted = reconcileUpdateAttemptOnStartup(statePath, '0.1.0', 1734000010000);
  assert.equal(reverted.record?.status, 'failed');
  assert.equal(reverted.recoveryNotice?.kind, 'install-failed-reverted');
  assert.match(reverted.recoveryNotice?.message ?? '', /0\.1\.1.*0\.1\.0/);
  assert.equal(readUpdateAttempt(statePath)?.status, 'failed');

  // Case 2: update succeeded (0.1.0 -> 0.1.1) and 0.1.1 started.
  writeUpdateAttempt(statePath, {
    attemptId: 'attempt-2',
    status: 'installing',
    fromVersion: '0.1.0',
    toVersion: '0.1.1',
    channel: 'stable',
    backupId: '22222222-2222-4222-8222-222222222222',
    backupCreatedAt: 1734000000000,
    installerSha512: 'sha',
    startedAt: 1734000001000,
    acknowledged: false,
  });
  const ctx = describeUpdateContextForStartupRecovery(statePath, '0.1.1');
  assert.equal(ctx?.backupId, '22222222-2222-4222-8222-222222222222');
  assert.match(ctx?.note ?? '', /0\.1\.0.*0\.1\.1/);

  const succeeded = reconcileUpdateAttemptOnStartup(statePath, '0.1.1', 1734000020000);
  assert.equal(succeeded.record?.status, 'succeeded');
  assert.equal(succeeded.recoveryNotice?.kind, 'upgraded');
});

test('AppUpdaterService handles download retry, busy guard, deferred idle install, V3 backup gate, and failure recovery', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-updater-svc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const validExe = join(dir, 'AhaStudio-0.2.0-win-x64.exe');
  const exeBytes = Buffer.concat([Buffer.from('MZ'), Buffer.from('valid-v0.2.0-payload')]);
  const validSha = sha512Base64(exeBytes);

  let settings = normalizeAppUpdateSettings(undefined, '0.1.0');
  let busy = true;
  let failDownloadOnce = true;
  let failBackupOnce = true;
  let backupCount = 0;
  let drainCount = 0;
  let quitAndInstallArgs = null;
  let configuredChannels = [];

  const backend = {
    supported: true,
    unsupportedReason: null,
    feedSourceLabel: 'GitHub Releases (AhakeyAI/ahastudio)',
    allowedLocalFeedUrl: null,
    configure({ channel }) {
      configuredChannels.push(channel);
    },
    async checkForUpdates() {
      return {
        available: true,
        sourceUrl: 'https://github.com/AhakeyAI/ahastudio/releases/download/v0.2.0/AhaStudio-0.2.0-win-x64.exe',
        info: {
          version: '0.2.0',
          releaseName: 'AhaStudio v0.2.0',
          releaseDate: '2026-12-20T06:00:00.000Z',
          releaseNotes: '<p>修复严重 Bug</p><ul><li>支持应用内自动更新</li></ul>',
          path: 'AhaStudio-0.2.0-win-x64.exe',
          sha512: validSha,
          files: [{ url: 'AhaStudio-0.2.0-win-x64.exe', sha512: validSha, size: exeBytes.length }],
        },
      };
    },
    async downloadUpdate({ onProgress }) {
      onProgress({ percent: 40, bytesPerSecond: 1024, transferred: 10, total: exeBytes.length });
      if (failDownloadOnce) {
        failDownloadOnce = false;
        throw new Error('ECONNRESET');
      }
      writeFileSync(validExe, exeBytes);
      onProgress({ percent: 100, bytesPerSecond: 2048, transferred: exeBytes.length, total: exeBytes.length });
      return {
        filePath: validExe,
        sourceUrl: 'https://github.com/AhakeyAI/ahastudio/releases/download/v0.2.0/AhaStudio-0.2.0-win-x64.exe',
        info: {
          version: '0.2.0',
          path: 'AhaStudio-0.2.0-win-x64.exe',
          sha512: validSha,
          files: [{ url: 'AhaStudio-0.2.0-win-x64.exe', sha512: validSha, size: exeBytes.length }],
        },
      };
    },
    cancelDownload() {},
    quitAndInstall(isSilent, isForceRunAfter) {
      quitAndInstallArgs = { isSilent, isForceRunAfter };
    },
  };

  const statePath = join(dir, 'app-update-state.json');
  const service = new AppUpdaterService({
    currentVersion: '0.1.0',
    platform: 'win32',
    backend,
    updateStatePath: statePath,
    getSettings: () => settings,
    saveSettings: async (next) => { settings = next; return settings; },
    inspectBusyWork: () => (busy
      ? { busy: true, agents: 1, terminals: 1, tasks: 0, backgroundJobs: 0, items: [{ kind: 'agent-session', id: 'a1', label: 'Codex' }, { kind: 'terminal', id: 't1', label: 'PowerShell' }] }
      : { busy: false, agents: 0, terminals: 0, tasks: 0, backgroundJobs: 0, items: [] }),
    createPreUpdateBackup: async () => {
      backupCount += 1;
      if (failBackupOnce) {
        failBackupOnce = false;
        throw new Error('disk full');
      }
      return { id: '33333333-3333-4333-8333-333333333333', createdAt: 1734000050000, complete: true };
    },
    confirmForceInstall: async () => false,
    prepareForQuitAndInstall: async () => { drainCount += 1; },
    verifyInstaller: async (input) => verifyDownloadedInstaller({
      ...input,
      inspectSignature: async () => ({ status: 'NotSigned', thumbprint: null, subject: null }),
    }),
    startupCheckDelayMs: -1,
    periodicCheckIntervalMs: 0,
    idlePollIntervalMs: 60_000,
  });
  t.after(() => service.dispose());

  // 1. Check finds v0.2.0 and strips HTML safely in release notes.
  const checked = await service.checkForUpdates({ manual: true });
  assert.equal(checked.status, 'available');
  assert.equal(checked.availableUpdate?.version, '0.2.0');
  assert.match(checked.availableUpdate?.releaseNotes ?? '', /修复严重 Bug/);
  assert.equal(checked.availableUpdate?.releaseNotes?.includes('<p>'), false);

  // 2. First download fails -> error state with retryable=true; retry succeeds & verifies SHA-512.
  const failedDl = await service.downloadUpdate();
  assert.equal(failedDl.status, 'error');
  assert.equal(failedDl.lastError?.phase, 'download');
  assert.equal(failedDl.lastError?.retryable, true);

  const okDl = await service.downloadUpdate();
  assert.equal(okDl.status, 'downloaded');
  assert.equal(okDl.availableUpdate?.verified, true);
  assert.equal(existsSync(validExe), true);

  // 3. Busy guard blocks forced restart; force with declined confirm also cancels cleanly.
  const blocked = await service.installUpdate({ force: false });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blockedByBusy, true);
  assert.equal(drainCount, 0);

  const canceledForce = await service.installUpdate({ force: true });
  assert.equal(canceledForce.ok, false);
  assert.equal(canceledForce.canceled, true);
  assert.equal(drainCount, 0);

  // 4. Schedule install when idle -> remains waiting while busy.
  const scheduled = service.scheduleInstallWhenIdle();
  assert.equal(scheduled.ok, true);
  assert.equal(service.getSnapshot().status, 'waiting-for-idle');

  // 5. Work becomes idle -> backup fails first time -> aborts safely WITHOUT draining or quitting!
  busy = false;
  service.notifyActivityChanged();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(backupCount, 1);
  assert.equal(drainCount, 0);
  assert.equal(quitAndInstallArgs, null);
  assert.equal(service.getSnapshot().status, 'error');
  assert.equal(service.getSnapshot().lastError?.phase, 'backup');

  // 6. Retry install when idle -> backup succeeds -> attempt recorded -> drain runs -> quitAndInstall runs!
  const installed = await service.installUpdate({ force: false });
  assert.equal(installed.ok, true);
  assert.equal(backupCount, 2);
  assert.equal(drainCount, 1);
  assert.deepEqual(quitAndInstallArgs, { isSilent: true, isForceRunAfter: true });

  const recorded = readUpdateAttempt(statePath);
  assert.equal(recorded?.status, 'installing');
  assert.equal(recorded?.fromVersion, '0.1.0');
  assert.equal(recorded?.toVersion, '0.2.0');
  assert.equal(recorded?.backupId, '33333333-3333-4333-8333-333333333333');
  assert.ok(configuredChannels.includes('stable'));
});

test('AppUpdaterService discards corrupted downloaded file on integrity failure and isolates channel switches', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-updater-corrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const badExe = join(dir, 'AhaStudio-0.2.0-win-x64.exe');
  const expectedSha = sha512Base64(Buffer.concat([Buffer.from('MZ'), Buffer.from('expected')]));
  let settings = normalizeAppUpdateSettings(undefined, '0.1.0');

  const backend = {
    supported: true,
    unsupportedReason: null,
    feedSourceLabel: 'GitHub Releases (AhakeyAI/ahastudio)',
    allowedLocalFeedUrl: null,
    configure() {},
    async checkForUpdates() {
      return {
        available: true,
        sourceUrl: 'https://github.com/AhakeyAI/ahastudio/releases/download/v0.2.0/AhaStudio-0.2.0-win-x64.exe',
        info: {
          version: '0.2.0',
          path: 'AhaStudio-0.2.0-win-x64.exe',
          sha512: expectedSha,
          files: [{ url: 'AhaStudio-0.2.0-win-x64.exe', sha512: expectedSha }],
        },
      };
    },
    async downloadUpdate() {
      writeFileSync(badExe, Buffer.concat([Buffer.from('MZ'), Buffer.from('TAMPERED')]));
      return {
        filePath: badExe,
        sourceUrl: 'https://github.com/AhakeyAI/ahastudio/releases/download/v0.2.0/AhaStudio-0.2.0-win-x64.exe',
        info: { version: '0.2.0', path: 'AhaStudio-0.2.0-win-x64.exe', sha512: expectedSha },
      };
    },
    cancelDownload() {},
    quitAndInstall() {
      throw new Error('must never install tampered file');
    },
  };

  const service = new AppUpdaterService({
    currentVersion: '0.1.0',
    platform: 'win32',
    backend,
    updateStatePath: join(dir, 'state.json'),
    getSettings: () => settings,
    saveSettings: async (next) => { settings = next; return settings; },
    inspectBusyWork: () => ({ busy: false, agents: 0, terminals: 0, tasks: 0, backgroundJobs: 0, items: [] }),
    createPreUpdateBackup: async () => ({ id: 'b1', createdAt: Date.now(), complete: true }),
    confirmForceInstall: async () => false,
    prepareForQuitAndInstall: async () => {},
    verifyInstaller: async (input) => verifyDownloadedInstaller({
      ...input,
      inspectSignature: async () => ({ status: 'NotSigned', thumbprint: null, subject: null }),
    }),
    startupCheckDelayMs: -1,
    periodicCheckIntervalMs: 0,
  });
  t.after(() => service.dispose());

  await service.checkForUpdates({ manual: true });
  const afterDl = await service.downloadUpdate();
  assert.equal(afterDl.status, 'error');
  assert.equal(afterDl.lastError?.phase, 'verify');
  assert.equal(existsSync(badExe), false, 'tampered installer must be deleted immediately');

  // Switching channel resets cached state cleanly.
  const switched = await service.updateSettings({ channel: 'beta' });
  assert.equal(switched.ok, true);
  assert.equal(switched.snapshot.settings.channel, 'beta');
  assert.equal(switched.snapshot.availableUpdate, null);
  assert.equal(switched.snapshot.status, 'idle');
});

test('app-update IPC enforces person-only sender guard and strict payload validation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-updater-ipc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let settings = normalizeAppUpdateSettings(undefined, '0.1.0');
  const service = new AppUpdaterService({
    currentVersion: '0.1.0',
    backend: {
      supported: false,
      unsupportedReason: 'dev',
      feedSourceLabel: 'GitHub Releases',
      allowedLocalFeedUrl: null,
      configure() {},
      async checkForUpdates() { return { available: false, info: null }; },
      async downloadUpdate() { throw new Error('unsupported'); },
      cancelDownload() {},
      quitAndInstall() {},
    },
    updateStatePath: join(dir, 'state.json'),
    getSettings: () => settings,
    saveSettings: async (next) => { settings = next; return settings; },
    inspectBusyWork: () => ({ busy: false, agents: 0, terminals: 0, tasks: 0, backgroundJobs: 0, items: [] }),
    createPreUpdateBackup: async () => ({ id: 'b1', createdAt: Date.now(), complete: true }),
    confirmForceInstall: async () => false,
    prepareForQuitAndInstall: async () => {},
    startupCheckDelayMs: -1,
    periodicCheckIntervalMs: 0,
  });
  t.after(() => service.dispose());

  const handlers = new Map();
  const originalHandle = ipcMain.handle;
  const originalRemove = ipcMain.removeHandler;
  const originalGetAll = webContents.getAllWebContents;
  const broadcasts = [];
  ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  ipcMain.removeHandler = (channel) => handlers.delete(channel);
  webContents.getAllWebContents = () => [{ id: 1, isDestroyed: () => false, send: (ch, data) => broadcasts.push({ ch, data }) }];

  const dispose = registerAppUpdateIpc({
    service,
    isPersonSender: (id) => id === 1,
  });
  t.after(() => {
    dispose();
    ipcMain.handle = originalHandle;
    ipcMain.removeHandler = originalRemove;
    webContents.getAllWebContents = originalGetAll;
  });

  // Unauthorized sender denied.
  const denied = await handlers.get('app-update:get-state')({ sender: { id: 99 } });
  assert.equal(denied.ok, false);

  // Authorized sender succeeds and broadcasts on settings update.
  const state = await handlers.get('app-update:get-state')({ sender: { id: 1 } });
  assert.equal(state.ok, true);
  assert.equal(state.snapshot.currentVersion, '0.1.0');

  const badPatch = await handlers.get('app-update:set-settings')({ sender: { id: 1 } }, { channel: 'nightly' });
  assert.equal(badPatch.ok, false);

  const okPatch = await handlers.get('app-update:set-settings')({ sender: { id: 1 } }, { channel: 'beta', autoDownload: true });
  assert.equal(okPatch.ok, true);
  assert.equal(okPatch.snapshot.settings.channel, 'beta');
  assert.equal(okPatch.snapshot.settings.autoDownload, true);
  assert.ok(broadcasts.some((b) => b.ch === 'app-update:changed' && b.data.settings.channel === 'beta'));

  // Release notes & settings patch helpers.
  assert.equal(formatReleaseNotes([{ version: '0.2.0', note: '<p>Hello &amp; fix</p>' }]), '### v0.2.0\nHello & fix');
  assert.equal(parseAppUpdateSettingsPatch({ unknown: 1 }, settings).ok, false);
});

// Isolate the update state machine from real provider, process and OS side effects.
function updateFixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aha-update-review-'));
  const calls = { backups: 0, shutdown: 0, installs: 0, recoveries: 0 };
  const state = { settings: { channel: 'stable', autoDownload: false, autoCheck: false }, terminals: [] };
  const candidate = (version = '0.2.0') => ({
    available: true, filePath: join(root, 'test.exe'),
    info: { version, files: [{ url: 'test.exe', sha512: 'unused', size: 2 }] },
    sourceUrl: 'https://github.com/AhakeyAI/ahastudio/releases/download/v' + version + '/test.exe',
  });
  const backend = {
    supported: true, configure() {}, cancelDownload() {},
    async checkForUpdates() { return candidate(); },
    async downloadUpdate() { return candidate(); },
    quitAndInstall() { calls.installs++; },
  };
  const deps = {
    backend, currentVersion: '0.1.0', updateStatePath: join(root, 'state.json'), platform: 'win32',
    getSettings: () => state.settings, saveSettings: async next => (state.settings = next),
    inspectBusyWork: () => collectBusyWork({ terminals: () => state.terminals.map(ptyId => ({ ptyId, alive: true })) }),
    confirmForceInstall: async () => true,
    verifyInstaller: async () => ({ ok: true, sha512: 'unused', sizeBytes: 2, signatureStatus: 'verified' }),
    createPreUpdateBackup: async () => { calls.backups++; return { id: 'backup', complete: true, createdAt: Date.now() }; },
    prepareForQuitAndInstall: async () => { calls.shutdown++; },
    onQuitAndInstallFailed: () => { calls.recoveries++; },
    ...overrides,
  };
  const service = new AppUpdaterService(deps);
  t.after(() => { service.dispose(); rmSync(root, { force: true, recursive: true }); });
  const ready = async () => {
    await service.checkForUpdates({ manual: true });
    assert.equal((await service.downloadUpdate()).status, 'downloaded');
  };
  return { service, calls, state, candidate, backend, deps, ready };
}

test('a beta check returning after a channel change cannot start an automatic download', async t => {
  const { service, backend, candidate } = updateFixture(t);
  const gate = Promise.withResolvers();
  await service.updateSettings({ channel: 'beta', autoDownload: true });
  backend.checkForUpdates = () => gate.promise;
  let downloads = 0;
  backend.downloadUpdate = async () => { downloads++; return candidate('0.2.0-beta.1'); };
  const check = service.checkForUpdates();
  assert.ok((await service.updateSettings({ channel: 'stable' })).ok);
  gate.resolve(candidate('0.2.0-beta.1'));
  await check;
  assert.equal(service.getSnapshot().availableUpdate, null);
  assert.equal(downloads, 0);
  assert.equal((await service.installUpdate()).ok, false);
});

test('download cannot silently replace the version returned by the check', async t => {
  const { service, backend, candidate } = updateFixture(t);
  backend.downloadUpdate = async () => candidate('0.3.0-beta.1');
  await service.checkForUpdates({ manual: true });
  assert.equal((await service.downloadUpdate()).status, 'error');
  assert.equal((await service.installUpdate()).ok, false);
});

test('an unreadable task list blocks both explicit and deferred installation', async t => {
  const { service, calls, deps, ready } = updateFixture(t);
  await ready();
  deps.inspectBusyWork = () => { throw Error('loading'); };
  assert.equal((await service.installUpdate({ force: true })).ok, false);
  service.scheduleInstallWhenIdle();
  service.notifyActivityChanged();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.backups, 0);
  assert.equal(service.getSnapshot().busyWork.busy, true);
});

for (const force of [false, true]) test('work starting during backup stops installation, force=' + force, async t => {
  const { service, calls, state, deps, ready } = updateFixture(t);
  await ready();
  const backup = deps.createPreUpdateBackup;
  if (force) state.terminals = ['previous'];
  deps.createPreUpdateBackup = async () => {
    state.terminals = ['new-terminal'];
    return { id: 'backup', createdAt: 1, complete: true };
  };
  assert.equal((await service.installUpdate({ force })).blockedByBusy, true);
  assert.equal(calls.shutdown, 0);
  assert.equal(readUpdateAttempt(deps.updateStatePath), null);
  state.terminals = [];
  deps.createPreUpdateBackup = backup;
  assert.ok((await service.installUpdate()).ok);
});

test('the install lock includes the confirmation dialog and both application windows', async t => {
  const { service, state, calls, ready } = updateFixture(t);
  await ready();
  state.terminals = ['a'];
  const results = await Promise.all([service.installUpdate({ force: true }), service.installUpdate({ force: true })]);
  assert.equal(results.filter(x => x.ok).length, 1);
  assert.equal(calls.backups, 1);
  assert.equal(calls.installs, 1);
});

test('installer read errors release the lock and allow a verified retry', async t => {
  const { service, deps, calls, ready } = updateFixture(t);
  await ready();
  const verify = deps.verifyInstaller;
  deps.verifyInstaller = async () => { throw Error('read failed'); };
  assert.equal((await service.installUpdate()).ok, false);
  assert.equal(service.getSnapshot().status, 'error');
  assert.equal(calls.backups, 0);
  deps.verifyInstaller = verify;
  await ready();
  assert.ok((await service.installUpdate()).ok);
});

for (const phase of ['shutdown', 'installer']) test('failure after shutdown starts recovers the original version: ' + phase, async t => {
  const { service, backend, deps, calls, ready } = updateFixture(t);
  await ready();
  const fail = async () => { throw Error(phase + ' failed'); };
  if (phase === 'shutdown') deps.prepareForQuitAndInstall = fail;
  else backend.quitAndInstall = fail;
  assert.equal((await service.installUpdate()).ok, false);
  assert.equal(calls.recoveries, 1);
  assert.equal(readUpdateAttempt(deps.updateStatePath)?.status, 'failed');
});

test('native handoff waits for quit, rejects event failures and timeouts, and removes listeners', async () => {
  const { EventEmitter } = await import('node:events');
  const { waitForInstallerHandoff } = await import('../dist-electron/updater/electron-updater-adapter.js');
  const updater = new EventEmitter(), app = new EventEmitter();
  const handoff = start => waitForInstallerHandoff(updater, app, start, 100);
  await assert.rejects(handoff(() => { throw Error('sync'); }), /sync/);
  await assert.rejects(handoff(() => updater.emit('error', Error('immediate'))), /immediate/);
  await assert.rejects(handoff(() => setImmediate(() => updater.emit('error', Error('async')))), /async/);
  await assert.rejects(handoff(() => {}), /未能启动/);
  await handoff(() => app.emit('will-quit'));
  assert.equal(updater.listenerCount('error') + app.listenerCount('will-quit'), 0);
});

test('GitHub beta clients discover both beta.N and stable releases by their real tag and asset names', async () => {
  const { GitHubProvider } = await import('electron-updater/out/providers/GitHubProvider.js');
  const { resolveReleasePlan } = await import('../scripts/verify-release-version.mjs');
  const { default: semver } = await import('semver');
  for (const version of ['0.2.0-beta.2', '0.2.0']) {
    const plan = resolveReleasePlan({ packageVersion: version, eventName: 'push', githubRef: 'refs/tags/v' + version });
    const requests = [];
    const provider = new GitHubProvider(
      { provider: 'github', owner: 'AhakeyAI', repo: 'ahastudio', channel: 'beta' },
      { channel: 'beta', allowPrerelease: true, fullChangelog: false, currentVersion: new semver.SemVer('0.2.0-beta.1') },
      { platform: 'win32', executor: { async request(opts) {
        requests.push(opts.path);
        return 'version: ' + version + '\npath: app.exe\nsha512: stub';
      } } },
    );
    provider.httpRequest = async () => '<feed>' + [plan.tag, 'v0.2.0-beta.1'].map(tag =>
      '<entry><link href="https://github.com/AhakeyAI/ahastudio/releases/tag/' + tag + '"/><title>test</title><content>notes</content></entry>'
    ).join('') + '</feed>';
    const update = await provider.getLatestVersion();
    assert.equal(update.tag, plan.tag);
    assert.equal(update.version, version);
    assert.deepEqual(requests, ['/AhakeyAI/ahastudio/releases/download/' + plan.tag + '/beta.yml']);
  }
});

test('an idle install resumes waiting when a terminal opens during backup', async t => {
  const { service, state, deps, calls, ready } = updateFixture(t);
  await ready();
  const backup = deps.createPreUpdateBackup;
  deps.createPreUpdateBackup = async () => {
    state.terminals = ['active'];
    return backup();
  };
  assert.ok(service.scheduleInstallWhenIdle().ok);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.getSnapshot().status, 'waiting-for-idle');
  assert.equal(calls.installs, 0);
  deps.createPreUpdateBackup = backup;
  state.terminals = [];
  service.notifyActivityChanged();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.installs, 1);
  assert.equal(calls.backups, 2);
});

test('a shutdown that misses its deadline aborts the handoff and restarts the original version', async t => {
  const { requireWithinDeadline } = await import('../dist-electron/diagnostics/process-guards.js');
  const { service, deps, calls, ready } = updateFixture(t);
  await ready();
  let timeouts = 0;
  // Same bound main.ts puts on its update shutdown: a SQLite close that never answers.
  deps.prepareForQuitAndInstall = () => requireWithinDeadline(new Promise(() => {}), 50, {
    phase: () => 'close-profile', onTimeout: () => { timeouts++; },
  });
  const result = await service.installUpdate();
  assert.equal(result.ok, false);
  assert.match(result.error, /close-profile/);
  assert.equal(timeouts, 1);
  assert.equal(calls.installs, 0, 'the installer never runs over an unconfirmed Profile');
  assert.equal(calls.recoveries, 1);
  assert.equal(readUpdateAttempt(deps.updateStatePath)?.status, 'failed');
});
