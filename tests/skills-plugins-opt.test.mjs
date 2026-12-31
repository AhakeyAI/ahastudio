// Unit tests for startup optimization items 2 & 4 (B-03 + B-07):
// - SessionComposer / useComposerCatalog syncs non-Codex skills once on first idle with force=false
// - agent-sessions IPC listSessionSkills skips redundant disk scan when live skills exist & !reload
// - AcpSessionDriver & ClaudeSessionDriver skip disk skill traversal for sandboxed workers
// - AcpSessionDriver caches open() disk skills for direct sessions and reuses them on available_commands_update
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
import { acpSkillDirsSignature, scanAcpDiskSkills } from '../dist-electron/agent-drivers/acp/acp-skills.js';
import { ClaudeSessionDriver } from '../dist-electron/agent-drivers/claude/claude-session-driver.js';
import { claudeSkillDirsSignature, scanClaudeDiskSkills } from '../dist-electron/agent-drivers/claude/claude-skills.js';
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
        export { ComposerCatalogPanel } from './src/components/agent-session/ComposerCatalogPanel.tsx';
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
          contents: `
            export const Fragment = Symbol("Fragment");
            export const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
            export const jsxs = jsx;
          `,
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

test('H5: useComposerCatalog recovers after failed idle sync, deduplicates in-flight requests, and resyncs after starting/suspended relaunch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-composer-h5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mod = await loadComposerCatalogHarness(dir);
  const { __harness, useComposerCatalog, codexCatalogClient } = mod;

  const skillCalls = [];
  let nextHandler = null;
  const prevWindow = globalThis.window;
  globalThis.window = {
    vibeMeet: {
      agentSessions: {
        models: async () => ({ ok: true, models: [] }),
        skills: (opts) => {
          skillCalls.push(opts);
          return nextHandler(opts);
        },
      },
    },
  };
  t.after(() => {
    __harness.reset();
    codexCatalogClient.invalidateSkills();
    globalThis.window = prevWindow;
  });

  const claudeCaps = AGENT_DRIVER_CAPABILITIES.claude;
  const sessionId = 'agent-session-00000000-0000-4000-8000-000000000101';
  const v1Skills = [{ name: 'cmd-v1', description: 'V1', path: 'claude-command:cmd-v1', scope: 'system', enabled: true, pluginId: null }];
  const v2Skills = [{ name: 'cmd-v2', description: 'V2', path: 'claude-command:cmd-v2', scope: 'system', enabled: true, pluginId: null }];
  const v3Skills = [{ name: 'cmd-v3', description: 'V3', path: 'claude-command:cmd-v3', scope: 'system', enabled: true, pluginId: null }];

  // 1) In-flight deduplication + recovery from { ok: false } failure on first idle.
  let resolveFirst;
  nextHandler = () => new Promise((resolve) => { resolveFirst = resolve; });
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  assert.equal(skillCalls.length, 1);

  // Re-entering idle while first request is still in flight must NOT dispatch a duplicate IPC.
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'running'));
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  assert.equal(skillCalls.length, 1, 'inFlightIdleKeyRef prevents concurrent duplicate IPC');

  resolveFirst({ ok: false, error: 'transient failure' });
  await flushMicrotasks();
  await flushMicrotasks();
  let state = __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  assert.equal(state.skills, null, 'failed sync keeps skills unset');

  // 2) Direct Promise rejection also clears client cache and allows retry.
  nextHandler = () => Promise.reject(new Error('ipc lost'));
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'running'));
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(skillCalls.length, 2, 'failed first idle did not permanently lock syncedIdleKeyRef');

  // 3) Retry succeeds and locks syncedIdleKeyRef for subsequent running -> idle turns.
  nextHandler = async () => ({ ok: true, skills: v1Skills });
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'running'));
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(skillCalls.length, 3);
  assert.deepEqual(skillCalls[2], { id: sessionId });
  state = __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  assert.deepEqual(state.skills, v1Skills);

  // Normal running -> idle turns after successful sync must still trigger 0 extra IPCs.
  for (let i = 0; i < 3; i++) {
    __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'running'));
    __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  }
  await flushMicrotasks();
  assert.equal(skillCalls.length, 3, 'running -> idle after successful sync must stay silent');

  // 4) Same sessionId going idle -> starting -> idle (relaunch) resyncs once with force=false.
  nextHandler = async () => ({ ok: true, skills: v2Skills });
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'starting'));
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(skillCalls.length, 4, 'idle -> starting -> idle must resync live commands');
  assert.deepEqual(skillCalls[3], { id: sessionId });
  state = __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  assert.deepEqual(state.skills, v2Skills);

  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'running'));
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  await flushMicrotasks();
  assert.equal(skillCalls.length, 4, 'running -> idle after relaunch sync stays silent');

  // 5) Same sessionId going idle -> suspended -> idle (handoff/reclaim) resyncs once with force=false.
  nextHandler = async () => ({ ok: true, skills: v3Skills });
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'suspended'));
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(skillCalls.length, 5, 'idle -> suspended -> idle must resync live commands');
  assert.deepEqual(skillCalls[4], { id: sessionId });
  state = __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  assert.deepEqual(state.skills, v3Skills);

  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'running'));
  __harness.render(() => useComposerCatalog(sessionId, 'claude', claudeCaps, 'idle'));
  await flushMicrotasks();
  assert.equal(skillCalls.length, 5, 'running -> idle after suspend/reclaim sync stays silent');
});

test('M3: listSessionSkills keeps 0 disk scans when unchanged and merges newly created local SKILL.md automatically', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-ipc-skills-m3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const claudeHome = join(root, 'claude-home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });

  const agyId = 'agent-session-00000000-0000-4000-8000-000000000201';
  const claudeId = 'agent-session-00000000-0000-4000-8000-000000000202';
  const sessions = new Map([
    [agyId, {
      id: agyId,
      provider: 'antigravity',
      cwd,
      status: 'idle',
      capabilities: AGENT_DRIVER_CAPABILITIES.antigravity,
      liveSkills: [
        { name: 'review', description: 'Live review', path: 'acp-command:antigravity:review', scope: 'system', enabled: true, pluginId: null },
      ],
    }],
    [claudeId, {
      id: claudeId,
      provider: 'claude',
      cwd,
      status: 'idle',
      capabilities: AGENT_DRIVER_CAPABILITIES.claude,
      liveSkills: [
        { name: 'simplify', description: 'Live simplify', path: 'claude-command:simplify', scope: 'system', enabled: true, pluginId: null },
      ],
    }],
  ]);

  let acpDiskCalls = 0;
  let claudeDiskCalls = 0;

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
  const contents = Object.assign(new EventEmitter(), { id: 12, send() {}, isDestroyed: () => false });
  const ipc = registerAgentSessionsIpc({
    liveWindow: () => ({ webContents: contents, isDestroyed: () => false }),
    getCurrentCwd: () => cwd,
  }, fakeManager, {
    skillLoaders: {
      scanAcpDiskSkills: (driver, dir) => {
        acpDiskCalls++;
        return scanAcpDiskSkills(driver, dir, { homeDir: home });
      },
      acpSkillDirsSignature: (driver, dir) => acpSkillDirsSignature(driver, dir, { homeDir: home }),
      scanClaudeDiskSkills: (dir) => {
        claudeDiskCalls++;
        return scanClaudeDiskSkills(dir, { configDir: claudeHome, homeDir: home });
      },
      claudeSkillDirsSignature: (dir) => claudeSkillDirsSignature(dir, { configDir: claudeHome, homeDir: home }),
      listAntigravityPluginSkills: async () => [],
      listClaudePluginSkills: async () => [],
    },
  });
  t.after(() => ipc.dispose());

  const callSkills = (id, reload) =>
    handlers.get('agent-sessions:skills')({ sender: { id: 12 } }, reload === undefined ? { id } : { id, reload });

  // Steady state: live skills present & !reload => 0 disk scans.
  const agy1 = await callSkills(agyId, false);
  const agy2 = await callSkills(agyId, false);
  assert.equal(agy1.ok, true);
  assert.equal(agy2.ok, true);
  assert.deepEqual(agy1.skills.map((s) => s.name), ['review']);
  assert.equal(acpDiskCalls, 0, 'steady-state Antigravity call must do 0 disk scans');

  const claude1 = await callSkills(claudeId, false);
  assert.equal(claude1.ok, true);
  assert.deepEqual(claude1.skills.map((s) => s.name), ['simplify']);
  assert.equal(claudeDiskCalls, 0, 'steady-state Claude call must do 0 disk scans');

  // Create a brand new local SKILL.md for Antigravity during the live session.
  const agySkillDir = join(cwd, '.agents', 'skills', 'fresh-local-skill');
  mkdirSync(agySkillDir, { recursive: true });
  writeFileSync(join(agySkillDir, 'SKILL.md'), '---\nname: fresh-local-skill\ndescription: Added mid-session\n---\n', 'utf8');

  const agy3 = await callSkills(agyId, false);
  assert.equal(agy3.ok, true);
  assert.deepEqual(agy3.skills.map((s) => s.name), ['review', 'fresh-local-skill']);
  assert.equal(acpDiskCalls, 1, 'new local skill directory triggers exactly one disk rescan');

  // Next call with no further directory change stays at 0 extra disk scans and keeps the merged skill.
  const agy4 = await callSkills(agyId, false);
  assert.equal(agy4.ok, true);
  assert.deepEqual(agy4.skills.map((s) => s.name), ['review', 'fresh-local-skill']);
  assert.equal(acpDiskCalls, 1, 'subsequent unchanged call reuses merged disk skills with 0 extra scans');

  // Adding a second skill into the already-existing `.agents/skills` folder is also picked up once mtime advances.
  const agySkillDir2 = join(cwd, '.agents', 'skills', 'second-local-skill');
  mkdirSync(agySkillDir2, { recursive: true });
  writeFileSync(join(agySkillDir2, 'SKILL.md'), '---\nname: second-local-skill\ndescription: Added later\n---\n', 'utf8');
  const bumped = new Date(Date.now() + 2_000);
  utimesSync(join(cwd, '.agents', 'skills'), bumped, bumped);

  const agy5 = await callSkills(agyId, false);
  assert.equal(agy5.ok, true);
  assert.deepEqual(agy5.skills.map((s) => s.name), ['review', 'fresh-local-skill', 'second-local-skill']);
  assert.equal(acpDiskCalls, 2);

  // Create a brand new local SKILL.md for Claude during the live session.
  const claudeSkillDir = join(cwd, '.claude', 'skills', 'claude-fresh-skill');
  mkdirSync(claudeSkillDir, { recursive: true });
  writeFileSync(join(claudeSkillDir, 'SKILL.md'), '---\nname: claude-fresh-skill\ndescription: Added for Claude\n---\n', 'utf8');

  const claude2 = await callSkills(claudeId, false);
  assert.equal(claude2.ok, true);
  assert.deepEqual(claude2.skills.map((s) => s.name), ['simplify', 'claude-fresh-skill']);
  assert.equal(claudeDiskCalls, 1);

  const claude3 = await callSkills(claudeId, false);
  assert.equal(claude3.ok, true);
  assert.deepEqual(claude3.skills.map((s) => s.name), ['simplify', 'claude-fresh-skill']);
  assert.equal(claudeDiskCalls, 1, 'Claude steady-state after detection stays at 0 extra scans');
});

test('M3: AcpSessionDriver rescans cached disk skills on available_commands_update only when dir signature changes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-acp-m3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });

  const child = fakeChild();
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
    } else if (msg.method === 'session/new') {
      send({ id: msg.id, result: { sessionId: 'agy-m3-1' } });
    }
  });

  let scans = 0;
  const driver = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.antigravity, {
    onTurnStarted() {},
    onTurnCompleted() {},
    onRequest: async () => ({ decision: 'decline' }),
    onExit() {},
  }, {
    executionScope: 'direct',
    scanDiskSkills: (...args) => {
      scans++;
      return scanAcpDiskSkills(args[0], args[1], { ...args[2], homeDir: home });
    },
  });
  t.after(() => driver.close());

  await driver.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'direct' });
  assert.equal(scans, 1);

  // Unchanged directory: available_commands_update reuses cache (0 extra scans).
  send({
    method: 'session/update',
    params: {
      sessionId: 'agy-m3-1',
      update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'remote-a', description: 'A' }] },
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(scans, 1);
  assert.deepEqual(driver.skills().map((s) => s.name), ['remote-a']);

  // Create a new local SKILL.md: next available_commands_update detects dirSig change and rescans once.
  const newSkillDir = join(cwd, '.agents', 'skills', 'mid-session-acp');
  mkdirSync(newSkillDir, { recursive: true });
  writeFileSync(join(newSkillDir, 'SKILL.md'), '---\nname: mid-session-acp\ndescription: New ACP skill\n---\n', 'utf8');

  send({
    method: 'session/update',
    params: {
      sessionId: 'agy-m3-1',
      update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'remote-a', description: 'A' }] },
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(scans, 2);
  assert.deepEqual(driver.skills().map((s) => s.name), ['remote-a', 'mid-session-acp']);

  // Subsequent unchanged update stays cached (0 extra scans).
  send({
    method: 'session/update',
    params: {
      sessionId: 'agy-m3-1',
      update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'remote-b', description: 'B' }] },
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(scans, 2);
  assert.deepEqual(driver.skills().map((s) => s.name), ['remote-b', 'mid-session-acp']);
});

test('M3: ComposerCatalogPanel manual refresh invokes onSkillsChanged on success and skips it on skills failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-catalog-panel-m3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mod = await loadComposerCatalogHarness(dir);
  const { __harness, ComposerCatalogPanel } = mod;

  const findElement = (node, predicate) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findElement(child, predicate);
        if (found) return found;
      }
      return null;
    }
    if (predicate(node)) return node;
    const children = node.props?.children;
    return children ? findElement(children, predicate) : null;
  };

  const pluginCalls = [];
  const skillCalls = [];
  let skillsOk = true;
  const prevWindow = globalThis.window;
  globalThis.window = {
    vibeMeet: {
      agentSessions: {
        plugins: async (opts) => {
          pluginCalls.push(opts);
          return { ok: true, plugins: [] };
        },
        skills: async (opts) => {
          skillCalls.push(opts);
          return skillsOk
            ? { ok: true, skills: [{ name: 'local-new', description: 'New', path: '/tmp/SKILL.md', scope: 'project', enabled: true, pluginId: null }] }
            : { ok: false, error: 'skills failed' };
        },
      },
    },
  };
  t.after(() => {
    __harness.reset();
    globalThis.window = prevWindow;
  });

  const sessionId = 'agent-session-00000000-0000-4000-8000-000000000301';
  let skillsChangedCount = 0;
  const tree = __harness.render(() => ComposerCatalogPanel({
    sessionId,
    provider: 'antigravity',
    onUseSkill: () => {},
    onSkillsChanged: () => { skillsChangedCount++; },
  }));

  const refreshBtn = findElement(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '刷新');
  assert.ok(refreshBtn, 'refresh button must exist in ComposerCatalogPanel');
  assert.equal(typeof refreshBtn.props.onClick, 'function');

  // 1) Successful manual refresh reloads plugins & skills and notifies Composer via onSkillsChanged.
  refreshBtn.props.onClick();
  await flushMicrotasks();
  await flushMicrotasks();
  assert.deepEqual(pluginCalls, [{ id: sessionId, reload: true }]);
  assert.deepEqual(skillCalls, [{ id: sessionId, reload: true }]);
  assert.equal(skillsChangedCount, 1, 'successful manual refresh must invoke onSkillsChanged');

  // 2) Failed skills reload does not invoke onSkillsChanged.
  skillsOk = false;
  refreshBtn.props.onClick();
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(skillCalls.length, 2);
  assert.equal(skillsChangedCount, 1, 'failed manual refresh must not invoke onSkillsChanged');
});

test('L4: AcpSessionDriver and ClaudeSessionDriver open() only narrow executionScope and never widen sandboxed-worker to direct', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-scope-l4-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  mkdirSync(join(cwd, '.agents', 'skills', 's1'), { recursive: true });
  writeFileSync(join(cwd, '.agents', 'skills', 's1', 'SKILL.md'), '---\nname: s1\ndescription: S1\n---\n', 'utf8');
  mkdirSync(join(cwd, '.claude', 'skills', 'c1'), { recursive: true });
  writeFileSync(join(cwd, '.claude', 'skills', 'c1', 'SKILL.md'), '---\nname: c1\ndescription: C1\n---\n', 'utf8');

  const baseEvents = {
    onTurnStarted() {},
    onTurnCompleted() {},
    onRequest: async () => ({ decision: 'decline' }),
    onExit() {},
  };

  const wireAcp = (child, sid) => {
    const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    createInterface({ input: child.stdin }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
      else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: sid } });
    });
  };

  // ACP: default (sandboxed-worker) cannot be widened by open({ executionScope: 'direct' }).
  let acpWidenScans = 0;
  const acpChild1 = fakeChild();
  wireAcp(acpChild1, 'agy-l4-widen');
  const acpDriver1 = new AcpSessionDriver(acpChild1, ACP_LAUNCH_SPECS.antigravity, baseEvents, {
    scanDiskSkills: (...args) => { acpWidenScans++; return scanAcpDiskSkills(...args); },
  });
  t.after(() => acpDriver1.close());
  await acpDriver1.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'direct' });
  assert.equal(acpWidenScans, 0, 'AcpSessionDriver.open must never widen sandboxed-worker to direct');

  // ACP: direct narrowed to sandboxed-worker in open() must happen BEFORE loadDiskSkills (0 scans).
  let acpNarrowScans = 0;
  const acpChild2 = fakeChild();
  wireAcp(acpChild2, 'agy-l4-narrow');
  const acpDriver2 = new AcpSessionDriver(acpChild2, ACP_LAUNCH_SPECS.antigravity, baseEvents, {
    executionScope: 'direct',
    scanDiskSkills: (...args) => { acpNarrowScans++; return scanAcpDiskSkills(...args); },
  });
  t.after(() => acpDriver2.close());
  await acpDriver2.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'sandboxed-worker' });
  assert.equal(acpNarrowScans, 0, 'AcpSessionDriver.open narrowing must precede loadDiskSkills');

  // Claude: default (sandboxed-worker) cannot be widened by open({ executionScope: 'direct' }).
  const wireClaude = (child) => {
    createInterface({ input: child.stdin }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.type !== 'control_request') return;
      const response = msg.request?.subtype === 'initialize' ? { commands: [], models: [] } : {};
      child.stdout.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: msg.request_id, response },
      }) + '\n');
    });
  };

  let claudeWidenScans = 0;
  const claudeChild1 = fakeChild();
  wireClaude(claudeChild1);
  const claudeDriver1 = new ClaudeSessionDriver(claudeChild1, baseEvents, {
    scanDiskSkills: (dir) => { claudeWidenScans++; return scanClaudeDiskSkills(dir); },
  });
  t.after(() => claudeDriver1.close());
  await claudeDriver1.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'direct' });
  assert.equal(claudeWidenScans, 0, 'ClaudeSessionDriver.open must never widen sandboxed-worker to direct');

  // Claude: direct narrowed to sandboxed-worker in open() skips disk skill scan.
  let claudeNarrowScans = 0;
  const claudeChild2 = fakeChild();
  wireClaude(claudeChild2);
  const claudeDriver2 = new ClaudeSessionDriver(claudeChild2, baseEvents, {
    executionScope: 'direct',
    scanDiskSkills: (dir) => { claudeNarrowScans++; return scanClaudeDiskSkills(dir); },
  });
  t.after(() => claudeDriver2.close());
  await claudeDriver2.open({ cwd, model: null, policy: 'workspace-write', executionScope: 'sandboxed-worker' });
  assert.equal(claudeNarrowScans, 0, 'ClaudeSessionDriver.open narrowing must skip disk skill scan');
});
