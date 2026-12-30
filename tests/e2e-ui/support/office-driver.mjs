// Synthetic CLI only. Execute the host-supplied Claude MCP server and Pi bridge unchanged.
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
const [, , engine, ...args] = process.argv;
const dir = dirname(fileURLToPath(import.meta.url));
const log = (msg) => appendFileSync(join(dir, 'events'), engine + ' ' + msg + '\n');
if (args.includes('--version')) {
  console.log(engine === 'pi' ? '1.0.7' : '2.1.170 (Claude Code)');
  process.exit(0);
}
if (args.includes('auth')) {
  console.log('{"loggedIn":true}');
  process.exit(0);
}
const send = (value) => console.log(JSON.stringify(value));
const pending = new Map();
function request(key, msg) {
  const id = randomUUID();
  send({ ...msg, [key]: id });
  return new Promise((resolve) => pending.set(id, resolve));
}
const name = 'mcp__aha__OfficeEdit';
let tools = [],
  call,
  ready;
if (engine === 'claude') {
  const idx = args.indexOf('--mcp-config');
  if (idx >= 0) {
    const server = JSON.parse(args[idx + 1]).mcpServers.aha;
    const proc = spawn(server.command, server.args, {
      env: { ...process.env, ...server.env },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const replies = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const rpc = async (method, params) => {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id: ++id, params }) + '\n');
      return JSON.parse((await replies.next()).value).result;
    };
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'fixture', version: '1' },
    });
    tools = (await rpc('tools/list', {})).tools.map((t) => t.name);
    call = async (input) => {
      const decision = await request('request_id', {
        type: 'control_request',
        request: {
          subtype: 'can_use_tool',
          tool_name: name,
          tool_use_id: randomUUID(),
          input,
          cwd: process.cwd(),
        },
      });
      log('permission ' + decision?.behavior);
      if (decision?.behavior !== 'allow') throw Error('Claude denied');
      return rpc('tools/call', { name: 'OfficeEdit', arguments: input });
    };
    process.stdin.on('end', () => proc.stdin.end());
  }
} else {
  const handlers = {},
    registered = {};
  const bridge = await import(args[args.indexOf('--extension') + 1]);
  await bridge.default({
    registerTool(t) {
      registered[t.name] = t;
    },
    on(key, cb) {
      handlers[key] = cb;
    },
  });
  const ctx = {
    cwd: process.cwd(),
    ui: {
      setStatus: (statusKey, statusText) =>
        send({ type: 'extension_ui_request', method: 'setStatus', statusKey, statusText }),
      input: (title, placeholder) =>
        request('id', { type: 'extension_ui_request', method: 'input', title, placeholder }),
    },
  };
  ready = () => handlers.session_start({}, ctx);
  tools = Object.keys(registered).map((t) => t.replace('mcp__aha__', ''));
  call = async (input) => {
    const denied = await handlers.tool_call({ toolName: name, input }, ctx);
    log('permission ' + (denied?.block ? 'deny' : 'allow'));
    if (denied?.block) throw Error(denied.reason);
    return registered[name].execute(randomUUID(), input);
  };
}
log('offer ' + tools.includes('OfficeEdit'));
const model = { id: 'test', provider: 'fixture', name: 'Synthetic' };
async function respond(msg) {
  const results = [];
  try {
    for (const input of [
      { path: 'draft.docx', edits: [{ blockIndex: 0, text: engine + 'Word', color: '112244', bold: true }] },
      { path: 'deck.pptx', edits: [{ page: 2, shapeId: '7', text: engine + 'Slide', color: 'FEA311' }] },
      {
        path: 'ledger.xlsx',
        edits: [
          { sheet: 'Data', cell: 'A1', value: 99 },
          { sheet: 'Data', cell: 'B2', formula: '=SUM(A1:A2)' },
        ],
      },
    ]) {
      const result = await call(input);
      if (result.isError) throw Error(result.content[0].text);
      results.push(JSON.parse(result.content[0].text));
    }
  } catch (e) {
    log('failure ' + e.message.slice(0, 180));
  }
  writeFileSync(join(dir, engine + '-changes'), JSON.stringify(results));
  const text = engine + ' done';
  if (engine === 'claude') {
    send({ type: 'assistant', message: { id: 'answer', role: 'assistant', content: [{ type: 'text', text }] } });
    send({ type: 'result', subtype: 'success', result: text, is_error: false, session_id: randomUUID() });
  } else {
    send({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' },
    });
    send({ type: 'agent_end' });
    send({ type: 'agent_settled' });
  }
}
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  log(m.type + ' ' + (m.request?.subtype ?? ''));
  if (m.type === 'extension_ui_response' || m.type === 'control_response') {
    const id = m.id ?? m.response?.request_id;
    pending.get(id)?.(m.value ?? m.response?.response);
    pending.delete(id);
  } else if (engine === 'claude') {
    if (m.type === 'control_request') {
      const response =
        {
          initialize: { models: [], current_permission_mode: 'default' },
          mcp_status: { mcpServers: [{ name: 'aha', status: 'connected', tools }] },
          get_settings: { applied: {} },
          list_models: { models: [] },
        }[m.request.subtype] ?? {};
      send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response } });
    } else if (m.type === 'user') void respond(m);
  } else {
    const data =
      m.type === 'get_state'
        ? { sessionFile: join(dir, 'pi.jsonl'), model, isStreaming: false, isCompacting: false }
        : m.type === 'get_available_models'
          ? { models: [model] }
          : {};
    if (m.type === 'get_state') ready();
    send({ type: 'response', command: m.type, success: true, id: m.id, data });
    if (m.type === 'prompt') {
      send({ type: 'agent_start' });
      void respond(m);
    }
  }
}
