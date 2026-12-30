// Real Electron check of the GitHub connection, after `npm run build:electron`:
//   electron scripts/forge-smoke.cjs             transport against local servers, no network
//   electron scripts/forge-smoke.cjs <folder>    also reads that checkout's pull request with the credential in use
// Prints status only, never a token.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, session } = require('electron');

const userData = mkdtempSync(join(tmpdir(), 'aha-forge-smoke-'));
app.setPath('userData', userData);
const load = file => import(pathToFileURL(resolve(__dirname, '../dist-electron', file)).href);
const listen = handler => new Promise(done => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1', () => done({ server, url: `http://127.0.0.1:${server.address().port}` }));
});

async function transport(forgeFetch) {
  const seen = [];
  let closed = 0;
  const { server, url } = await listen((request, response) => {
    seen.push(request.headers);
    request.on('close', () => { if (!response.writableEnded) closed += 1; });
    if (request.url === '/redirect') return response.writeHead(302, { location: 'http://localhost:1/elsewhere' }).end();
    if (request.url === '/same') return response.writeHead(304, { etag: '"a"' }).end();
    if (request.url === '/silent') return;
    if (request.url === '/stall') { response.writeHead(200, { 'content-type': 'application/json' }).write('{'); return; }
    if (request.url === '/large') return response.end('é'.repeat(400_000));
    let body = '';
    request.on('data', chunk => { body += chunk; }).on('end', () => response.writeHead(201, { 'x-a': '1' }).end(body));
  });
  const send = (path, init = {}) => forgeFetch(url + path, {
    method: 'GET', headers: { authorization: 'Bearer demo-token', 'user-agent': 'AhaStudio' }, signal: new AbortController().signal, ...init,
  });

  const redirect = await send('/redirect');
  assert.deepEqual([redirect.status, redirect.headers.get('location')], [302, 'http://localhost:1/elsewhere']);
  assert.equal((await send('/same')).status, 304);
  const echo = await send('/echo', { method: 'POST', body: '{"你":1}' });
  assert.deepEqual([echo.status, echo.headers.get('x-a'), await echo.text()], [201, '1', '{"你":1}']);
  assert.equal((await (await send('/large')).text()).length, 400_000);
  assert.deepEqual([seen[0].authorization, seen[0]['user-agent'], seen[0].cookie], ['Bearer demo-token', 'AhaStudio', undefined]);

  await assert.rejects(send('/silent', { signal: AbortSignal.timeout(200) }), { name: 'TimeoutError' });
  const stalled = await send('/stall', { signal: AbortSignal.timeout(400) });
  await assert.rejects(stalled.text());
  await new Promise(done => setTimeout(done, 200));
  assert.equal(closed, 2, 'cancelled requests close their connection');
  server.closeAllConnections();
  server.close();
  await assert.rejects(send('/gone'));
}

async function proxied(forgeFetch) {
  const asked = [];
  const { server, url } = await listen((request, response) => { asked.push(request.url); response.end('via proxy'); });
  await session.defaultSession.setProxy({ proxyRules: url.replace('http://', '') });
  const reply = await forgeFetch('http://forge.invalid/x', { method: 'GET', headers: {}, signal: AbortSignal.timeout(5_000) });
  assert.equal(await reply.text(), 'via proxy');
  assert.deepEqual(asked, ['http://forge.invalid/x']);
  await session.defaultSession.setProxy({ mode: 'system' });
  server.closeAllConnections();
  server.close();
}

async function live(forgeFetch, cwd) {
  const [{ ForgeStore }, { ForgeCredentials }, { ForgeHttp }, { GitHubAdapter }, { ForgeService }] = await Promise.all(
    ['forge-store', 'forge-credentials', 'forge-http', 'github-adapter', 'forge-service'].map(name => load(`forge/${name}.js`)));
  const store = new ForgeStore({ readForgeSecrets: async () => [] }, {});
  const credentials = new ForgeCredentials(store);
  const service = new ForgeService(store, credentials, new GitHubAdapter(new ForgeHttp(forgeFetch)));
  const host = await service.hostStatus('github.com');
  const branch = await service.branchStatus(cwd);
  const printed = JSON.stringify({ host, branch }, null, 2);
  for (const secret of credentials.secrets()) assert.ok(!printed.includes(secret));
  console.log(printed);
  service.dispose();
}

app.whenReady().then(async () => {
  const { forgeFetch } = await load('forge-fetch.js');
  await transport(forgeFetch);
  console.log('forge transport: ok');
  await proxied(forgeFetch);
  console.log('forge proxy: ok');
  const folder = process.argv[2];
  if (folder) await live(forgeFetch, resolve(folder));
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
app.on('quit', () => { try { rmSync(userData, { recursive: true, force: true }); } catch { /* still open on Windows */ } });
