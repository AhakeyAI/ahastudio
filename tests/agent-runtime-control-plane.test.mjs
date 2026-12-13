// U2: one control-plane endpoint, one token table and one MCP server for Swarm and Workstreams.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js';
import { AgentTokenTable } from '../dist-electron/agent-runtime/token-table.js';
import { agentMcpEnv } from '../dist-electron/agent-runtime/driver-launcher.js';

const AGENT_MCP = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

function plane(prefix, scope, tools, pattern = /^[A-Za-z_]+$/) {
  return {
    prefix,
    toolPattern: pattern,
    authenticate: (token) => scope.lookup(token),
    dispatch: async (caller, tool, args) => {
      if (tool === '_context') return { tools };
      if (tool === 'boom') throw new Error(`boom for ${caller.name}`);
      return { plane: prefix, caller: caller.name, tool, args };
    },
    failure: (error, scrub) => ({ status: 409, body: { ok: false, error: scrub(error.message) } }),
  };
}

async function post(url, token, body = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

function startMcp(env) {
  const child = spawn(process.execPath, [AGENT_MCP], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buffer = '';
  const pending = new Map();
  let nextId = 0;
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return { rpc, close: () => { child.stdin.end(); child.kill(); } };
}

test('one endpoint serves both planes; a token only authenticates in its own plane', async (t) => {
  const table = new AgentTokenTable();
  const swarmTokens = table.scope('swarm');
  const wsTokens = table.scope('workstream');
  const server = new AgentControlPlaneServer();
  server.mount(plane('swarm', swarmTokens, ['post_message'], /^[a-z_]+$/));
  server.mount(plane('workstream', wsTokens, ['CreateTask']));
  assert.throws(() => server.mount(plane('swarm', swarmTokens, [])), /already mounted/);
  await server.listen();
  t.after(() => server.close());
  assert.equal(new URL(server.url('swarm')).port, new URL(server.url('workstream')).port, 'one port');

  const member = swarmTokens.issue({ name: 'writer' });
  const orchestrator = wsTokens.issue({ name: 'orchestrator' });
  assert.deepEqual((await post(`${server.url('swarm')}/post_message`, member, { text: 'hi' })).body.result, { plane: 'swarm', caller: 'writer', tool: 'post_message', args: { text: 'hi' } });
  assert.equal((await post(`${server.url('workstream')}/CreateTask`, orchestrator)).body.result.caller, 'orchestrator');
  assert.equal((await post(`${server.url('workstream')}/CreateTask`, member)).status, 401, 'a Swarm token is refused on the Workstream plane');
  assert.equal((await post(`${server.url('swarm')}/post_message`, orchestrator)).status, 401, 'and the other way round');
  assert.equal((await post(`${server.url('swarm')}/CreateTask`, member)).status, 404, 'tool names outside the plane pattern are not routed');

  const failed = await post(`${server.url('swarm')}/boom`, member);
  assert.equal(failed.status, 409);
  assert.equal(failed.body.error, 'boom for writer');

  swarmTokens.clear();
  assert.equal((await post(`${server.url('swarm')}/post_message`, member)).status, 401, 'clearing one plane revokes only its tokens');
  assert.equal((await post(`${server.url('workstream')}/CreateTask`, orchestrator)).status, 200);
});

test('the unified MCP server lists whatever tool definitions the host serves for that token', async (t) => {
  const table = new AgentTokenTable();
  const swarmTokens = table.scope('swarm');
  const wsTokens = table.scope('workstream');
  const def = (description) => ({ description, inputSchema: { type: 'object', properties: {} } });
  const withDefs = (mount, defs, errorFormat) => ({
    ...mount,
    dispatch: async (caller, tool, args) => {
      if (tool === '_context') return { tools: Object.keys(defs), toolDefs: Object.entries(defs).map(([name, d]) => ({ name, ...d })), errorFormat };
      if (tool === 'boom') throw new Error('refused here');
      if (!defs[tool]) throw Object.assign(new Error(`Unknown tool: ${tool}`), { code: 'not_found' });
      return { plane: mount.prefix, caller: caller.name, tool, args };
    },
    failure: (error, scrub) => ({ status: 409, body: { ok: false, code: error.code ?? 'operation_rejected', error: scrub(error.message) } }),
  });
  const server = new AgentControlPlaneServer();
  server.mount(withDefs(plane('swarm', swarmTokens, [], /^[a-z_]+$/), { post_message: def('Post to the shared board.'), boom: def('x') }, 'text'));
  server.mount(withDefs(plane('workstream', wsTokens, []), { CreateTask: def('Create a task.'), post_message: def('Post to the nested Swarm board.') }, 'json'));
  await server.listen();
  t.after(() => server.close());

  const member = startMcp(agentMcpEnv({ url: server.url('swarm'), token: swarmTokens.issue({ name: 'writer' }) }));
  t.after(() => member.close());
  await member.rpc('initialize', { protocolVersion: '2024-11-05' });
  const swarmTools = (await member.rpc('tools/list')).result.tools;
  assert.deepEqual(swarmTools.map((tool) => tool.name), ['post_message', 'boom']);
  assert.equal(swarmTools[0].description, 'Post to the shared board.');
  const refused = (await member.rpc('tools/call', { name: 'boom', arguments: {} })).result;
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, 'Error: refused here', 'a text-format host gets the plain message');

  const orchestrator = startMcp(agentMcpEnv({ url: server.url('workstream'), token: wsTokens.issue({ name: 'orchestrator' }) }));
  t.after(() => orchestrator.close());
  await orchestrator.rpc('initialize', { protocolVersion: '2024-11-05' });
  const wsTools = (await orchestrator.rpc('tools/list')).result.tools;
  assert.deepEqual(wsTools.map((tool) => tool.name), ['CreateTask', 'post_message']);
  assert.equal(wsTools[1].description, 'Post to the nested Swarm board.', 'the same tool name can mean different things per caller');
  const called = (await orchestrator.rpc('tools/call', { name: 'CreateTask', arguments: { title: 'x' } })).result;
  assert.equal(JSON.parse(called.content[0].text).plane, 'workstream');
  const unknown = (await orchestrator.rpc('tools/call', { name: 'Nope', arguments: {} })).result;
  assert.equal(unknown.isError, true);
  assert.equal(JSON.parse(unknown.content[0].text).code, 'not_found', 'a json-format host keeps the code');
});
