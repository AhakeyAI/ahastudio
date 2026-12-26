// Shared harness for the Workstreams W1b tests: temp Git repos, a minimal stdio MCP client for
// `agent-mcp-server.cjs` (Workstream plane), scripted sub-agent drivers that act only through that MCP server,
// and a WorkstreamService whose Orchestrator conversation (turn origin, busy flag, wake delivery)
// the test controls.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { WorkstreamHttpServer } from '../../dist-electron/workstream/workstream-http.js';
import { WorkstreamService } from '../../dist-electron/workstream/workstream-service.js';
import { runtimeStore, runtimeTimelines } from './sqlite-runtime.mjs';

export const WS_MCP_SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

export function tmpDir(t, prefix = 'aha-ws-w1b-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

export function makeRepo(parent, files = { 'README.md': '# app\n' }) {
  const repo = join(parent, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'ws@test.local');
  git(repo, 'config', 'user.name', 'Workstream Test');
  git(repo, 'config', 'core.autocrlf', 'false');
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

export async function waitFor(predicate, { timeoutMs = 30_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A tool error from the MCP server: `payload` is the host's `{ ok:false, code, error, data? }`. */
export class McpToolError extends Error {
  constructor(payload) {
    super(`${payload.code}: ${payload.error}`);
    this.payload = payload;
    this.code = payload.code;
    this.data = payload.data;
  }
}

/** A minimal MCP stdio client for `agent-mcp-server.cjs` (Workstream plane). */
export function startMcp(credentials, mode = 'workstream') {
  const child = spawn(process.execPath, [WS_MCP_SERVER], {
    env: mode === 'swarm'
      ? { ...process.env, AHA_SWARM_URL: credentials.url, AHA_SWARM_TOKEN: credentials.token }
      : { ...process.env, AHA_WS_URL: credentials.url, AHA_WS_TOKEN: credentials.token },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let nextId = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  let initialized = false;
  return {
    child,
    rpc,
    async tools() {
      if (!initialized) {
        await rpc('initialize', { protocolVersion: '2024-11-05' });
        initialized = true;
      }
      return (await rpc('tools/list')).result.tools.map((tool) => tool.name);
    },
    async call(name, args = {}) {
      const msg = await rpc('tools/call', { name, arguments: args });
      const text = msg.result.content[0].text;
      if (msg.result.isError && mode === 'swarm') throw new Error(text);
      if (msg.result.isError) throw new McpToolError(JSON.parse(text));
      return JSON.parse(text);
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

/** One raw HTTP call to the Workstream endpoint (status codes are not visible through MCP). */
export async function rawCall(credentials, tool, args = {}) {
  const res = await fetch(`${credentials.url}/${tool}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${credentials.token}` },
    body: JSON.stringify(args),
  });
  return { status: res.status, body: await res.json() };
}

/**
 * Scripted sub-agent: each turn runs `behavior` with an MCP client bound to the agent's own
 * Workstream token. `request()` raises a permission request through the driver events.
 */
export class FakeTaskDriver {
  constructor(spec, behavior, registry) {
    this.spec = spec;
    this.behavior = behavior;
    this.provider = spec.cliId;
    this.capabilities = { resume: true, steer: false, policies: ['read-only', 'workspace-write', 'full-auto'] };
    this.alive = true;
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.latestTurnKey = null;
    this.turns = 0;
    this.prompts = [];
    this.processExited = false;
    this.exitConfirmed = new Promise((resolve) => { this.confirmExit = () => { this.processExited = true; resolve(); }; });
    registry.push(this);
  }

  async open(input) {
    this.openInput = input;
    this.mcp = startMcp(this.spec.credentials);
    this.tools = await this.mcp.tools();
    if (!this.tools.includes(this.spec.requiredTool)) throw new Error(`required tool ${this.spec.requiredTool} missing`);
    this.sessionId = input.resumeSessionId ?? `fake-${this.spec.handle}-${Math.random().toString(36).slice(2, 8)}`;
    return this.sessionId;
  }

  async startTurn({ turnKey, prompt }) {
    this.busy = true;
    this.latestTurnKey = turnKey;
    this.turns += 1;
    this.prompts.push(prompt);
    const turn = this.turns;
    const controller = new AbortController();
    this.turnAbort = controller;
    const request = (facts) => this.spec.events.onRequest(turnKey, {
      kind: 'approval', method: facts.method ?? 'item/commandExecution/requestApproval', toolInput: facts.command ?? '',
      ...facts, signal: controller.signal,
    });
    setImmediate(async () => {
      let finalText = '';
      let error = null;
      try {
        finalText = (await this.behavior({ prompt, turn, cwd: this.spec.cwd, call: (n, a) => this.mcp.call(n, a), spec: this.spec, request, driver: this })) ?? '';
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      if (this.hung) return;
      this.busy = false;
      this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText, diff: null, usage: null, error });
    });
    return { status: 'accepted' };
  }

  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() {
    this.alive = false;
    this.turnAbort?.abort();
    this.mcp?.close();
    // A scripted process "exits" when closed unless a test holds it (`holdExit`).
    if (!this.holdExit) this.confirmExit();
  }
}

/**
 * A WorkstreamService over a fresh (or reopened) store with one Workstream bound to `repo`. The
 * Orchestrator conversation is simulated: `turn.value` is its active turn origin, `busy.value` its
 * busy flag, `wakes` the system-turn prompts delivered, `wakeResult.value` the delivery outcome.
 */
export async function makeRuntime(t, {
  root, repo, behaviors = {}, autonomy, workstreamId, extra = {}, availableClis = ['codex', 'claude', 'grok'],
} = {}) {
  const store = await runtimeStore(t, root);
  const ws = workstreamId
    ? store.getWorkstream(workstreamId)
    : store.createWorkstream({ title: 'Core Dev', goal: 'Ship W1b', repos: [{ rootPath: repo, label: 'app' }], ...(autonomy ? { autonomy } : {}) });
  store.setActiveWorkstream(ws.id);
  await store.flushDurable();
  const turn = { value: null };
  const busy = { value: false };
  const wakes = [];
  const wakeResult = { value: { status: 'accepted' } };
  const drivers = [];
  let http;
  const { journal, history, timelineHistory } = await runtimeTimelines(root);
  const service = new WorkstreamService({
    store, timelineHistory,
    drainTimelines: async (id) => { await journal.flush(); timelineHistory.detachWorkstream(id); },
    endpointUrl: () => http.url,
    getActiveTurnOrigin: () => turn.value,
    isOrchestratorBusy: () => busy.value,
    deliverOrchestratorWake: async ({ prompt }) => {
      wakes.push(prompt);
      return typeof wakeResult.value === 'function' ? wakeResult.value(prompt) : wakeResult.value;
    },
    launchDriver: (spec) => new FakeTaskDriver(spec, behaviors[spec.handle] ?? (async () => ''), drivers),
    availableClis: () => availableClis,
    ...extra,
  });
  await service.recoverSpace();
  http = new WorkstreamHttpServer(service);
  await http.listen();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await service.close(); } finally {
      await http.close();
      store.close();
      await journal.close();
    }
  };
  t.after(close);
  const personTurn = (prompt = '好的，继续') => { turn.value = { origin: 'person', startedAt: Date.now() + 5, prompt }; };
  const systemTurn = () => { turn.value = { origin: 'system', startedAt: Date.now() + 5, prompt: '[Workstream · system wake]' }; };
  return { store, ws, service, http, turn, busy, wakes, wakeResult, drivers, personTurn, systemTurn, close, journal, history };
}
