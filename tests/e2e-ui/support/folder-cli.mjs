// Local, deterministic app-server fixture. No provider, no model or external network.
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = dirname(fileURLToPath(import.meta.url));
const cwd = realpathSync(process.cwd());
const log = event => appendFileSync(join(root, 'events'), process.pid + ' ' + event + '\n');
if (process.argv.includes('--version')) { console.log('codex-cli 0.120.0'); process.exit(0); }
if (process.argv.includes('login')) { console.log('Logged in using ChatGPT'); process.exit(0); }
if (!process.argv.includes('app-server')) process.exit(1);
const config = process.argv.find(arg => arg.startsWith('mcp_servers.aha.env=')) || '';
const env = Object.fromEntries([...config.matchAll(/(AHA_\w+) = ("[^"]*")/g)].map(m => [m[1], JSON.parse(m[2])]));
async function call(tool, args) {
  const base = new URL(env.AHA_AGENT_URL);
  if (base.hostname !== '127.0.0.1') throw new Error('expected isolated loopback');
  const res = await fetch(base.href + '/' + tool, {
    method: 'POST', headers: { authorization: 'Bearer ' + env.AHA_AGENT_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(args),
  });
  log(tool + ' ' + res.status);
  if (!res.ok) throw new Error('fixture tool failed');
}
let threadId = 'folder-' + process.pid;
const send = msg => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }));
let seq = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  log(method);
  const reply = result => send({ id, result });
  if (method === 'initialize') reply({ userAgent: 'folder-test' });
  else if (method === 'config/read') reply({ config: {} });
  else if (method === 'configRequirements/read') reply({ requirements: null });
  else if (method === 'account/read') reply({ account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'test' }, requiresOpenaiAuth: false });
  else if (method === 'model/list') reply({ data: [], nextCursor: null });
  else if (method === 'thread/start' || method === 'thread/resume') {
    if(method==='thread/resume')threadId=params.threadId;
    reply({ thread: { id: threadId }, sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : params.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite' }, approvalPolicy: params.approvalPolicy });
  } else if (method === 'mcpServerStatus/list') {
    const tools = Object.fromEntries(['CreateTask', 'SpawnAgent', 'SendMessage', 'MemoryRead', 'ReadMemory', 'ReadBoard'].map(name => [name, { name }]));
    reply({ data: [{ name: 'aha', tools }] });
  } else if (method === 'turn/start') {
    const turn = { id: threadId + '-' + ++seq, status: 'inProgress' };
    reply({ turn });
    send({ method: 'turn/started', params: { threadId, turn } });
    const prompt = params.input.map(x => x.text).join('\n');
    if (prompt.includes('P0C_DISPATCH') && !existsSync(join(root, 'sent'))) {
      writeFileSync(join(root, 'sent'), '');
      for (const [i, handle] of ['first', 'second'].entries()) {
        await call('CreateTask', { title: 'Synthetic task ' + handle });
        await call('SpawnAgent', { handle, cli: 'codex', taskId: 'TASK-' + (i + 1), brief: 'P0C_WRITE_' + handle });
      }
    } else if (cwd === join(root, 'empty-demo')) {
      const name = prompt.match(/P0C_WRITE_(first|second|direct)/)?.[1];
      if (name) {
        log('begin ' + name);
        writeFileSync(join(cwd, name + '.txt'), name + '\n');
        if (name === 'first') {
          for (let i = 0; i < 450 && !existsSync(join(root, 'release')); i++) await delay(100);
        }
        log('end ' + name);
      }
    }
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed', error: null, items: [] } } });
  } else reply({});
}
