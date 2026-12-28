// Unit tests for startup optimization items 2 & 4 (B-03 + B-07):
// - SessionComposer / useComposerCatalog syncs non-Codex skills once on first idle with force=false
// - agent-sessions IPC listSessionSkills skips redundant disk scan when live skills exist & !reload
// - AcpSessionDriver & ClaudeSessionDriver skip disk skill traversal for sandboxed workers
// - AcpSessionDriver caches open() disk skills for direct sessions and reuses them on available_commands_update
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { ipcMain } from 'electron';

import { ACP_LAUNCH_SPECS } from '../dist-electron/agent-drivers/acp/acp-dialects.js';
import { AcpSessionDriver } from '../dist-electron/agent-drivers/acp/acp-session-driver.js';
import { scanAcpDiskSkills } from '../dist-electron/agent-drivers/acp/acp-skills.js';
import { ClaudeSessionDriver } from '../dist-electron/agent-drivers/claude/claude-session-driver.js';
import { scanClaudeDiskSkills } from '../dist-electron/agent-drivers/claude/claude-skills.js';
import { AGENT_DRIVER_CAPABILITIES } from '../dist-electron/agent-drivers/driver-capabilities.js';
import { registerAgentSessionsIpc } from '../dist-electron/ipc/agent-sessions.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 6161;
  child.exit = (code = 0) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.stdout.end();
    setImmediate(() => child.emit('close', code, null));
  };
  child.stdin.on('finish', () => child.exit(0));
  child.kill = () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.signalCode = 'SIGKILL';
      child.stdout.end();
      setImmediate(() => child.emit('close', null, 'SIGKILL'));
    }
    return true;
  };
  return child;
}

/**
 * Bundles `useComposerCatalog` from `SessionComposer.tsx` against a lightweight synchronous React
 * hooks harness so we exercise the real hook + real `codexCatalogClient` across state transitions.
 */
async function loadComposerCatalogHarness(dir) {
  const outfile = join(dir, 'composer-catalog-harness.mjs');
  const reactStubSource = `
    let hooks = [];
    let cursor = 0;
    let pendingEffects = [];
    const depsChanged = (prev, next) =>
      !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));

    export const __harness = {
      reset() {
        for (const h of hooks) {
          if (h && h.kind === 'effect' && typeof h.cleanup === 'function') h.cleanup();
        }
        hooks = [];
        cursor = 0;
        pendingEffects = [];
      },
      render(fn) {
        cursor = 0;
        pendingEffects = [];
        const result = fn();
        for (const eff of pendingEffects) {
          if (typeof eff.cleanup === 'function') eff.cleanup();
          eff.cleanup = eff.create() ?? undefined;
        }
        return result;
      },
      unmount() {
        for (const h of hooks) {
          if (h && h.kind === 'effect' && typeof h.cleanup === 'function') {
            h.cleanup();
            h.cleanup = undefined;
          }
        }
      },
    };

    export function useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) {
        hooks[i] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
      }
      const slot = hooks[i];
      const set = (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next;
      };
      return [slot.value, set];
    }

    export function useRef(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { kind: 'ref', ref: { current: initial } };
      return hooks[i].ref;
    }

    export function useEffect(create, deps) {
      const i = cursor++;
      const prev = hooks[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        const entry = prev ?? { kind: 'effect', deps, cleanup: undefined, create };
        entry.deps = deps;
        entry.create = create;
        hooks[i] = entry;
        pendingEffects.push(entry);
      }
    }

    export const useLayoutEffect = useEffect;

    export function useMemo(factory, deps) {
      const i = cursor++;
      const prev = hooks[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        hooks[i] = { kind: 'memo', deps, value: factory() };
      }
      return hooks[i].value;
    }

    export function useCallback(fn, deps) {
      return useMemo(() => fn, deps);
    }

    export function useImperativeHandle() {}
    export function useId() { return 'stub-id'; }
    export function useDebugValue() {}
    export function useDeferredValue(v) { return v; }
    export function useTransition() { return [false, (fn) => fn()]; }
    export function startTransition(fn) { fn(); }
    export function memo(component) { return component; }
    export function forwardRef(render) { return render; }
    export function createElement() { return null; }
    export function cloneElement(el) { return el; }
    export function isValidElement() { return false; }
    export const Fragment = Symbol('Fragment');
    export const Children = { map: () => [], forEach: () => {}, count: () => 0, toArray: () => [], only: (c) => c };
    export function createContext(defaultValue) { return { _defaultValue: defaultValue, Provider: () => null }; }
    export function useContext(ctx) { return ctx?._defaultValue; }
    export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }
    export default {
      useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback,
      useImperativeHandle, useId, useDebugValue, useDeferredValue, useTransition, startTransition,
      memo, forwardRef, createElement, cloneElement, isValidElement, Fragment, Children,
      createContext, useContext, useSyncExternalStore,
    };
  `;

  await build({
    stdin: {
      contents: `
        export { __harness } from 'react';
        export { useComposerCatalog } from './src/components/agent-session/SessionComposer.tsx';
        export { codexCatalogClient } from './src/lib/agent-session-client.ts';
      `,
      resolveDir: repoRoot,
      loader: 'ts',
    },
    plugins: [{
      name: 'react-hooks-harness',
      setup(buildApi) {
        buildApi.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'hooks-harness' }));
        buildApi.onLoad({ filter: /^react$/, namespace: 'hooks-harness' }, () => ({
          contents: reactStubSource,
          loader: 'js',
        }));
        buildApi.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsx', namespace: 'hooks-harness' }));
        buildApi.onLoad({ filter: /^jsx$/, namespace: 'hooks-harness' }, () => ({
          contents: 'export const jsx = () => null; export const jsxs = () => null; export const Fragment = Symbol("Fragment");',
          loader: 'js',
        }));
        buildApi.onResolve({ filter: /^react-dom(?:\/.*)?$/ }, () => ({ path: 'react-dom', namespace: 'hooks-harness' }));
        buildApi.onLoad({ filter: /^react-dom$/, namespace: 'hooks-harness' }, () => ({
          contents: 'export const createPortal = () => null; export const flushSync = (fn) => fn(); export default { createPortal, flushSync };',
          loader: 'js',
        }));
      },
    }],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    logLevel: 'silent',
  });

  return import(pathToFileURL(outfile).href);
}

test('useComposerCatalog syncs non-Codex skills once on first idle with force=false, skips subsequent running->idle, and keeps manual force=true', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-composer-opt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mod = await loadComposerCatalogHarness(dir);
  const { __harness, useComposerCatalog, codexCatalogClient } = mod;

  const skillCalls = [];
  const sampleSkills = [
    { name: 'alphafold3', description: 'Plugin skill', path: 'agy-plugin-skill:bio:alphafold3', scope: 'app', enabled: true, pluginId: 'structural-biology' },
  ];
  const prevWindow = globalThis.window;
  globalThis.window = {
    vibeMeet: {
      agentSessions: {
        models: async () => ({ ok: true, models: [] }),
        skills: async (opts) => {
          skillCalls.push(opts);
          return { ok: true, skills: sampleSkills };
        },
      },
    },
  };
  t.after(() => {
    __harness.reset();
    codexCatalogClient.invalidateSkills();
    globalThis.window = prevWindow;
  });

  const agyCaps = AGENT_DRIVER_CAPABILITIES.antigravity;
  const sessionA = 'agent-session-00000000-0000-4000-8000-000000000001';
  const sessionB = 'agent-session-00000000-0000-4000-8000-000000000002';

  // 1) Starting state does not trigger skills fetch.
  __harness.render(() => useComposerCatalog(sessionA, 'antigravity', agyCaps, 'starting'));
  await flushMicrotasks();
  assert.equal(skillCalls.length, 0);

  // 2) First idle triggers exactly one fetch with force=false (no reload: true).
  let result = __harness.render(() => useComposerCatalog(sessionA, 'antigravity', agyCaps, 'idle'));
  await flushMicrotasks();
  assert.equal(skillCalls.length, 1);
  assert.deepEqual(skillCalls[0], { id: sessionA });
  result = __harness.render(() => useComposerCatalog(sessionA, 'antigravity', agyCaps, 'idle'));
  assert.deepEqual(result.skills, sampleSkills);

  // 3) Multiple running -> idle turns must NEVER trigger another skills fetch.
  for (let turn = 0; turn < 3; turn++) {
    __harness.render(() => useComposerCatalog(sessionA, 'antigravity', agyCaps, 'running'));
    __harness.render(() => useComposerCatalog(sessionA, 'antigravity', agyCaps, 'idle'));
  }
  await flushMicrotasks();
  assert.equal(skillCalls.length, 1, 'subsequent running -> idle transitions must not re-fetch skills');

  // 4) Manual refresh (loadSkills(true)) still sends reload: true.
  result.loadSkills(true);
  await flushMicrotasks();
  assert.equal(skillCalls.length, 2);
  assert.deepEqual(skillCalls[1], { id: sessionA, reload: true });

  // 5) Switching to a new idle session fetches once with force=false; switching back within 60s hits client cache.
  __harness.render(() => useComposerCatalog(sessionB, 'antigravity', agyCaps, 'idle'));
  await flushMicrotasks();
  assert.equal(skillCalls.length, 3);
  assert.deepEqual(skillCalls[2], { id: sessionB });

  __harness.render(() => useComposerCatalog(sessionA, 'antigravity', agyCaps, 'idle'));
  await flushMicrotasks();
  assert.equal(skillCalls.length, 3, 'returning to sessionA within 60s reuses renderer skill cache');

  // 6) Resumed suspended session: pre-idle loadSkills caches disk skills, first idle refreshes with reload=false.
  __harness.reset();
  codexCatalogClient.invalidateSkills();
  skillCalls.length = 0;
  const sessionC = 'agent-session-00000000-0000-4000-8000-000000000003';
  const claudeCaps = AGENT_DRIVER_CAPABILITIES.claude;
  const preIdle = __harness.render(() => useComposerCatalog(sessionC, 'claude', claudeCaps, 'suspended'));
  preIdle.loadSkills(false);
  await flushMicrotasks();
  assert.equal(skillCalls.length, 1);
  assert.deepEqual(skillCalls[0], { id: sessionC });

  __harness.render(() => useComposerCatalog(sessionC, 'claude', claudeCaps, 'running'));
  __harness.render(() => useComposerCatalog(sessionC, 'claude', claudeCaps, 'idle'));
  await flushMicrotasks();
  assert.equal(skillCalls.length, 2, 'first idle after pre-idle suspended load refreshes live commands once');
  assert.deepEqual(skillCalls[1], { id: sessionC }, 'first idle refresh still passes force=false (no reload: true)');

  __harness.render(() => useComposerCatalog(sessionC, 'claude', claudeCaps, 'running'));
  __harness.render(() => useComposerCatalog(sessionC, 'claude', claudeCaps, 'idle'));
  await flushMicrotasks();
  assert.equal(skillCalls.length, 2, 'later running -> idle turns on Claude stay silent');

  // 7) Codex sessions never auto-fetch skills on idle.
  __harness.reset();
  codexCatalogClient.invalidateSkills();
  skillCalls.length = 0;
  __harness.render(() => useComposerCatalog(sessionA, 'codex', AGENT_DRIVER_CAPABILITIES.codex, 'idle'));
  await flushMicrotasks();
  assert.equal(skillCalls.length, 0);
});

test('listSessionSkills skips disk scan when live skills exist and !reload, preserves cache on reload=false, and validates plugin skill attachments', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'aha-ipc-skills-opt-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const sessions = new Map([
    ['agent-session-00000000-0000-4000-8000-000000000011', {
      id: 'agent-session-00000000-0000-4000-8000-000000000011',
      provider: 'antigravity',
      cwd,
      capabilities: AGENT_DRIVER_CAPABILITIES.antigravity,
      liveSkills: [
        { name: 'review', description: 'Live review', path: 'acp-command:antigravity:review', scope: 'system', enabled: true, pluginId: null },
      ],
    }],
    ['agent-session-00000000-0000-4000-8000-000000000012', {
      id: 'agent-session-00000000-0000-4000-8000-000000000012',
      provider: 'claude',
      cwd,
      capabilities: AGENT_DRIVER_CAPABILITIES.claude,
      liveSkills: [
        { name: 'simplify', description: 'Live simplify', path: 'claude-command:simplify', scope: 'system', enabled: true, pluginId: null },
      ],
    }],
    ['agent-session-00000000-0000-4000-8000-000000000013', {
      id: 'agent-session-00000000-0000-4000-8000-000000000013',
      provider: 'opencode',
      cwd,
      capabilities: AGENT_DRIVER_CAPABILITIES.opencode,
      liveSkills: [
        { name: 'lint', description: 'Live lint', path: 'acp-command:opencode:lint', scope: 'system', enabled: true, pluginId: null },
      ],
    }],
    ['agent-session-00000000-0000-4000-8000-000000000014', {
      id: 'agent-session-00000000-0000-4000-8000-000000000014',
      provider: 'antigravity',
      cwd,
      capabilities: AGENT_DRIVER_CAPABILITIES.antigravity,
      liveSkills: [],
    }],
  ]);

  let acpDiskCalls = 0;
  let claudeDiskCalls = 0;
  const agyPluginCalls = [];
  const claudePluginCalls = [];
  let agyPluginCliExecs = 0;
  let agyPluginCached = null;

  const agyPluginSkill = {
    name: 'alphafold3',
    description: 'Structural Biology 插件技能',
    path: 'agy-plugin-skill:structural-biology:alphafold3',
    scope: 'app',
    enabled: true,
    pluginId: 'structural-biology',
  };
  const claudePluginSkill = {
    name: 'release-audit',
    description: 'Acme Kit 插件技能',
    path: join(cwd, 'release-audit', 'SKILL.md'),
    scope: 'app',
    enabled: true,
    pluginId: 'acme-kit',
  };

  const fakeManager = {
    sessionRevision: 1,
    list: () => [...sessions.values()],
    sessionInfo: (id) => sessions.get(id) ?? null,
    skills: (id) => sessions.get(id)?.liveSkills ?? [],
    onTimelineChange: () => () => {},
    onSessionChange: () => () => {},
  };

  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, fn) => handlers.set(channel, fn));
  const contents = Object.assign(new EventEmitter(), { id: 9, send() {}, isDestroyed: () => false });
  const ipc = registerAgentSessionsIpc({
    liveWindow: () => ({ webContents: contents, isDestroyed: () => false }),
    getCurrentCwd: () => cwd,
  }, fakeManager, {
    skillLoaders: {
      scanAcpDiskSkills: (driver) => {
        acpDiskCalls++;
        return [
          { name: 'review', description: 'Disk review', path: join(cwd, 'review', 'SKILL.md'), scope: 'project', enabled: true, pluginId: null },
          { name: `${driver}-disk-only`, description: 'Disk only', path: join(cwd, `${driver}.md`), scope: 'project', enabled: true, pluginId: null },
        ];
      },
      scanClaudeDiskSkills: () => {
        claudeDiskCalls++;
        return [
          { name: 'simplify', description: 'Disk simplify', path: join(cwd, 'simplify', 'SKILL.md'), scope: 'project', enabled: true, pluginId: null },
          { name: 'claude-disk-only', description: 'Disk only', path: join(cwd, 'claude.md'), scope: 'project', enabled: true, pluginId: null },
        ];
      },
      listAntigravityPluginSkills: async (reload = false) => {
        agyPluginCalls.push(reload);
        if (reload || !agyPluginCached) {
          agyPluginCliExecs++;
          agyPluginCached = [agyPluginSkill];
        }
        return agyPluginCached;
      },
      listClaudePluginSkills: async (reload = false) => {
        claudePluginCalls.push(reload);
        return [claudePluginSkill];
      },
    },
  });
  t.after(() => ipc.dispose());

  const callSkills = (id, reload) =>
    handlers.get('agent-sessions:skills')({ sender: { id: 9 } }, reload === undefined ? { id } : { id, reload });

  const agyLiveId = 'agent-session-00000000-0000-4000-8000-000000000011';
  const claudeLiveId = 'agent-session-00000000-0000-4000-8000-000000000012';
  const ocLiveId = 'agent-session-00000000-0000-4000-8000-000000000013';
  const agySuspendedId = 'agent-session-00000000-0000-4000-8000-000000000014';

  // Antigravity with live skills and reload=false: 0 disk scans, reload=false passed to plugin loader.
  const agyRes1 = await callSkills(agyLiveId, false);
  assert.equal(agyRes1.ok, true);
  assert.deepEqual(agyRes1.skills.map((s) => s.name), ['review', 'alphafold3']);
  assert.equal(acpDiskCalls, 0, 'Antigravity with live skills & !reload must not scan disk');
  assert.deepEqual(agyPluginCalls, [false]);
  assert.equal(agyPluginCliExecs, 1);

  // Second reload=false call hits the plugin cache (no second CLI run) and still skips disk scan.
  const agyRes2 = await callSkills(agyLiveId);
  assert.equal(agyRes2.ok, true);
  assert.equal(acpDiskCalls, 0);
  assert.equal(agyPluginCliExecs, 1, 'reload=false must reuse cached plugin skills');

  // checkAttachments validates a plugin skill without scanning disk or forcing reload.
  await ipc.checkAttachments(agyLiveId, [{ type: 'skill', name: agyPluginSkill.name, path: agyPluginSkill.path }]);
  assert.equal(acpDiskCalls, 0);
  assert.equal(agyPluginCliExecs, 1);

  // Explicit reload=true scans disk, merges with live (live wins on duplicate), and forces plugin reload.
  const agyReload = await callSkills(agyLiveId, true);
  assert.equal(agyReload.ok, true);
  assert.deepEqual(agyReload.skills.map((s) => s.name), ['review', 'antigravity-disk-only', 'alphafold3']);
  assert.equal(agyReload.skills[0].description, 'Live review', 'live skill takes precedence on duplicate name');
  assert.equal(acpDiskCalls, 1);
  assert.equal(agyPluginCliExecs, 2);

  // Claude with live skills and !reload: 0 disk scans, plugin loader gets reload=false.
  const claudeRes = await callSkills(claudeLiveId, false);
  assert.equal(claudeRes.ok, true);
  assert.deepEqual(claudeRes.skills.map((s) => s.name), ['simplify', 'release-audit']);
  assert.equal(claudeDiskCalls, 0, 'Claude with live skills & !reload must not scan disk');
  assert.deepEqual(claudePluginCalls, [false]);

  // Claude with reload=true: scans disk and passes reload=true to plugin loader.
  const claudeReload = await callSkills(claudeLiveId, true);
  assert.equal(claudeReload.ok, true);
  assert.deepEqual(claudeReload.skills.map((s) => s.name), ['simplify', 'claude-disk-only', 'release-audit']);
  assert.equal(claudeDiskCalls, 1);
  assert.deepEqual(claudePluginCalls, [false, true]);

  // OpenCode with live skills and !reload: 0 disk scans and no Antigravity plugin calls.
  const ocRes = await callSkills(ocLiveId, false);
  assert.equal(ocRes.ok, true);
  assert.deepEqual(ocRes.skills.map((s) => s.name), ['lint']);
  assert.equal(acpDiskCalls, 1);

  // Suspended Antigravity session (live.length === 0) still falls back to disk scan.
  const suspendedRes = await callSkills(agySuspendedId, false);
  assert.equal(suspendedRes.ok, true);
  assert.deepEqual(suspendedRes.skills.map((s) => s.name), ['review', 'antigravity-disk-only', 'alphafold3']);
  assert.equal(acpDiskCalls, 2);
});

test('AcpSessionDriver skips disk scan for sandboxed workers and caches open() disk skills across available_commands_update for direct sessions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-acp-disk-opt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd1 = join(root, 'repo-1');
  const cwd2 = join(root, 'repo-2');
  const home = join(root, 'home');
  mkdirSync(join(cwd1, '.agents', 'skills', 'audit-api'), { recursive: true });
  mkdirSync(join(cwd1, '.agents', 'skills', 'local-only'), { recursive: true });
  mkdirSync(join(cwd2, '.agents', 'skills', 'repo2-skill'), { recursive: true });
  const auditPath = join(cwd1, '.agents', 'skills', 'audit-api', 'SKILL.md');
  writeFileSync(auditPath, '---\nname: audit-api\ndescription: Audit API endpoints\n---\n', 'utf8');
  writeFileSync(join(cwd1, '.agents', 'skills', 'local-only', 'SKILL.md'), '---\nname: local-only\ndescription: Local skill\n---\n', 'utf8');
  writeFileSync(join(cwd2, '.agents', 'skills', 'repo2-skill', 'SKILL.md'), '---\nname: repo2-skill\ndescription: Repo 2 skill\n---\n', 'utf8');

  const wireAcp = (child, sessionId) => {
    const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    createInterface({ input: child.stdin }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
      } else if (msg.method === 'session/new') {
        send({ id: msg.id, result: { sessionId } });
        send({
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [
                { name: 'audit-api', description: 'Remote audit description' },
                { name: 'remote-cmd', description: 'Remote command' },
              ],
            },
          },
        });
      }
    });
    return { send };
  };

  const baseEvents = {
    onTurnStarted() {},
    onTurnCompleted() {},
    onRequest: async () => ({ decision: 'decline' }),
    onExit() {},
  };

  // 1) sandboxed-worker: ZERO disk scans in open() and available_commands_update; remote commands still parsed.
  let workerScans = 0;
  const workerChild = fakeChild();
  wireAcp(workerChild, 'agy-worker-1');
  const workerDriver = new AcpSessionDriver(workerChild, ACP_LAUNCH_SPECS.antigravity, baseEvents, {
    executionScope: 'sandboxed-worker',
    scanDiskSkills: (...args) => {
      workerScans++;
      return scanAcpDiskSkills(args[0], args[1], { ...args[2], homeDir: home });
    },
  });
  t.after(() => workerDriver.close());
  await workerDriver.open({ cwd: cwd1, model: null, policy: 'workspace-write', executionScope: 'sandboxed-worker' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(workerScans, 0, 'sandboxed-worker must never scan disk skills');
  assert.deepEqual(workerDriver.skills().map((s) => s.name), ['audit-api', 'remote-cmd']);
  assert.equal(workerDriver.skills()[0].path, 'acp-command:antigravity:audit-api');

  // 2) direct: open() scans disk ONCE; available_commands_update reuses cached disk skills (0 extra scans).
  let directScans = 0;
  const directChild = fakeChild();
  const directIo = wireAcp(directChild, 'agy-direct-1');
  const directDriver = new AcpSessionDriver(directChild, ACP_LAUNCH_SPECS.antigravity, baseEvents, {
    executionScope: 'direct',
    scanDiskSkills: (...args) => {
      directScans++;
      return scanAcpDiskSkills(args[0], args[1], { ...args[2], homeDir: home });
    },
  });
  t.after(() => directDriver.close());
  await directDriver.open({ cwd: cwd1, model: null, policy: 'workspace-write', executionScope: 'direct' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(directScans, 1, 'direct ACP session must scan disk once in open() and reuse cache on available_commands_update');
  const merged = directDriver.skills();
  assert.deepEqual(merged.map((s) => s.name), ['audit-api', 'remote-cmd', 'local-only']);
  assert.equal(merged[0].path, auditPath, 'remote command is still enriched with cached disk path');
  assert.equal(merged[0].description, 'Remote audit description');

  // A second available_commands_update still reuses cached disk skills.
  directIo.send({
    method: 'session/update',
    params: {
      sessionId: 'agy-direct-1',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'remote-v2', description: 'Second update' }],
      },
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(directScans, 1, 'subsequent available_commands_update must still reuse cached disk skills');
  assert.deepEqual(directDriver.skills().map((s) => s.name), ['remote-v2', 'audit-api', 'local-only']);

  // Calling open() with a different cwd refreshes the disk skill cache.
  await directDriver.open({ cwd: cwd2, model: null, policy: 'workspace-write', executionScope: 'direct' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(directScans, 2, 'open() with a new cwd refreshes cached disk skills');
  assert.equal(directDriver.skills().some((s) => s.name === 'repo2-skill'), true);
});

test('ClaudeSessionDriver skips disk skill scan for sandboxed workers and preserves it for direct sessions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-claude-disk-opt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const configDir = join(root, 'claude-home');
  mkdirSync(join(cwd, '.claude', 'skills', 'deploy-check'), { recursive: true });
  const deployPath = join(cwd, '.claude', 'skills', 'deploy-check', 'SKILL.md');
  writeFileSync(deployPath, '---\nname: deploy-check\ndescription: Verify release readiness\n---\n', 'utf8');

  const wireClaude = (child) => {
    createInterface({ input: child.stdin }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.type !== 'control_request') return;
      const subtype = msg.request?.subtype;
      const response = subtype === 'initialize'
        ? {
            commands: [
              { name: 'deploy-check', description: 'Init deploy', source: 'project' },
              { name: 'simplify', menuDescription: 'Clean up changed code', builtin: true },
            ],
            models: [{ value: 'claude-sonnet-5', displayName: 'Sonnet 5' }],
          }
        : {};
      child.stdout.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: msg.request_id, response },
      }) + '\n');
    });
  };

  const baseEvents = {
    onTurnStarted() {},
    onTurnCompleted() {},
    onRequest: async () => ({ decision: 'decline' }),
    onExit() {},
  };

  // 1) sandboxed-worker: ZERO disk scans, initialize.commands still parsed.
  let workerScans = 0;
  const workerChild = fakeChild();
  wireClaude(workerChild);
  const workerDriver = new ClaudeSessionDriver(workerChild, baseEvents, {
    executionScope: 'sandboxed-worker',
    scanDiskSkills: (dir) => {
      workerScans++;
      return scanClaudeDiskSkills(dir, { configDir });
    },
  });
  t.after(() => workerDriver.close());
  await workerDriver.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'sandboxed-worker' });
  assert.equal(workerScans, 0, 'sandboxed-worker Claude driver must not scan disk skills');
  assert.deepEqual(workerDriver.skills().map((s) => s.name), ['deploy-check', 'simplify']);
  assert.equal(workerDriver.skills()[0].path, 'claude-command:deploy-check');

  // 2) direct: scans disk once and enriches initialize.commands with real disk paths.
  let directScans = 0;
  const directChild = fakeChild();
  wireClaude(directChild);
  const directDriver = new ClaudeSessionDriver(directChild, baseEvents, {
    executionScope: 'direct',
    scanDiskSkills: (dir) => {
      directScans++;
      return scanClaudeDiskSkills(dir, { configDir });
    },
  });
  t.after(() => directDriver.close());
  await directDriver.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'direct' });
  assert.equal(directScans, 1, 'direct Claude driver scans disk skills once during open()');
  assert.deepEqual(directDriver.skills().map((s) => s.name), ['deploy-check', 'simplify']);
  assert.equal(directDriver.skills()[0].path, deployPath);
});
