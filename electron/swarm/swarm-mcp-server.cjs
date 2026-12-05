#!/usr/bin/env node
'use strict';

// Swarm 2.0 MCP server over stdio (docs/swarm-v2-architecture.md §6). It holds no state: every tool
// call is forwarded to the host's loopback Swarm endpoint with this member's own token, and the host
// decides what the caller may do. Physically separate from the v1 aha-mcp-server.cjs.

const http = require('node:http');

const SERVER_INFO = { name: 'aha-swarm', version: '1.0.0' };
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

const FINDING_SCHEMA = {
  type: 'object',
  properties: {
    severity: { type: 'string', enum: ['P0', 'P1', 'P2'] },
    location: { type: 'string', description: 'file:line' },
    title: { type: 'string' },
    evidence: { type: 'string' },
    fix: { type: 'string' },
  },
  required: ['severity', 'location', 'title', 'evidence'],
};

const TOOL_DEFS = {
  start_swarm: {
    description: 'Start a Swarm team for this conversation (you become its coordinator). Only for work worth a team: one isolated writer + verifier, several parallel parts, or a large/unclear goal (mode "teamwork" scopes a blueprint first). Do small changes yourself instead.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['swarm', 'teamwork'] },
        objective: { type: 'string' },
        title: { type: 'string' },
        reason: { type: 'string', description: 'One line on why this needs a team and of what size.' },
      },
      required: ['mode', 'objective'],
    },
  },
  swarm: {
    description: 'Team and workspace management. action: status | add | kill | sync | land | plan | approve_plan | grant (coordinator), status (members). approve_plan / grant: only in the turn where the person just confirmed in chat. add: name, cli, brief, model?, effort?, readOnly?, workspace? ("worktree"|"inherit"), inheritFrom?, channels?. sync/land/kill: name. land: message?. kill: force?. plan: summary, threads [{ title, members }], inScope?, outOfScope?, acceptanceChecks? — in /teamwork this is the blueprint the person must approve before any add.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'add', 'kill', 'sync', 'land', 'plan', 'approve_plan', 'grant', 'title', 'models', 'model', 'channel'] },
        request: { type: 'string', description: 'grant: the request id from a [permission] board notice.' },
        name: { type: 'string' },
        cli: { type: 'string', description: 'codex | claude | antigravity | grok' },
        brief: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        readOnly: { type: 'boolean' },
        workspace: { type: 'string', enum: ['worktree', 'inherit'] },
        inheritFrom: { type: 'string' },
        policy: { type: 'string', enum: ['workspace-write', 'full-auto'], description: 'add: lower this writer below the Swarm ceiling (the coordinator conversation\'s tier); never above it.' },
        channels: { type: 'array', items: { type: 'string' } },
        message: { type: 'string' },
        force: { type: 'boolean' },
        summary: { type: 'string', description: 'plan: one-paragraph goal and approach.' },
        threads: {
          type: 'array',
          description: 'plan: work groups by deliverable, each naming the members that own it.',
          items: { type: 'object', properties: { title: { type: 'string' }, members: { type: 'array', items: { type: 'string' } } }, required: ['title'] },
        },
        inScope: { type: 'array', items: { type: 'string' } },
        outOfScope: { type: 'array', items: { type: 'string' } },
        acceptanceChecks: { type: 'array', items: { type: 'string' } },
      },
      required: ['action'],
    },
  },
  post_message: {
    description: 'Post to the shared board. @name wakes that teammate, @coordinator wakes the coordinator, @#channel wakes its subscribers, #12 cites post 12. Start with [done] when a piece of work is finished.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        channel: { type: 'string', description: 'Default "main".' },
        replyTo: { type: 'integer' },
        steer: { type: 'boolean' },
      },
      required: ['text'],
    },
  },
  read_board: {
    description: 'Read board history visible to you: channel ("*" for all), since (seq cursor), seqs, limit.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
        since: { type: 'integer' },
        seqs: { type: 'array', items: { type: 'integer' } },
        limit: { type: 'integer' },
      },
    },
  },
  board_wait: {
    description: 'Wait at no cost until a board post after `since` concerns you (mentions_only defaults to true).',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'integer' },
        channel: { type: 'string' },
        mentions_only: { type: 'boolean' },
        timeoutMs: { type: 'integer' },
      },
      required: ['since'],
    },
  },
  verify: {
    description: 'Run the app-configured host verification on a member snapshot (scope "member") or the integration head (scope "integration").',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['member', 'integration'] },
        name: { type: 'string' },
      },
    },
  },
  publish_to_main: {
    description: 'Ask the host to publish the integration branch to the local target branch once host verification and the exit blind review pass; the person confirms. Never pushes.',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Four-part acceptance brief: what changed, how it was verified, risks, follow-ups.' },
        skipBlindReviewReason: { type: 'string' },
        confirmHead: { type: 'string', description: 'Relay the person\'s merge confirmation given in this turn of the main conversation: the exact head the gate is waiting on.' },
      },
    },
  },
};

function toolsFor(context) {
  const names = Array.isArray(context && context.tools) ? context.tools : [];
  return names.filter((name) => TOOL_DEFS[name]).map((name) => {
    const def = TOOL_DEFS[name];
    if (name === 'post_message' && context.role === 'blind-reviewer') {
      return {
        name,
        description: 'Submit your single structured review verdict to @coordinator.',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Concise review summary.' },
            verdict: { type: 'string', enum: ['pass', 'reject'] },
            findings: { type: 'array', items: FINDING_SCHEMA },
          },
          required: ['text', 'verdict', 'findings'],
        },
      };
    }
    return { name, description: def.description, inputSchema: def.inputSchema };
  });
}

function endpoint() {
  const url = (process.env.AHA_SWARM_URL || '').replace(/\/+$/, '');
  const token = process.env.AHA_SWARM_TOKEN || '';
  return url && token ? { url, token } : null;
}

function callHost(tool, args, trackRequest) {
  const target = endpoint();
  if (!target) return Promise.resolve({ ok: false, error: 'AHA_SWARM_URL / AHA_SWARM_TOKEN are not set.' });
  const body = JSON.stringify(args && typeof args === 'object' ? args : {});
  const url = new URL(`${target.url}/${tool}`);
  return new Promise((resolve) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        authorization: `Bearer ${target.token}`,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        trackRequest.delete(req);
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve({ ok: false, error: `Swarm host returned HTTP ${res.statusCode}` });
        }
      });
    });
    req.on('error', (error) => {
      trackRequest.delete(req);
      resolve({ ok: false, error: `Swarm host unreachable: ${error.message}` });
    });
    trackRequest.add(req);
    req.end(body);
  });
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

function runSwarmMcpServer(options = {}) {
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
      if (method === 'notifications/cancelled') {
        for (const req of inFlight.get(params.requestId) || []) req.destroy();
      }
      return;
    }
    const requests = new Set();
    inFlight.set(msg.id, requests);
    try {
      if (method === 'initialize') {
        write({ jsonrpc: '2.0', id: msg.id, result: {
          protocolVersion: typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        } }, framing);
      } else if (method === 'ping') {
        write({ jsonrpc: '2.0', id: msg.id, result: {} }, framing);
      } else if (method === 'tools/list') {
        const res = await callHost('_context', {}, requests);
        write({ jsonrpc: '2.0', id: msg.id, result: { tools: res && res.ok ? toolsFor(res.result) : [] } }, framing);
      } else if (method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name : '';
        const res = await callHost(name, params.arguments, requests);
        const text = res && res.ok ? JSON.stringify(res.result, null, 2) : `Error: ${(res && res.error) || 'unknown error'}`;
        write({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }], isError: !(res && res.ok) } }, framing);
      } else {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } }, framing);
      }
    } catch (error) {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }, framing);
    } finally {
      inFlight.delete(msg.id);
    }
  };

  const process_ = (frame) => {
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
    for (const frame of extracted.frames) process_(frame);
  });
  const onEnd = () => {
    const trailing = buffer.toString('utf8').trim();
    buffer = Buffer.alloc(0);
    if (trailing.startsWith('{')) process_({ framing: 'newline', raw: trailing });
    ended = true;
    maybeFinish();
  };
  input.on('end', onEnd);
  input.on('close', () => { ended = true; maybeFinish(); });
  if (typeof input.resume === 'function') input.resume();
  return done;
}

if (require.main === module) {
  runSwarmMcpServer().catch(() => { process.exitCode = 1; });
}

module.exports = { runSwarmMcpServer, extractFrames, encodeFrame, toolsFor, TOOL_DEFS };
