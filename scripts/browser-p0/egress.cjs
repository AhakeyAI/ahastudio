// P0 test transport. Only a fixed documentation site can be dialled.
// Synthetic hosts are served in-process. This is not a system proxy.
const net = require('node:net');
const http = require('node:http');
const dns = require('node:dns').promises;
const { once } = require('node:events');
const { networkInterfaces } = require('node:os');
const assert = require('node:assert/strict');

const reserved = new net.BlockList();
for (const cidr of [
  '0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16',
  '198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3',
  '2001::/23','2001:db8::/32','2002::/16','3fff::/20'
]) {
  const [address,bits] = cidr.split('/');
  reserved.addSubnet(address,Number(bits),net.isIPv4(address)?'ipv4':'ipv6');
}
for (const item of Object.values(networkInterfaces()).flat()) {
  if (net.isIP(item.address)) reserved.addAddress(item.address,net.isIPv4(item.address)?'ipv4':'ipv6');
}
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::',3,'ipv6');
function publicIP(address) {
  if (net.isIPv4(address)) return !reserved.check(address,'ipv4');
  return net.isIPv6(address) && !address.includes('%') &&
    globalV6.check(address,'ipv6') && !reserved.check(address,'ipv6');
}
function target(raw) {
  const u = new URL(raw);
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol) || u.username || u.password) return null;
  const host = u.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'');
  if (net.isIP(host)) return publicIP(host) ? host : null;
  if (!host.includes('.') || /(?:^|\.)(localhost|local|internal|home|lan|arpa)$/i.test(host)) return null;
  return host;
}
async function pin(host,resolve) {
  const addresses = net.isIP(host) ? [host] : await resolve(host);
  if (!addresses.length || !addresses.every(publicIP)) throw Error('non-public destination');
  return addresses.find(net.isIPv4) || addresses[0];
}
async function systemRecords(host) {
  const one = async fn => {
    try { return await fn(host); } catch (err) {
      if (err.code === 'ENODATA') return [];
      throw err;
    }
  };
  return (await Promise.all([one(dns.resolve4),one(dns.resolve6)])).flat();
}

// Always use the checked numeric address. TLS authentication stays in Chromium.
async function dial(address,upstream) {
  assert.ok(publicIP(address));
  if (!upstream) {
    const socket = net.connect({host:address,port:443,timeout:8000});
    socket.once('timeout',()=>socket.destroy(Error('connect timeout')));
    await once(socket,'connect');
    socket.setTimeout(0);
    assert.equal(socket.remoteAddress,address);
    return socket;
  }
  const u = new URL(upstream);
  assert.ok(u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port && !u.username);
  const authority = (net.isIPv6(address)?'['+address+']':address)+':443';
  const request = http.request({host:u.hostname,port:u.port,method:'CONNECT',path:authority,
    headers:{host:authority},agent:false,timeout:8000});
  request.once('timeout',()=>request.destroy(Error('upstream timeout')));
  const response = once(request,'connect');
  request.end();
  const [res,socket,head] = await response;
  if (res.statusCode!==200 || head.length) {
    socket.destroy();
    throw Error('upstream refused');
  }
  return socket;
}

async function gateway(ses,options) {
  const { events, resolve, fixture, upstream } = options;
  const sockets = new Set();
  const track = socket => {
    sockets.add(socket);
    socket.once('close',()=>sockets.delete(socket));
    socket.on('error',()=>socket.destroy());
    return socket;
  };
  let closed=false;
  const server = http.createServer();
  async function accept(raw,kind) {
    const host=target(raw);
    if (!host) throw Error('forbidden host');
    const address=await pin(host,resolve);
    if (closed) throw Error('closed');
    events.push({kind,host,address});
    return {host,address};
  }
  server.on('request', async(req,res)=>{
    try {
      const {host}=await accept(req.url,'http');
      if (!host.endsWith('.test') || req.method!=='GET') throw Error('test origin only');
      fixture(req,res);
    } catch {
      events.push({deny:'http'});
      res.writeHead(403,{'cache-control':'no-store'});
      res.end('denied');
    }
  });
  server.on('connect',async(req,client,head)=>{
    try {
      const {host,address}=await accept('https://'+req.url,'connect');
      if (req.url!=='www.electronjs.org:443' || host!=='www.electronjs.org') throw Error('test origin only');
      const remote=track(await dial(address,upstream));
      events.push({transport:upstream?'upstream-numeric-connect':'direct',numericTarget:address,
        peerVerified:!upstream && address===remote.remoteAddress});
      if (closed || client.destroyed) return remote.destroy();
      client.once('close',()=>remote.destroy());
      remote.once('close',()=>client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) remote.write(head);
      remote.pipe(client);
      client.pipe(remote);
    } catch(e) {
      events.push({deny:'connect',reason:e.message});
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
  });
  server.on('upgrade',(_req,socket)=>{events.push({deny:'upgrade'});socket.destroy();});
  server.on('connection',track);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const proxy = '127.0.0.1:'+server.address().port;
  await ses.setProxy({mode:'fixed_servers',proxyRules:'http://'+proxy,proxyBypassRules:'<-loopback>'});
  await ses.closeAllConnections();
  for(const url of ['http://127.0.0.1/','http://[::1]/','ws://localhost/','https://www.electronjs.org/']) {
    assert.equal(await ses.resolveProxy(url),'PROXY '+proxy);
  }
  return async () => {
    closed=true;
    for(const s of sockets) s.destroy();
    await new Promise(done=>server.close(done));
  };
}
module.exports={gateway,target,pin,systemRecords};
