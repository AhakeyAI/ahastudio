const { BrowserWindow, session } = require('electron');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { Page, installPolicy, preferences } = require('./page.cjs');
const { fixtures } = require('./fixtures.cjs');

module.exports = async function resize(report) {
  const { dev } = await fixtures();
  const sessionA = session.fromPartition('resize');
  const permit = installPolicy(sessionA,[dev.url],[]);
  const opts = {show:false,frame:false,width:920,height:576,webPreferences:preferences};
  const win = new BrowserWindow(opts);
  const cover = new BrowserWindow({...opts, width:960,height:616,focusable:false});
  await cover.loadURL('data:text/html,Controlled%20occlusion');
  await win.loadURL('data:text/html,' + encodeURIComponent(`<body style="margin:0">
    <div style="height:56px;background:#cee">P0 | divider drag</div><script>
    let x=460, moves=0;
    document.onpointermove=e=>{if(e.buttons===1){x=e.clientX;moves++}};
    </script>`));
  win.showInactive();
  const pages = [new Page(win,sessionA,permit), new Page(win,sessionA,permit)];
  const bounds = (x,i)=>({ x:i?x:0, y:56, width:i?920-x:x, height:520 });
  await Promise.all(pages.map(async(p,i)=>{
    p.attach(bounds(460,i));
    await p.navigate(dev.url);
    await p.wc.executeJavaScript('document.querySelector("input").value="retained"');
  }));
  report.dpr=await pages[0].wc.executeJavaScript('devicePixelRatio');
  assert.equal(report.dpr,1.5);
  report.gpu=appGPU();
  const stats=report.summary={frames:0,matched:0,captures:0,remounts:0,occluded:0,maxMs:0};
  report.anomalies=[];
  const info = ()=>Promise.all(pages.map(p=>p.wc.executeJavaScript(
    '[innerWidth,innerHeight,document.visibilityState,document.querySelector("input").value]')));
  const split=x=>pages.forEach((p,i)=>p.setBounds(bounds(x,i)));
  async function measure(x,stage) {
    stats.frames++;
    const start=Date.now();
    let seen;
    do {
      await wait(16);
      seen=await info();
      if(seen.every(([w,h,,v],i)=> Math.abs(w-bounds(x,i).width)<=1 && h===520 && v==='retained')){
        stats.matched++;
        stats.maxMs=Math.max(stats.maxMs,Date.now()-start);
        return;
      }
    } while(Date.now()-start<600);
    report.anomalies.push({x,stage,seen,native:pages.map(p=>p.view.getBounds()),visible:win.isVisible()});
    report.failures.push(stage+' stale layout '+x);
  }
  async function capture(x) {
    for (const [i,p] of pages.entries()) {
      try {
        const shot = await p.capture();
        const size=shot?.getSize();
        assert.ok(size && Math.abs(size.width-bounds(x,i).width*1.5)<=1 && size.height===780);
        stats.captures++;
      } catch(e) { report.failures.push('capture '+e.message); }
    }
  }
  const mouse=(type,x)=>win.webContents.sendInputEvent({type,x,y:21,button:'left',clickCount:1,
    modifiers:type==='mouseMove'?['leftButtonDown']:[]});
  win.webContents.focus();
  mouse('mouseDown',460);
  for(let i=0;i<64;i++){
    mouse('mouseMove',Math.round(460+150*Math.sin(i/7)));
    await wait(8);
    const current=await win.webContents.executeJavaScript('x');
    split(current);
  }
  mouse('mouseUp',460);
  stats.moves=await win.webContents.executeJavaScript('moves');
  assert.ok(stats.moves>10,'drag events missing');
  await measure(await win.webContents.executeJavaScript('x'),'drag');
  for(let cycle=0;cycle<10;cycle++){
    if(cycle%2===0){
      cover.showInactive();
      cover.moveTop();
      await wait(550);
      stats.occluded++;
    }
    for(const x of [340,390,580,460]){
      split(x);
      await measure(x,'cycle '+cycle);
      if(report.failures.length>=3) break;
    }
    await capture(460);
    cover.hide();
    if(report.failures.length>=3) break;
    pages[1].detach();
    pages[1].attach(bounds(460,1));
    stats.remounts++;
    await measure(460,'reattach');
    await capture(460);
  }
  win.hide();
  await wait(300);
  split(360);
  await wait(150);
  report.hidden=await info();
  win.showInactive();
  await measure(360,'show');
  await capture(360);
  await recovery(pages[1],report);
  report.layoutRepairs=pages.map(p=>p.layoutRepairs);
  const destroyed=pages.map(p=>once(p.wc,'destroyed'));
  cover.destroy();
  win.destroy();
  await Promise.all(destroyed);
  await wait(100);
};
function appGPU(){return require('electron').app.getGPUFeatureStatus().gpu_compositing;}
// Exercise failure paths without changing Chromium flags or the user's display.
async function recovery(p,report) {
  const original = p.wc.capturePage.bind(p.wc);
  const outcomes = report.recovery = [];
  try {
    const before = p.layoutRepairs;
    p.setBounds(p.bounds);
    p.view.setBounds({...p.bounds,width:p.bounds.width-100});
    for (let i=0;i<30 && p.layoutRepairs===before;i++) await wait(25);
    assert.ok(p.layoutRepairs>before);
    await wait(150);
    assert.equal(await p.wc.executeJavaScript('innerWidth'),560);
    outcomes.push('lost resize repaired before capture');
    const read = p.wc.executeJavaScriptInIsolatedWorld.bind(p.wc);
    p.wc.executeJavaScriptInIsolatedWorld = async()=>[1,1];
    try {
      const stalled=once(p.win,'p0-layout-stalled');
      p.setBounds(p.bounds);
      await Promise.race([stalled, wait(1200)]);
      assert.ok(p.layoutError);
      assert.equal(await p.capture(),null);
      outcomes.push('persistent stale layout signalled and capture refused');
    } finally {
      p.wc.executeJavaScriptInIsolatedWorld = read;
      p.setBounds(p.bounds);
      await wait(180);
    }
    // A stale native size must never be returned to the overlay.
    p.view.setBounds({...p.bounds,width:p.bounds.width-100});
    await wait(100);
    const wrong = await original();
    assert.notEqual(wrong.getSize().width,840);
    let calls=0;
    p.wc.capturePage = () => ++calls===1 ? Promise.resolve(wrong) : original();
    assert.equal((await p.capture()).getSize().width,840);
    assert.ok(calls>=2);
    outcomes.push('stale dimensions recovered');
    calls=0;
    p.wc.capturePage = () => ++calls===1 ? Promise.reject(Error('UnknownVizError')) : original();
    assert.ok(await p.capture());
    assert.equal(calls,2);
    outcomes.push('one compositor failure recovered');
    calls=0;
    p.wc.capturePage = async () => { calls++; throw Error('UnknownVizError'); };
    assert.equal(await p.capture(),null);
    assert.equal(calls,3);
    assert.ok(p.view.getVisible());
    outcomes.push('persistent failure stayed live');
    p.wc.capturePage = () => new Promise(()=>{});
    assert.equal(await p.capture(),null);
    outcomes.push('timeout bounded');
    p.wc.capturePage = async () => { await wait(60); return wrong; };
    const pending = p.capture();
    p.detach();
    p.attach(p.bounds);
    assert.equal(await pending,null);
    outcomes.push('old capture discarded after remount');
  } finally { p.wc.capturePage=original; }
  assert.ok(await p.capture());
  await wait(400);
  assert.ok(p.wc.getBackgroundThrottling());
  outcomes.push('normal capture and throttling restored');
}

