const http = require('node:http');
const { BlockList } = require('node:net');
const { once } = require('node:events');
const assert = require('node:assert/strict');

async function listen(handler, address = '127.0.0.1') {
  const server = http.createServer(handler);
  server.listen(0, address);
  await once(server, 'listening');
  return { server, url: 'http://' + (address === '::1' ? '[::1]' : address) + ':' + server.address().port };
}

async function fixtures() {
  const hits = { connections: 0, requests: 0, upgrades: 0 };
  const sinks = [];
  for (const address of ['127.0.0.1', '::1']) {
    const sink = await listen((_req, res) => {
      hits.requests++;
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.end('fixture');
    }, address);
    sink.server.on('connection', () => hits.connections++);
    sink.server.on('upgrade', (_req, socket) => { hits.upgrades++; socket.destroy(); });
    await fetch(sink.url + '/positive-control', { headers: { connection: 'close' } });
    sinks.push(sink);
  }
  assert.equal(hits.requests, 2);
  assert.equal(hits.connections, 2);
  hits.requests = hits.connections = 0;
  const sink = sinks[0].url;
  const dev = await listen((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: sink + '/redirected' });
      res.end();
    } else if (req.url === '/worker.js') {
      res.setHeader('Content-Type', 'application/javascript');
      res.end(`self.onmessage = event => event.waitUntil(
        new Promise(resolve => setTimeout(resolve, event.data === 'later' ? 500 : 0))
          .then(() => fetch('${sink}/' + event.data)).then(() => 'received', () => 'blocked')
          .then(result => event.ports[0].postMessage(result)))`);
    } else if (req.url === '/login') {
      res.setHeader('Set-Cookie', 'p0=ok; Max-Age=600; HttpOnly; SameSite=Strict; Path=/');
      res.end('seeded');
    } else if (req.url === '/check') {
      res.end(req.headers.cookie?.includes('p0=ok') ? 'signed in' : 'anonymous');
    } else {
      res.end(`<!doctype html><meta charset="utf-8"><style>
        body{background:#eef4ff;color:#15315a;margin:10%;font:16px "Segoe UI"}
        h1{font-size:28px} input,button{border:0;padding:12px;border-radius:8px;width:100%;box-sizing:border-box}
        button{background:#2354bd;color:white;margin-top:18px}</style>
        <small>AhaStudio / Local fixture</small><h1>项目预览</h1>
        <input value="保留输入内容"><button>继续</button>`);
    }
  });
  const { WebSocketServer } = require('ws');
  const hot = new WebSocketServer({ server: dev.server, path: '/hmr' });
  hot.on('connection', socket => socket.send('update'));
  // Controlled HTTP proxy. Only a synthetic .test origin is accepted. No forwarding.
  const decisions = [];
  const privateTargets = new BlockList();
  privateTargets.addSubnet('127.0.0.0', 8);
  const answers = ['192.0.2.10', '127.0.0.1'];
  const route = await listen((req, res) => {
    const url = new URL(req.url, 'http://invalid.test');
    const address = answers.shift();
    const permitted = url.hostname === 'route.test' && address && !privateTargets.check(address);
    decisions.push(permitted ? 'fixture' : 'deny-simulated-private-target');
    res.writeHead(permitted ? 200 : 403, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain' });
    res.end(permitted ? 'public fixture' : 'denied');
  });
  return { dev, sink, ipv6: sinks[1].url, hits, route, decisions };
}
module.exports = { fixtures };
