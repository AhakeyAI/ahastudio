// Runs one CLI process for `sandbox.mjs`. This file plays both sides: `runInSandbox` outside starts bubblewrap and
// serves two Unix sockets; inside, it forwards local ports to those sockets (the sandbox has no other network) and
// starts the CLI. No imports from the eval: inside, only this file is there.
import { spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer } from 'node:net';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const THREAD = /^aha-ws-eval-[^/]+$/;
const HOME = '/home/eval';
const PROXY_PORT = 18080;

const listen = (server, at) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(at, resolve);
});

function couple(a, b) {
  for (const [from, to] of [[a, b], [b, a]]) {
    from.on('error', () => to.destroy());
    from.on('close', () => to.destroy());
    from.pipe(to);
  }
}

/** The CLI's exit is ours, and a signal to us goes to it. */
function follow(child) {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  return new Promise((resolve) => {
    child.on('error', (error) => { console.error(`sandbox: ${error.message}`); resolve(127); });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 137 : 1)));
  });
}

/** HTTPS tunnels to the named hosts only. */
function tunnel(hosts, refused) {
  const server = createHttpServer((_req, res) => res.writeHead(403).end());
  server.on('connect', (req, client, head) => {
    const [, host, port] = /^([\w.-]+):(\d+)$/.exec(req.url ?? '') ?? [];
    client.on('error', () => {});
    if (port !== '443' || !hosts.includes(host?.toLowerCase())) {
      appendFileSync(refused, `${String(req.url).slice(0, 200)}\n`);
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = connect(443, host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      couple(client, upstream);
    });
    upstream.on('error', () => client.destroy());
  });
  return server;
}

export async function runInSandbox(configFile) {
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  const cwd = process.cwd();
  // Only a thread's folder is ever shared; anything else (`--version`) runs with none.
  const thread = [cwd, dirname(cwd)].find((dir) => THREAD.test(basename(dir))) ?? null;
  const name = thread ? basename(thread) : 'none';
  const home = join(config.root, 'homes', name);
  for (const file of config.signIn) {
    const [from, to] = [join(config.home, file), join(home, file)];
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    // Kept between the turns of a thread, which resume one conversation.
    if (!existsSync(to) && existsSync(from)) copyFileSync(from, to);
  }
  mkdirSync(home, { recursive: true });

  const sockets = join(config.root, 's', String(process.pid));
  mkdirSync(sockets);
  const portFile = join(config.root, 'ports', name);
  const port = thread && existsSync(portFile) ? Number(readFileSync(portFile, 'utf8')) : null;
  await listen(tunnel(config.hosts, config.refused), join(sockets, 'proxy'));
  if (port) {
    await listen(createServer((client) => {
      const upstream = connect(port, '127.0.0.1');
      couple(client, upstream);
    }), join(sockets, 'host'));
  }

  const system = ['/bin', '/sbin', '/lib', '/lib64', '/etc/ssl', '/etc/ca-certificates', '/etc/pki', '/etc/alternatives', '/etc/ld.so.cache', '/etc/passwd', '/etc/group', '/etc/nsswitch.conf', '/etc/localtime'];
  const args = [
    '--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL', '--clearenv',
    '--ro-bind', '/usr', '/usr', ...system.flatMap((path) => ['--ro-bind-try', path, path]),
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--bind', home, HOME,
    '--ro-bind', sockets, '/run/aha', '--ro-bind', fileURLToPath(import.meta.url), '/opt/aha/exec.mjs',
    '--ro-bind', config.binary, `/opt/aha/bin/${basename(config.binary)}`, '--ro-bind', config.mcpServer, config.mcpServer,
    ...(relative('/usr', config.node).startsWith('..') ? ['--ro-bind', config.node, config.node] : []),
    ...(thread ? ['--bind', thread, thread] : []), '--chdir', thread ? cwd : HOME,
    ...Object.entries({
      PATH: `/opt/aha/bin:${dirname(config.node)}:/usr/local/bin:/usr/bin:/bin`, HOME, USER: 'eval', LANG: 'C.UTF-8', TERM: 'dumb',
      HTTPS_PROXY: `http://127.0.0.1:${PROXY_PORT}`, https_proxy: `http://127.0.0.1:${PROXY_PORT}`, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', ...config.env,
    }).flatMap(([key, value]) => ['--setenv', key, value]),
    '--', config.node, '/opt/aha/exec.mjs', String(port ?? ''), `/opt/aha/bin/${basename(config.binary)}`, ...process.argv.slice(2),
  ];
  const code = await follow(spawn('bwrap', args, { stdio: 'inherit' }));
  rmSync(sockets, { recursive: true, force: true });
  process.exit(code);
}

if (process.argv[1] === '/opt/aha/exec.mjs') {
  const [port, command, ...args] = process.argv.slice(2);
  const forward = (socket) => createServer((client) => couple(client, connect(`/run/aha/${socket}`)));
  await listen(forward('proxy'), { port: PROXY_PORT, host: '127.0.0.1' });
  if (port) await listen(forward('host'), { port: Number(port), host: '127.0.0.1' });
  process.exit(await follow(spawn(command, args, { stdio: 'inherit' })));
}
