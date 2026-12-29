#!/usr/bin/env node
'use strict';

// The one AhaStudio agent MCP server over stdio (docs/architecture.md). It holds
// no state and no tool knowledge: `tools/list` shows the definitions the host returns for this caller
// from `_context`, and every call is forwarded to the host's loopback control-plane endpoint with the
// caller's own token; the host decides what the caller may do. `AHA_AGENT_URL` / `AHA_AGENT_TOKEN`
// (the older `AHA_WS_*` / `AHA_SWARM_*` pairs still work) name the endpoint and token.

const http = require('node:http');
const { randomUUID } = require('node:crypto');

const SERVER_INFO = { name: 'aha-agent', version: '1.0.0' };
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

/** `tools/list` entries from a `_context` reply (`toolDefs`: name, description, inputSchema). */
function toolsFor(context) {
  const defs = Array.isArray(context && context.toolDefs) ? context.toolDefs : [];
  return defs
    .filter((def) => def && typeof def.name === 'string' && def.inputSchema && typeof def.inputSchema === 'object')
    .map((def) => ({ name: def.name, description: typeof def.description === 'string' ? def.description : '', inputSchema: def.inputSchema }));
}

/** The host endpoint and token this process speaks for (null when not configured). */
function endpoint(env = process.env) {
  const pick = (url, token) => {
    const cleanUrl = (url || '').replace(/\/+$/, '');
    return cleanUrl && token ? { url: cleanUrl, token } : null;
  };
  return pick(env.AHA_AGENT_URL, env.AHA_AGENT_TOKEN) || pick(env.AHA_WS_URL, env.AHA_WS_TOKEN) || pick(env.AHA_SWARM_URL, env.AHA_SWARM_TOKEN);
}

/** Header with the business identity of one tool call; every retry of that call reuses it (P4). */
const MUTATION_ID_HEADER = 'x-aha-mutation-id';
const IDEMPOTENCY_HEADER = 'x-aha-idempotency';
/** Longest span over which one tool call is retried; the host keeps receipts far longer (7 days). */
const MCP_RETRY_WINDOW_MS = 30_000;
const RETRY_DELAYS_MS = [200, 1_000, 3_000, 8_000];
/** Optional client-supplied identity in `params._meta`, for clients that re-issue the same call themselves. */
const META_MUTATION_KEY = 'aha/mutationId';
const MUTATION_ID = /^[A-Za-z0-9._:-]{8,200}$/;

/**
 * POSTs one call to the host; `signal` aborts it when the client cancels the request. `transport` tells
 * a failed attempt apart: `refused` never reached the host, `ambiguous` may have been executed.
 */
function callHost(target, tool, args, signal, mutationId) {
  if (!target) return Promise.resolve({ ok: false, code: 'not_configured', error: 'AHA_AGENT_URL / AHA_AGENT_TOKEN are not set.' });
  const body = JSON.stringify(args && typeof args === 'object' ? args : {});
  const url = new URL(`${target.url}/${encodeURIComponent(tool)}`);
  return new Promise((resolve) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        authorization: `Bearer ${target.token}`,
        ...(mutationId ? { [MUTATION_ID_HEADER]: mutationId } : {}),
      },
    }, (res) => {
      const idempotent = res.headers[IDEMPOTENCY_HEADER] === 'mutation-id-v1';
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve({ ...JSON.parse(Buffer.concat(chunks).toString('utf8')), idempotent });
        } catch {
          resolve({ ok: false, code: 'bad_response', error: `AhaStudio host returned HTTP ${res.statusCode}`, transport: 'ambiguous', idempotent });
        }
      });
      res.on('error', (error) => resolve({ ok: false, code: 'aborted', error: error.message, transport: 'ambiguous', idempotent }));
      res.on('aborted', () => resolve({ ok: false, code: 'aborted', error: 'Response interrupted.', transport: 'ambiguous', idempotent }));
    });
    req.on('error', (error) => {
      resolve(signal && signal.aborted
        ? { ok: false, code: 'aborted', error: 'Request cancelled.' }
        : { ok: false, code: 'unreachable', error: `AhaStudio host unreachable: ${error.message}`,
          transport: error && error.code === 'ECONNREFUSED' ? 'refused' : 'ambiguous' });
    });
    req.end(body);
  });
}

/**
 * One tool call with its own mutation id, retried only when that cannot run it twice: a refused
 * connection never reached the host; an ambiguous failure (reset, lost response) is retried with the
 * same id only after this host has shown it deduplicates (`x-aha-idempotency`). Never retried after
 * the client cancelled, and never past `MCP_RETRY_WINDOW_MS`.
 */
async function callTool(target, tool, args, signal, mutationId, state, opts = {}) {
  const delays = opts.retryDelaysMs || RETRY_DELAYS_MS;
  const deadline = Date.now() + (opts.retryWindowMs || MCP_RETRY_WINDOW_MS);
  for (let attempt = 0; ; attempt += 1) {
    const res = await callHost(target, tool, args, signal, mutationId);
    if (res && typeof res.idempotent === 'boolean' && res.transport === undefined) state.idempotent = res.idempotent;
    const retryable = res && !res.ok && (res.transport === 'refused' || (res.transport === 'ambiguous' && state.idempotent === true));
    const delay = delays[attempt];
    if (!retryable || delay === undefined || (signal && signal.aborted) || Date.now() + delay > deadline) {
      if (res && res.transport === 'ambiguous' && !res.ok) {
        res.error = `${res.error}（调用可能已在宿主执行；${state.idempotent ? '多次重试仍未确认' : '宿主未声明可去重，未重试'}，mutationId=${mutationId}）`;
      }
      return res;
    }
    // A client cancellation (`notifications/cancelled`) ends the wait at once.
    await new Promise((resolve) => {
      const timer = setTimeout(done, delay);
      function done() {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', done);
        resolve();
      }
      if (signal) signal.addEventListener('abort', done, { once: true });
    });
    if (signal && signal.aborted) return { ok: false, code: 'aborted', error: 'Request cancelled.' };
  }
}

function encodeFrame(message, framing) {
  const json = JSON.stringify(message);
  return framing === 'content-length' ? `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}` : `${json}\n`;
}

/** Splits stdin into newline-delimited or Content-Length framed JSON-RPC messages. */
function extractFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    while (offset < buffer.length && (buffer[offset] === 0x0d || buffer[offset] === 0x0a)) offset += 1;
    if (offset >= buffer.length) break;
    const peek = buffer.subarray(offset, offset + 32).toString('ascii');
    if (/^content-/i.test(peek)) {
      const headerEnd = buffer.indexOf('\r\n\r\n', offset);
      if (headerEnd === -1) break;
      const match = /content-length\s*:\s*(\d+)/i.exec(buffer.subarray(offset, headerEnd).toString('ascii'));
      if (!match) { offset = headerEnd + 4; continue; }
      const start = headerEnd + 4;
      const length = Number(match[1]);
      if (buffer.length < start + length) break;
      frames.push({ framing: 'content-length', raw: buffer.subarray(start, start + length).toString('utf8') });
      offset = start + length;
      continue;
    }
    const newline = buffer.indexOf(0x0a, offset);
    if (newline === -1) break;
    const line = buffer.subarray(offset, newline).toString('utf8').trim();
    offset = newline + 1;
    if (line) frames.push({ framing: 'newline', raw: line });
  }
  return { frames, remainder: buffer.subarray(offset) };
}

/**
 * A coded tool error keeps the host's code and data (e.g. the diff/timeline of
 * `outcome_unknown_requires_ack`); hosts that answer `errorFormat: "text"` get the plain message.
 */
function errorText(res, format = 'json') {
  if (format === 'text') return `Error: ${(res && res.error) || 'unknown error'}`;
  const payload = { ok: false, code: (res && res.code) || 'error', error: (res && res.error) || 'unknown error' };
  if (res && res.data) payload.data = res.data;
  return JSON.stringify(payload, null, 2);
}

function runAgentMcpServer(options = {}) {
  const target = options.endpoint || endpoint();
  /** Whether this host answered with the idempotency header (learned from any response). */
  const hostState = { idempotent: false };
  /** The caller's last `_context` (tool names and error format); fetched again when a call needs it. */
  let context = null;
  /** Tool names of the client's last `tools/list`. */
  let listed = new Set();
  const loadContext = async (signal) => {
    const res = await callTool(target, '_context', {}, signal, undefined, hostState, options);
    if (res && res.ok) context = res.result;
    return res;
  };
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const inFlight = new Map();
  let buffer = Buffer.alloc(0);
  let pending = 0;
  let ended = false;
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const maybeFinish = () => { if (ended && pending === 0) finish(); };
  const write = (message, framing) => {
    try { output.write(encodeFrame(message, framing)); } catch { /* host went away */ }
  };

  const handle = async (msg, framing) => {
    if (!msg || typeof msg !== 'object') return;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    if (msg.id === undefined) {
      if (method === 'notifications/cancelled') inFlight.get(params.requestId)?.abort();
      return;
    }
    const controller = new AbortController();
    inFlight.set(msg.id, controller);
    try {
      if (method === 'initialize') {
        write({ jsonrpc: '2.0', id: msg.id, result: {
          protocolVersion: typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: SERVER_INFO,
        } }, framing);
      } else if (method === 'ping') {
        write({ jsonrpc: '2.0', id: msg.id, result: {} }, framing);
      } else if (method === 'tools/list') {
        const res = await loadContext(controller.signal);
        const tools = res && res.ok ? toolsFor(res.result) : [];
        listed = new Set(tools.map((tool) => tool.name));
        write({ jsonrpc: '2.0', id: msg.id, result: { tools } }, framing);
      } else if (method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name : '';
        // Unknown names still go to the host, which refuses them with its own message (and accepts
        // tools that appeared since the client cached its list, e.g. after StartTaskSwarm).
        // The business identity is created once per tools/call (or taken from the client) and reused
        // on every retry; the JSON-RPC id is not an identity and is never sent to the host.
        const meta = params._meta && typeof params._meta === 'object' ? params._meta[META_MUTATION_KEY] : undefined;
        const mutationId = typeof meta === 'string' && MUTATION_ID.test(meta) ? meta : randomUUID();
        if (!hostState.idempotent && name && name !== '_context' && !context) await loadContext(controller.signal).catch(() => undefined);
        const res = name && name !== '_context'
          ? await callTool(target, name, params.arguments, controller.signal, mutationId, hostState, options)
          : { ok: false, code: 'not_found', error: `Unknown tool: ${name}` };
        if (!context) await loadContext(controller.signal).catch(() => undefined);
        // Without a context (e.g. `_context` refused with 401) the endpoint path tells which format the caller expects.
        const format = (context && context.errorFormat) || (target && /\/swarm$/.test(target.url) ? 'text' : 'json');
        const image = res?.ok && res.result?.mcpImage;
        const attach = image?.mimeType === 'image/jpeg' && typeof image.data === 'string' && image.data.length <= 2800000;
        const payload = attach ? { ...res.result, mcpImage: undefined } : res?.result;
        const text = res && res.ok ? JSON.stringify(payload, null, 2) : errorText(res, format);
        const content = [{ type: 'text', text }];
        if (attach) content.push({ type: 'image', mimeType: image.mimeType, data: image.data });
        write({ jsonrpc: '2.0', id: msg.id, result: { content, isError: !(res && res.ok) } }, framing);
        // Notify only when StartTaskSwarm actually made previously unlisted Swarm tools appear.
        if (name === 'StartTaskSwarm' && res && res.ok && !listed.has('swarm')) write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, framing);
      } else {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } }, framing);
      }
    } catch (error) {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }, framing);
    } finally {
      inFlight.delete(msg.id);
    }
  };

  const processFrame = (frame) => {
    let parsed;
    try {
      parsed = JSON.parse(frame.raw);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, frame.framing);
      return;
    }
    pending += 1;
    Promise.resolve(handle(parsed, frame.framing)).finally(() => { pending -= 1; maybeFinish(); });
  };

  input.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    const extracted = extractFrames(buffer);
    buffer = extracted.remainder;
    for (const frame of extracted.frames) processFrame(frame);
  });
  input.on('end', () => {
    const trailing = buffer.toString('utf8').trim();
    buffer = Buffer.alloc(0);
    if (trailing.startsWith('{')) processFrame({ framing: 'newline', raw: trailing });
    ended = true;
    maybeFinish();
  });
  input.on('close', () => {
    ended = true;
    for (const controller of inFlight.values()) controller.abort();
    maybeFinish();
  });
  if (typeof input.resume === 'function') input.resume();
  return done;
}

if (require.main === module) {
  runAgentMcpServer().catch(() => { process.exitCode = 1; });
}

module.exports = { runAgentMcpServer, endpoint, extractFrames, encodeFrame, toolsFor, MCP_RETRY_WINDOW_MS, MUTATION_ID_HEADER };
