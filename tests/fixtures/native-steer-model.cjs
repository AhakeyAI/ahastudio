// Offline acceptance fixture: real installed CLIs, isolated profiles, a loopback Messages endpoint.
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { mkdirSync, writeFileSync } = require('node:fs');

exports.nativeSteerModel = async root => {
  const { PiSessionDriver, piRpcArgs } = await import('../../dist-electron/agent-drivers/pi/pi-session-driver.js');
  const { ClaudeSessionDriver } = await import('../../dist-electron/agent-drivers/claude/claude-session-driver.js');
  const { claudeLaunchArgs } = await import('../../dist-electron/agent-drivers/claude/claude-protocol.js');
  const prompt = 'offline fixture: inspect the example';
  const correction = '先核对边界条件';
  const file = join(root, 'example.txt');
  writeFileSync(file, 'harmless fixture');
  const dir = join(root, 'pi');
  mkdirSync(dir);
  let release, gate, mode, calls, seen;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!req.url.startsWith('/v1/messages') || !raw.includes(prompt) || req.url.includes('count_tokens')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"input_tokens":40}'); return;
    }
    const data = JSON.parse(raw);
    const number = ++calls;
    if (JSON.stringify(data.messages).includes(correction)) seen = true;
    const useTool = number === 1 && mode !== 'claude-stop';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type, fields = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    event('message_start', { message: { id: `msg_${number}`, type: 'message', role: 'assistant', model: data.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 0 } } });
    if (number === 1) await gate;
    if (res.destroyed) return;
    if (useTool) {
      const pi = mode === 'pi';
      event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_read', name: pi ? 'read' : 'Read', input: {} } });
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(pi ? { path: file } : { file_path: file }) } });
    } else {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: number > 1 ? 'Fixture complete.' : 'Initial response.' } });
    }
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: useTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
    event('message_stop'); res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: base, api: 'anthropic-messages', apiKey: 'fixture', models: [{ id: 'fixture-model' }],
  } } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|COMSPEC|WINDIR|PATHEXT|TEMP|TMP|LANG)$/i.test(key)));
  Object.assign(env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    PI_CODING_AGENT_DIR: dir, PI_SKIP_VERSION_CHECK: '1', PI_OFFLINE: '1',
    ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: 'fixture', CLAUDE_CONFIG_DIR: join(root, 'claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' });
  return {
    prompt, correction,
    reset(next) { mode = next; calls = 0; seen = false; gate = new Promise(r => { release = r; }); },
    get requests() { return calls; }, get sawCorrection() { return seen; },
    close() { release?.(); server.closeAllConnections(); server.close(); },
    launch(_id, cwd, events, { provider, policy }) {
      const sid = randomUUID();
      if (provider === 'pi') {
        const child = spawn(process.execPath, [process.env.AHA_TEST_PI_JS, ...piRpcArgs({ policy }), '--provider', 'fixture',
          '--model', 'fixture-model', '--no-extensions', '--no-skills'], { cwd, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'pipe' });
        createInterface({ input: child.stdout }).on('line', line => {
          const record = JSON.parse(line);
          if (record.type === 'queue_update' && line.includes(correction)) release();
        });
        return new PiSessionDriver(child, events, { policy });
      }
      const child = spawn(process.env.AHA_TEST_CLAUDE, [...claudeLaunchArgs({ policy, sessionId: sid }),
        '--strict-mcp-config', '--settings', '{}', '--setting-sources', '', '--model', 'sonnet'],
      { cwd, env, stdio: 'pipe' });
      const driver = new ClaudeSessionDriver(child, events, { policy, sessionId: sid });
      const steer = driver.steer.bind(driver);
      driver.steer = (...args) => { const receipt = steer(...args); release(); return receipt; };
      return driver;
    },
  };
};
