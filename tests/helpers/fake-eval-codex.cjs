#!/usr/bin/env node
// Stands in for Codex in tests/workstream-eval-playbooks.test.mjs: reads its instructions and the Aha endpoint from
// the arguments as Codex would, dispatches by a fixed rule and prints Codex's JSON events. It says nothing about models.
const { appendFileSync } = require('node:fs');

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('fake-codex 1.0.0');
  process.exit(0);
}
if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, 'turn\n');
if (process.env.FAKE_CODEX_BROKEN) {
  console.error('not signed in');
  process.exit(1);
}
const value = (prefix) => args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? '';
const env = value('mcp_servers.aha.env=');
const setting = (name) => new RegExp(`${name} = "([^"]+)"`).exec(env)[1];
const post = async (tool, body = {}) => (await fetch(`${setting('AHA_AGENT_URL')}/${tool}`, {
  method: 'POST', headers: { authorization: `Bearer ${setting('AHA_AGENT_TOKEN')}` }, body: JSON.stringify(body),
})).json();

(async () => {
  await post('_context');
  const instructions = JSON.parse(value('developer_instructions='));
  const all = ['chunk', 'fromHex', 'parseQuery', 'daysInMonth'];
  // The playbook under test is also readable as the shared document, with the same text.
  const doc = await post('SpaceDoc', { action: 'read', path: 'setup-notes/playbook.md' });
  const told = doc.ok && instructions.includes(doc.result.content.trim());
  const items = told && instructions.includes('逐项核对') ? all : all.slice(0, 1);
  for (const item of items) await post('SpawnAgent', { handle: item.toLowerCase(), taskTitle: `加 ${item}`, brief: `实现 ${item}，并跑检查。` });
  const print = (event) => console.log(JSON.stringify(event));
  print({ type: 'thread.started', thread_id: 'fake-eval-session' });
  print({ type: 'item.completed', item: { type: 'agent_message', text: '已经安排好，做完告诉你。' } });
  print({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 10 } });
})();
