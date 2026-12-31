const { session, BrowserWindow } = require('electron');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { gateway, target, pin, systemRecords } = require('./egress.cjs');
const { Page, preferences } = require('./page.cjs');
const { fixtures } = require('./fixtures.cjs');

// A private test DNS server answers just A questions for flip.test.
// The first answer is a public address, the second is the local test sink.
// No connections to the public test address are made.
async function changingDNS(report) {
  const udp = require('node:dgram').createSocket('udp4');
  udp.bind(0,'127.0.0.1');
  await once(udp,'listening');
  const answers=report.answers=[];
  udp.on('message',(buf,peer)=>{
    if(buf.subarray(12).toString('hex')!=='04666c697004746573740000010001') return;
    const header=Buffer.from(buf);
    header.writeUInt16BE(0x8180,2);
    header.writeUInt16BE(1,6);
    const result=answers.length?[127,0,0,1]:[1,1,1,1];
    answers.push(result.join('.'));
    udp.send(Buffer.concat([header,Buffer.from('c00c00010001000000000004','hex'),Buffer.from(result)]),peer.port,peer.address);
  });
  const resolver = new (require('node:dns').promises.Resolver)({timeout:500,tries:1});
  resolver.setServers(['127.0.0.1:'+udp.address().port]);
  return host=>resolver.resolve4(host);
}

module.exports=async function isolation(report) {
  const f=await fixtures();
  report.sink=f.hits;
  report.summary={};
  const events=report.events=[];
  const lookup=await changingDNS(report);
  const resolve=async host=>{
    if(host==='flip.test') return lookup(host);
    if(host==='www.electronjs.org') return systemRecords(host);
    if(host==='site.test') return ['1.1.1.1'];
    if(host==='private.test') return ['127.0.0.1'];
    if(host==='mixed.test') return ['1.1.1.1','::1'];
    throw Error('test DNS refused');
  };
  for(const raw of ['http://localhost','http://127.0.0.1','http://[::1]','http://[::ffff:127.0.0.1]',
    'http://10.0.0.1','https://192.168.0.1','http://172.16.0.1','http://[fd00::1]',
    'http://169.254.1.1','ws://[fe80::1]','https://198.18.0.10','http://100.64.1.1','file:///','data:,x']) {
    assert.equal(target(raw),null,raw);
  }
  report.summary.addressChecks=14;
  for(const name of ['private.test','mixed.test','unknown.test']) await assert.rejects(pin(name,resolve));
  const win=new BrowserWindow({show:false,webPreferences:preferences});
  const upstream=process.env.HTTPS_PROXY || null;
  for(const mode of ['direct','proxy']){
    if (mode === 'proxy' && !upstream) { report.summary.proxy='unavailable'; continue; }
    const ses=session.fromPartition('verify-'+mode);
    const denied=[];
    const eventStart=events.length;
    const allowed=raw=>{
      try { return Boolean(target(raw)); } catch { return false; }
    };
    ses.webRequest.onBeforeRequest((req,reply)=>{
      let cancel=true;
      try{cancel=!allowed(req.url);}finally{if(cancel) denied.push(req.resourceType);reply({cancel});}
    });
    ses.setPermissionCheckHandler(()=>false);
    ses.setPermissionRequestHandler((_wc,_p,answer)=>answer(false));
    const stop=await gateway(ses,{events,resolve,upstream:mode==='proxy'?upstream:null,
      fixture:(req,res)=>{
        res.setHeader('Cache-Control','no-store');
        if(req.url.endsWith('/redirect')) res.writeHead(302,{location:f.sink+'/redirected'});
        res.end('<html><body>controlled site</body></html>');
      }});
    ses.on('will-download', event=>event.preventDefault());
    const page=new Page(win,ses,allowed);
    page.wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    page.attach({x:0,y:0,width:600,height:440});
    const js=src=>page.wc.executeJavaScript(src);
    await page.navigate('http://site.test/');
    assert.equal(await js('document.body.textContent'),'controlled site');
    const attempt=url=>js('fetch('+JSON.stringify(url)+',{mode:"no-cors"}).then(()=>false,()=>true)');
    for(const url of [f.sink+'/test',f.ipv6+'/test','http://site.test/redirect']) assert.ok(await attempt(url));
    const port=new URL(f.sink).port;
    await js(`document.body.appendChild(document.createElement('iframe')).src='${f.sink}/frame';
      new Image().src='${f.sink}/image';
      new WebSocket('${f.sink.replace('http:', 'ws:')}/socket');void 0`);
    for(const name of ['private.test','mixed.test','unknown.test']){
      const response=await ses.fetch('http://'+name+':'+port+'/test');
      assert.equal(response.status,403);
    }
    assert.ok(await attempt('https://private.test:'+port+'/tls'));
    if(mode==='direct'){
      for(const status of [200,403]){
        const res=await ses.fetch('http://flip.test:'+port+'/test',{cache:'no-store'});
        assert.equal(res.status,status);
      }
      assert.deepEqual(report.answers,['1.1.1.1','127.0.0.1']);
    }
    {
      const url='https://www.electronjs.org/docs/latest/api/session';
      try{
        await page.navigate(url);
        const heading=await js('document.querySelector("h1")?.textContent.trim()');
        (report.live ??= {})[mode]={url:page.wc.getURL(),heading};
        assert.equal(page.wc.getURL(),url);
        assert.equal(heading,'session');
      }catch(err){ report.failures.push(mode+' public HTTPS: '+err.message); }
    }
    await wait(200);
    report.summary[mode]={denied,frames:page.deniedFrames};
    const batch=events.slice(eventStart);
    assert.ok(batch.some(item=>item.deny==='connect' && item.reason==='non-public destination'));
    assert.ok(batch.some(item=>item.kind==='connect' && item.host==='www.electronjs.org'));
    assert.ok(denied.includes('webSocket') && denied.includes('image') && page.deniedFrames);
    await stop();
    await ses.closeAllConnections();
    await assert.rejects(ses.fetch('http://site.test/unavailable',{cache:'no-store'}));
    report.summary[mode].failClosed=true;
    const closed=once(page.wc,'destroyed');
    page.dispose();
    await closed;
  }
  win.destroy();
  await wait(200);
  assert.deepEqual(f.hits,{connections:0,requests:0,upgrades:0});
};
