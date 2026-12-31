import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import * as http from 'node:http';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';
import type { Session, WebContents } from 'electron';
import { permitted, proxiedHost, publicAddresses, upstreams } from './navigation.js';

async function direct(ip: string, port: number): Promise<Duplex> {
  const socket = net.connect({ host: ip, port, timeout: 10000 });
  socket.once('timeout', () => socket.destroy(Error('timeout')));
  await once(socket, 'connect');
  socket.setTimeout(0);
  if (socket.remoteAddress !== ip) {
    socket.destroy();
    throw Error('peer');
  }
  return socket;
}

async function tunnel(host: string, port: number, proxy: string): Promise<Duplex> {
  const route = new URL(proxy);
  if (route.protocol !== 'http:' || route.username || route.password) throw Error('unsupported proxy');
  const authority = (net.isIPv6(host) ? '[' + host + ']' : host) + ':' + port;
  const request = http.request({
    host: route.hostname,
    port: route.port || 80,
    method: 'CONNECT',
    path: authority,
    headers: { host: authority },
    agent: false,
    timeout: 10000,
  });
  request.once('timeout', () => request.destroy(Error('timeout')));
  const response = once(request, 'connect');
  request.end();
  const [res, socket, head] = await response;
  if (res.statusCode !== 200 || head.length) {
    socket.destroy();
    throw Error('refused');
  }
  return socket;
}

function clean(headers: http.IncomingHttpHeaders) {
  const copy = { ...headers };
  for (const key of [
    'proxy-authorization',
    'proxy-authenticate',
    'connection',
    'proxy-connection',
    'upgrade',
    'transfer-encoding',
    'keep-alive',
    'alt-svc',
  ])
    delete copy[key];
  return copy;
}

// A private authenticated loopback endpoint per external partition. It goes direct only when the person's own route says so.
export async function startEgress(ses: Session, systemRoute: (url: string) => Promise<string>) {
  const password = randomBytes(32).toString('hex');
  const credential = 'Basic ' + Buffer.from('aha:' + password).toString('base64');
  const challenge = 'Basic realm="AhaStudio"';
  const sockets = new Set<Duplex>();
  let stopped = false;
  function track(socket: Duplex) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    return socket;
  }
  async function connect(url: URL, client: Duplex) {
    const tls = url.protocol === 'https:';
    const targetPort = Number(url.port || (tls ? 443 : 80));
    if (!targetPort) throw Error('port');
    const upstream = (tls ? process.env.HTTPS_PROXY : process.env.HTTP_PROXY) || process.env.ALL_PROXY;
    const routes = upstream ? [upstream] : upstreams(await systemRoute(url.origin));
    // Retry only connection establishment, never a request or a submitted form.
    for (const route of routes.slice(0, 3)) {
      const targets = route ? [await proxiedHost(url)] : (await publicAddresses(url)).slice(0, 3);
      for (const target of targets) {
        if (stopped || client.destroyed) throw Error('closed');
        const remote = await (route ? tunnel(target, targetPort, route) : direct(target, targetPort)).catch(() => null);
        if (!remote) continue;
        if (stopped || client.destroyed) {
          remote.destroy();
          throw Error('closed');
        }
        client.once('close', () => remote.destroy());
        return track(remote);
      }
    }
    throw Error('connection failed');
  }
  const server = http.createServer(async (req, res) => {
    if (req.headers['proxy-authorization'] !== credential) {
      res.writeHead(407, { 'proxy-authenticate': challenge });
      res.end();
      return;
    }
    try {
      const url = permitted(req.url ?? '');
      if (!url || url.protocol !== 'http:') throw Error('protocol');
      const remote = await connect(url, req.socket);
      const next = http.request(
        {
          method: req.method,
          path: url.pathname + url.search,
          headers: { ...clean(req.headers), host: url.host, connection: 'close' },
          createConnection: () => remote,
        },
        (incoming) => {
          res.writeHead(incoming.statusCode || 502, { ...clean(incoming.headers), connection: 'close' });
          incoming.on('error', () => res.destroy());
          incoming.pipe(res);
        },
      );
      next.on('error', () => res.destroy());
      req.pipe(next);
    } catch {
      res.destroy();
    }
  });
  server.on('connection', track);
  server.on('connect', async (req, client, head) => {
    if (req.headers['proxy-authorization'] !== credential) {
      client.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ' +
          challenge +
          '\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      );
      return;
    }
    try {
      const url = permitted('https://' + req.url);
      if (!url || url.pathname !== '/' || url.search || url.hash) throw Error('authority');
      const remote = await connect(url, client);
      remote.once('close', () => client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) remote.write(head);
      remote.pipe(client);
      client.pipe(remote);
    } catch {
      client.destroy();
    }
  });
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as net.AddressInfo).port;
  const stop = () => {
    stopped = true;
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  try {
    await ses.setProxy({
      mode: 'fixed_servers',
      proxyRules: 'http://127.0.0.1:' + port,
      proxyBypassRules: '<-loopback>',
    });
    await ses.closeAllConnections();
    for (const url of ['http://localhost/', 'https://example.org/', 'ws://127.0.0.1/']) {
      if ((await ses.resolveProxy(url)) !== 'PROXY 127.0.0.1:' + port) throw Error('route');
    }
  } catch (err) {
    stop();
    throw err;
  }
  function bind(wc: WebContents) {
    wc.on('login', (event, _details, auth, reply) => {
      event.preventDefault();
      if (auth.isProxy && auth.host === '127.0.0.1' && auth.port === port && auth.realm === 'AhaStudio')
        reply('aha', password);
      else reply();
    });
  }
  return { stop, bind, port };
}
